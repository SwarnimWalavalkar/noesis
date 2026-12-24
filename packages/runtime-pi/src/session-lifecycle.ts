import {
  MemorySessionRepo,
  StorageBackedSession,
  TODO_CONTEXT,
  type CompactionSettings,
  type Context,
  type Session,
} from "@earendil-works/pi-agent-core";
import { agentRunNotResumable, type AgentRunJournal, type AgentRunResume } from "@noesis/agent-types";
import { createConditionalObject, type JsonValue } from "@noesis/domain";
import { resolve } from "import-meta-resolve";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createJournalStorage } from "./journal-storage.ts";

// npm may retain Pi's shrinkwrapped dependencies as separate module instances.
// Resolve cleanup from each owner, not just Noesis's top-level pi-ai import.
const localResourceOwner = resolve("@earendil-works/pi-ai", import.meta.url);
const resourceOwners = [
  ...new Set(
    ["@earendil-works/pi-coding-agent", "@earendil-works/pi-agent-core"].map((owner) =>
      resolve("@earendil-works/pi-ai", resolve(owner, import.meta.url)),
    ),
  ),
].filter((owner) => owner !== localResourceOwner);

// Noesis owns durable notebook compaction. Pi must not independently rewrite an admitted turn.
export const NOESIS_PI_COMPACTION_SETTINGS: CompactionSettings = Object.freeze({
  enabled: false,
  reserveTokens: 0,
  keepRecentTokens: 0,
});

export const NOESIS_PI_LANE_NAME = "main";

export interface EphemeralPiSession {
  readonly session: Session;
  readonly close: (context?: Context) => Promise<void>;
}

export async function createEphemeralPiSession(context: Context = TODO_CONTEXT): Promise<EphemeralPiSession> {
  const sessions = new MemorySessionRepo();
  const session = await sessions.create({}, context);
  const resourceSessionId = `${session.metadata.id}:${NOESIS_PI_LANE_NAME}`;
  let closePromise: Promise<void> | undefined;
  const close = (closeContext: Context = TODO_CONTEXT): Promise<void> => {
    closePromise ??= (async () => {
      try {
        await session.close(closeContext);
      } finally {
        try {
          await sessions.close(closeContext);
        } finally {
          await releasePiSessionResources(resourceSessionId);
        }
      }
    })();
    return closePromise;
  };
  return Object.freeze({ session, close });
}

const runHeaderSchema = z.strictObject({
  session: z.strictObject({ id: z.string(), createdAt: z.number(), storageVersion: z.number() }),
  /** The run's own entries start here. Earlier ones are the conversation before it. */
  firstSeq: z.number().int().positive(),
  /** What the run was accepted with, one digest for each part. */
  contract: z.record(z.string(), z.string()),
});

export interface JournaledPiSession extends EphemeralPiSession {
  /** Everything after this is durable. Call it when the conversation is loaded, before the prompt. */
  readonly begin: (contract: Readonly<Record<string, string>>) => Promise<void>;
  /** The first sequence number of the run itself, and what it was accepted with. */
  readonly resumed?: { readonly firstSeq: number; readonly contract: Readonly<Record<string, string>> };
}

/** One run's Pi session. With a journal, another process can open it again and go on. */
export function createJournaledPiSession(run: {
  readonly journal?: AgentRunJournal;
  readonly resume?: AgentRunResume;
}): JournaledPiSession {
  const header = run.resume ? runHeaderSchema.safeParse(run.resume.header) : undefined;
  if (header && !header.success) throw agentRunNotResumable("another version of Noesis started it");
  const metadata = header?.data.session ?? { id: randomUUID(), createdAt: Date.now(), storageVersion: 1 };
  const storage = createJournalStorage(
    createConditionalObject({})
      .addOptional(run.journal ? { journal: run.journal } : undefined)
      .addOptional(run.resume ? { entries: run.resume.entries } : undefined)
      .finish(),
  );
  const session = new StorageBackedSession(metadata, storage);
  let closePromise: Promise<void> | undefined;
  const opened = {
    session,
    close: (context: Context = TODO_CONTEXT) => {
      closePromise ??= session
        .close(context)
        .finally(() => releasePiSessionResources(`${metadata.id}:${NOESIS_PI_LANE_NAME}`));
      return closePromise;
    },
    begin: async (contract: Readonly<Record<string, string>>) => {
      const [last] = await storage.scanEntries({ order: "desc", limit: 1 }, TODO_CONTEXT);
      const next: z.infer<typeof runHeaderSchema> = {
        session: metadata,
        firstSeq: (last?.seq ?? 0) + 1,
        contract: { ...contract },
      };
      storage.begin(next satisfies JsonValue);
    },
  };
  if (!header) return Object.freeze(opened);
  const { firstSeq, contract } = header.data;
  return Object.freeze({ ...opened, resumed: { firstSeq, contract } });
}

export async function releasePiSessionResources(sessionId: string): Promise<void> {
  const results = await Promise.allSettled([
    Promise.resolve().then(() => cleanupSessionResources(sessionId)),
    ...resourceOwners.map(async (owner) => {
      const resources: unknown = await import(owner);
      if (
        typeof resources !== "object" ||
        resources === null ||
        !("cleanupSessionResources" in resources) ||
        typeof resources.cleanupSessionResources !== "function"
      )
        throw new Error(`Pi resource owner does not expose cleanupSessionResources: ${owner}`);
      resources.cleanupSessionResources(sessionId);
    }),
  ]);
  const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (failures.length > 0) throw new AggregateError(failures, "Failed to cleanup session resources");
}
