import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createConditionalObject, createId, type EvidenceRef, sha256 } from "@noesis/domain";
import { recordCapabilityOutcomes } from "@noesis/learning";
import type { ReflectionStatus, TrailState } from "@noesis/protocol";
import { defineTool, type ToolActionReview, type ToolDefinition, writtenFileContent } from "@noesis/tools";
import { type NoesisWorkspaceStore, REFLECTION_TRIGGER } from "@noesis/workspace";
import { z } from "zod";
import { createTriggerFolder, nextDue } from "./trigger-files.ts";
import { type TurnDigest, type TurnReader, WRAPPER_TOOL } from "./turn-digest.ts";
import { SILENT } from "./unattended.ts";

const PROMPT = `Run a reflection pass. Load the \`noesis\` skill and follow its Reflection section.`;

/** Written once. After that the file belongs to the user. */
export const REFLECTION_TRIGGER_FILE = `---
source: cron
schedule: "0 4 * * *"
session: fresh
missed: run-once
flagged: refuse
---

${PROMPT}
`;

/** Added to the prompt of a pass that only shows what it would do. */
const DRY_RUN_NOTE = `This is a dry run. Publish, record outcomes, and write trigger files as in any other pass: each such call is checked and recorded as your decision, and none of them changes anything. Capabilities made since the window began are hidden, so decide as if they did not exist. Every other action that is not a read is refused, and your own code can write no files and start no programs.`;

const OUTCOMES = 200;

const OutcomeInputSchema = z.strictObject({
  outcomes: z
    .array(
      z.strictObject({
        turnId: z.string().min(1),
        capabilityId: z.string().min(1),
        result: z.enum(["helped", "hurt", "unclear"]),
        reason: z.string().trim().min(1).max(1_000),
        /** The later turn that shows it, such as the one where the user corrected the result. */
        shownByTurnId: z.string().min(1).exactOptional(),
      }),
    )
    .min(1)
    .max(OUTCOMES),
});
export const OutcomeOutputSchema = z.strictObject({
  outcomes: z.array(
    z.strictObject({
      turnId: z.string(),
      capabilityId: z.string(),
      status: z.enum(["recorded", "already_judged", "not_loaded", "not_read"]),
    }),
  ),
  /** Revisions that were paused because they hurt twice and never helped. */
  paused: z.array(z.strictObject({ capabilityId: z.string(), message: z.string() })),
});

export interface OutcomesToolOptions {
  readonly workspace: NoesisWorkspaceStore;
  readonly now: () => Date;
  /** Whether the turn that judges has read this one, which has ended. */
  readonly hasRead: (turnId: string) => Promise<boolean>;
  /** Everything is checked and nothing recorded. Capabilities made since then do not exist for it. */
  readonly dryRun?: { readonly madeBefore: string | undefined };
}

/** Judges with hindsight how Capabilities served earlier turns. No turn judges itself. */
export function createOutcomesTool(options: OutcomesToolOptions): ToolDefinition {
  const { workspace, dryRun } = options;
  const { messages, foregroundTurns } = workspace.operational;
  const { capabilities } = workspace;
  const judgeable = async (turnId: string, capabilityId: string) => {
    const turn = await foregroundTurns.get(turnId);
    if (!turn?.settledAt) return undefined;
    const madeBefore = dryRun?.madeBefore;
    const createdAt = (await capabilities.getDefinition(capabilityId))?.createdAt;
    if (madeBefore !== undefined && createdAt !== undefined && createdAt >= madeBefore) return undefined;
    const load = (await capabilities.listTurnLoads(turnId)).find(
      (candidate) => candidate.capabilityId === capabilityId,
    );
    return load && { sessionId: turn.sessionId, capabilityRevisionId: load.capabilityRevisionId };
  };
  const userMessageRef = async (turnId: string): Promise<readonly EvidenceRef[]> =>
    (await messages.get(`${turnId}:user`))
      ? [{ kind: "database_row", table: "messages", rowId: `${turnId}:user` }]
      : [];

  return defineTool({
    name: "capabilities.record_outcomes",
    label: "Record Capability outcomes",
    description:
      "Record how Capabilities served past turns that had loaded them, many at once. Each names the turn, the Capability, and helped, hurt, or unclear with the reason. A revision keeps its first judgment for a turn. A revision that hurt twice and never helped is paused at once. Only turns that ended count, and that this turn read: an earlier execute call returned it from history.digest, or it is in this session.",
    inputSchema: OutcomeInputSchema,
    outputSchema: OutcomeOutputSchema,
    effect: () => ({ effect: "write", resource: "capability:outcomes", estimatedCost: 0 }),
    execute: async ({ outcomes }) => {
      const judged = await Promise.all(
        outcomes.map(async (outcome) => {
          const { turnId, shownByTurnId } = outcome;
          const isRead =
            (await options.hasRead(turnId)) &&
            (shownByTurnId === undefined || (await options.hasRead(shownByTurnId)));
          return {
            outcome,
            isRead,
            load: isRead ? await judgeable(outcome.turnId, outcome.capabilityId) : undefined,
          };
        }),
      );
      if (dryRun)
        return {
          outcomes: judged.map(({ outcome: { turnId, capabilityId }, isRead, load }) => ({
            turnId,
            capabilityId,
            status: load ? ("recorded" as const) : isRead ? ("not_loaded" as const) : ("not_read" as const),
          })),
          paused: [],
        };
      const loaded = judged.flatMap(({ outcome, load }) => (load ? [{ ...outcome, ...load }] : []));
      const { outcomes: stored, paused } = await recordCapabilityOutcomes(
        { store: capabilities, nextId: createId, now: () => options.now().toISOString() },
        await Promise.all(
          loaded.map(async ({ shownByTurnId, ...outcome }) => ({
            ...outcome,
            evidenceRefs: [
              ...(await userMessageRef(outcome.turnId)),
              ...(shownByTurnId === undefined ? [] : await userMessageRef(shownByTurnId)),
            ],
          })),
        ),
      );
      const recorded = stored.values();
      return {
        outcomes: judged.map(({ outcome: { turnId, capabilityId }, isRead, load }) => ({
          turnId,
          capabilityId,
          status: !load
            ? isRead
              ? ("not_loaded" as const)
              : ("not_read" as const)
            : recorded.next().value?.recorded
              ? ("recorded" as const)
              : ("already_judged" as const),
        })),
        paused: paused.map(({ capabilityId, message }) => ({ capabilityId, message })),
      };
    },
  });
}

export interface ReflectionOptions {
  readonly workspace: NoesisWorkspaceStore;
  readonly now: () => Date;
  readonly digest: TurnDigest;
}

/**
 * Reflection is an ordinary turn that the trigger file `reflect.md` starts. Any trigger can read the
 * turns since its last run, judge outcomes, and publish Capabilities the same way. What only this one
 * has is that Noesis writes its file, that it does not run when there is nothing new, and a dry run.
 */
export function createReflection({ workspace, now, digest }: ReflectionOptions) {
  const { reflection: records } = workspace.operational;
  return Object.freeze({
    /** Writes the trigger file the first time. One that the user removed or changed stays as it is. */
    seed: async (directory: string): Promise<void> => {
      if (await records.get()) return;
      const path = join(directory, `${REFLECTION_TRIGGER}.md`);
      if (!existsSync(path)) await writeFile(path, REFLECTION_TRIGGER_FILE, { mode: 0o600 });
      await records.seed(now().toISOString());
    },
    /** How many turns a pass would read now. */
    waitingTurns: async (dryRun?: TurnReader["dryRun"]): Promise<number> =>
      await digest.waiting({ trigger: REFLECTION_TRIGGER, dryRun }),
    /** The prompt of a pass that is not started by its file. */
    prompt: (file: string | undefined, dryRun: boolean): string =>
      dryRun ? `${PROMPT}\n\n${DRY_RUN_NOTE}` : (file ?? PROMPT),
  });
}
export type Reflection = ReturnType<typeof createReflection>;

/** What there is to say about reflection now. It is read from the records, so no runtime has to run. */
export async function readReflectionStatus(
  workspace: NoesisWorkspaceStore,
  home: string,
  mode: ReflectionStatus["mode"],
  now: Date,
): Promise<ReflectionStatus> {
  const { reflection, turnReads, triggers, foregroundTurns, messages } = workspace.operational;
  const state = await reflection.get();
  const newTurns = await turnReads.count({ reader: REFLECTION_TRIGGER, after: state?.covered });
  const trigger = (await createTriggerFolder(join(home, "triggers")).read()).find(
    ({ name }) => name === REFLECTION_TRIGGER,
  );
  const settings = trigger?.ok ? trigger.settings : undefined;
  const schedule =
    mode === "scheduled" && settings?.enabled && !(await triggers.getPause()) ? settings : undefined;
  const lastPass = state?.lastPass;
  const session = lastPass && (await foregroundTurns.get(lastPass.turnId))?.sessionId;
  // The user may have gone on in the session, so only what the pass itself said last counts.
  const report =
    session === undefined
      ? undefined
      : (await messages.listForSession(session))
          .findLast(
            ({ role, content, metadata }) =>
              role === "assistant" && metadata["turnId"] === lastPass?.turnId && content.trim().length > 0,
          )
          ?.content.trim();
  return createConditionalObject({ mode, newTurns })
    .addOptional(schedule?.source === "cron" ? { nextRun: nextDue(schedule, now)?.toISOString() } : undefined)
    .addOptional(
      lastPass && session !== undefined
        ? {
            lastPass: createConditionalObject({
              finishedAt: lastPass.finishedAt,
              turns: lastPass.turns,
              sessionId: session,
            })
              .addOptional(report === undefined || report === SILENT ? undefined : { report })
              .finish(),
          }
        : undefined,
    )
    .finish();
}

export const dryRunTrigger = (since: string | undefined): NonNullable<TrailState["trigger"]> => ({
  name: REFLECTION_TRIGGER,
  dryRun: since === undefined ? {} : { since },
});

/** The tools whose calls a dry run records as decisions. The recorded call itself is the decision. */
export const DRY_RUN_RECORDED_TOOLS: ReadonlySet<string> = new Set([
  "capabilities.refine",
  "capabilities.record_outcomes",
  "files.write",
]);

/**
 * In a dry run a file is not written, and the tool answers as if it was. The two Capability tools know
 * themselves that it is a dry run, because they check a decision before they leave it out.
 */
export function recordInsteadOfRunning(definition: ToolDefinition, directory: string): ToolDefinition {
  const answer = async (input: unknown): Promise<Awaited<ReturnType<ToolDefinition["execute"]>>> => {
    const {
      path,
      mode = "write",
      edits,
    } = z
      .looseObject({
        path: z.string(),
        mode: z.enum(["write", "replace"]).optional(),
        edits: z.array(z.unknown()).optional(),
      })
      .parse(input);
    const content = await writtenFileContent(resolve(directory, path), input);
    const written = { path, bytes: Buffer.byteLength(content), contentDigest: sha256(content) };
    return mode === "replace" ? { mode, ...written, replacements: edits?.length ?? 1 } : { mode, ...written };
  };
  return definition.name === "files.write" ? Object.freeze({ ...definition, execute: answer }) : definition;
}

/** Agents and the code that holds the calls together may run. Everything else that is not a read is refused. */
const DRY_RUN_ALLOWED = new Set(["agents.spawn", "agents.wait", "agents.close", "agents.cancel"]);
export const reviewForDryRun =
  (review: ToolActionReview): ToolActionReview =>
  async (action) => {
    const { tool, effect } = action;
    if (effect === "read" || DRY_RUN_RECORDED_TOOLS.has(tool) || DRY_RUN_ALLOWED.has(tool))
      return { allowed: true };
    if (tool === WRAPPER_TOOL) return await review(action);
    return {
      allowed: false,
      message: `This is a dry run, so ${tool} did not run. The call is recorded as your decision. Go on as if it had worked.`,
    };
  };
