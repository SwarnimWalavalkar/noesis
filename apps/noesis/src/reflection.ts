import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createConditionalObject,
  createId,
  type EvidenceRef,
  JsonValueSchema,
  sha256,
  toJsonValue,
} from "@noesis/domain";
import { CapabilityPublicationResultSchema, recordCapabilityOutcomes } from "@noesis/learning";
import type { ReflectionStatus, TrailState, TriggerSummary, UnreadResult } from "@noesis/protocol";
import { MODEL_OUTPUT_BYTES } from "@noesis/runtime-pi";
import { defineTool, type ToolActionReview, type ToolDefinition, writtenFileContent } from "@noesis/tools";
import {
  type MessageRecord,
  type NoesisWorkspaceStore,
  REFLECTION_TRIGGER,
  type SettledTurnRecord,
  turnStartedBy,
} from "@noesis/workspace";
import { z } from "zod";
import { createTriggerFolder, nextDue } from "./trigger-files.ts";
import { SILENT } from "./unattended.ts";

const PROMPT = `Run a reflection pass. Load the \`noesis\` skill and follow its Reflection section.`;

/** Written once. After that the file belongs to the user. */
export const REFLECTION_TRIGGER_FILE = `---
source: cron
schedule: "0 4 * * *"
session: fresh
---

${PROMPT}
`;

/** Added to the prompt of a pass that only shows what it would do. */
const DRY_RUN_NOTE = `This is a dry run. Publish, record outcomes, and write trigger files as in any other pass: each such call is checked and recorded as your decision, and none of them changes anything. Capabilities made since the window began are hidden, so decide as if they did not exist. Every other action that is not a read is refused, and your own code can write no files and start no programs.`;

/** What a pass reads: the turns after the last completed pass, or since a time that a dry run was given. */
interface Window {
  readonly after?: number;
  readonly since?: string;
}

const PAGE_TURNS = 40;
/**
 * A page in full, with what `execute` puts around it, is shorter than what the model gets to see of
 * one result. Above that it would get a preview and miss the turns in the middle.
 */
const PAGE_BYTES = MODEL_OUTPUT_BYTES - 1_024;
const TRIGGERS_BYTES = 8_000;
const CHANGES_BYTES = 4_000;
/** The smallest form of a turn that is too long for a page, as a part of its usual one. */
const SMALLEST_SHARE = 1 / 64;
const LOADED_CAPABILITIES = 30;
const SAID_CHARACTERS = 1_500;
const REPLY_CHARACTERS = 800;
const ADDED_MESSAGES = 5;
const FAILED_CALLS = 8;
const CALLS = 30;
const CALL_CHARACTERS = 120;
const OUTCOMES = 200;

/** The code around other calls. Those calls say what it did. */
const WRAPPER_TOOL = "execute";

/** Keeps the start and the end, because an answer often says the most in its last lines. */
export function cut(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const head = Math.ceil(limit / 2);
  return `${trimmed.slice(0, head)} […${String(trimmed.length - limit)} characters left out…] ${trimmed.slice(head - limit)}`;
}
const said = (message: MessageRecord, limit: number): string =>
  message.sensitivity === "normal" ? cut(message.content, limit) : "[private]";

const jsonBytes = (value: Parameters<typeof toJsonValue>[0]): number =>
  Buffer.byteLength(JSON.stringify(value));
/** The first items that fit into a number of bytes together. */
function firstWithin<Item extends object>(items: readonly Item[], limit: number): readonly Item[] {
  let used = 0;
  const end = items.findIndex((item) => (used += jsonBytes(item) + 1) > limit);
  return end < 0 ? items : items.slice(0, end);
}

/** Where a page starts: at a place in the library, or behind a settled turn. */
const CursorSchema = z
  .string()
  .regex(/^(?:capabilities|turns):\d{1,15}$/u)
  .transform((value) => {
    const [part, at] = value.split(":");
    return { part: part === "turns" ? ("turns" as const) : ("capabilities" as const), at: Number(at) };
  });
type PageCursor = z.output<typeof CursorSchema>;

const SaidSchema = z.strictObject({ by: z.enum(["user", "trigger", "agent"]), text: z.string() });
const DigestTurnSchema = z.strictObject({
  turnId: z.string(),
  settledAt: z.string(),
  ended: z.enum(["completed", "aborted", "failed"]),
  /** What started the turn, and then what was said to it while it ran. Only `user` is the user's word. */
  said: z.array(SaidSchema),
  reply: z.string(),
  /** The Capabilities whose guidance the model had, and how that was judged, if it was. */
  capabilities: z.array(
    z.strictObject({
      capabilityId: z.string(),
      name: z.string(),
      judged: z.enum(["helped", "hurt", "unclear"]).exactOptional(),
    }),
  ),
  failedCalls: z.array(
    z.strictObject({
      tool: z.string(),
      status: z.enum(["failed", "denied", "ambiguous"]),
      input: z.string(),
      error: z.string(),
    }),
  ),
  /** The start of every other call, in order. */
  calls: z.array(z.string()),
  omitted: z
    .strictObject({ failedCalls: z.number(), calls: z.number(), messages: z.number() })
    .exactOptional(),
});
/** The recorded result of an `execute` call, as its model got it. */
const ExecuteResultSchema = z.looseObject({
  content: z.array(z.looseObject({ type: z.literal("text"), text: z.string() })),
});
type DigestTurn = z.infer<typeof DigestTurnSchema>;

const DigestSchema = z.strictObject({
  /** Give it as \`after\` to read on. Null when this page is the last one. */
  next: z.string().nullable(),
  turnsInPage: z.number().int(),
  turnsLeft: z.number().int(),
  projects: z.array(
    z.strictObject({
      project: z.string().nullable(),
      sessions: z.array(
        z.strictObject({
          sessionId: z.string(),
          title: z.string(),
          startedByTrigger: z.string().exactOptional(),
          /** The turn right before the first one here. An earlier page or pass covered it. */
          before: DigestTurnSchema.exactOptional(),
          turns: z.array(DigestTurnSchema),
        }),
      ),
    }),
  ),
  /**
   * Only on the first page. What an earlier pass that did not finish already changed because of turns
   * that are read again now.
   */
  changedByUnfinishedPass: z
    .array(
      z.strictObject({
        capabilityId: z.string(),
        name: z.string(),
        status: z.string(),
        summary: z.string(),
        at: z.string(),
      }),
    )
    .exactOptional(),
  /** The library comes first. A long one goes on over the next pages, and the turns follow it. */
  capabilities: z
    .array(
      z.strictObject({
        capabilityId: z.string(),
        name: z.string(),
        applicability: z.string(),
        state: z.enum(["active", "paused"]),
        scope: z.string(),
        activationMode: z.enum(["relevant", "always"]),
        bindingRevision: z.number().int(),
        capabilityRevisionId: z.string(),
        createdAt: z.string(),
        changedAt: z.string(),
        /** Judged uses of the current revision. */
        trackRecord: z.strictObject({ helped: z.number(), hurt: z.number(), unclear: z.number() }),
        /** In how many turns it was loaded, over all its revisions. */
        loadedInTurns: z.number().int(),
        lastLoadedAt: z.string().exactOptional(),
      }),
    )
    .exactOptional(),
  /** Only on the first page. */
  triggers: z
    .array(
      z.strictObject({
        name: z.string(),
        file: z.string(),
        enabled: z.boolean(),
        schedule: z.string().exactOptional(),
        lastRun: z.string().exactOptional(),
        /** When a result came that the user has not opened since. */
        unreadSince: z.string().exactOptional(),
      }),
    )
    .exactOptional(),
  triggersOmitted: z.number().int().exactOptional(),
});
type DigestPage = z.input<typeof DigestSchema>;

/** One turn of a page, with what its session says about it. */
interface PageTurn {
  readonly turn: SettledTurnRecord;
  readonly described: DigestTurn;
  readonly conversation: {
    readonly messages: readonly MessageRecord[];
    readonly project: string | null;
    readonly title: string;
    readonly trigger: string | undefined;
    readonly before: DigestTurn | undefined;
  };
}

/** A recorded value as text. */
const TextSchema = z
  .union([z.string(), JsonValueSchema.transform((value) => JSON.stringify(value))])
  .catch("");
/** The broker records a call's input, and its error, in an envelope each. */
const RequestSchema = z.union([
  z.object({ input: JsonValueSchema }).transform(({ input }) => TextSchema.parse(input)),
  TextSchema,
]);
export const ErrorSchema = z
  .object({ error: TextSchema })
  .transform(({ error }) => error)
  .catch("");

const RefineCallSchema = z.object({
  request: z.object({ input: z.object({ evidenceTurns: z.array(z.string()) }) }),
  response: z.object({ output: CapabilityPublicationResultSchema }),
});

export type ReflectionTrail = Pick<TrailState, "trigger">;
export const isReflection = (trail: ReflectionTrail | undefined): boolean =>
  trail?.trigger?.name === REFLECTION_TRIGGER;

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
      status: z.enum(["recorded", "already_judged", "not_loaded"]),
    }),
  ),
  /** Revisions that were paused because they hurt twice and never helped. */
  paused: z.array(z.strictObject({ capabilityId: z.string(), message: z.string() })),
});

export interface ReflectionOptions {
  readonly workspace: NoesisWorkspaceStore;
  readonly now: () => Date;
  readonly triggers: () => Promise<readonly TriggerSummary[]>;
  readonly unread: () => readonly UnreadResult[];
}

/**
 * Reflection as a pass over every turn since the last one. The pass is an ordinary turn that a trigger
 * starts. This gives it its input, records its judgments, and remembers how far it read.
 */
export function createReflection(options: ReflectionOptions) {
  const { workspace } = options;
  const { reflection: records, messages, toolCalls, sessions, foregroundTurns } = workspace.operational;
  const { capabilities } = workspace;
  /** The turns that the pass in each session was given, as JSON, and those that its model has seen. */
  const passes = new Map<
    string,
    { readonly given: Map<string, string>; readonly shown: Set<string>; readonly waiting: number }
  >();
  const begin = (sessionId: string, waiting: number) => {
    const pass = { given: new Map<string, string>(), shown: new Set<string>(), waiting };
    passes.set(sessionId, pass);
    return pass;
  };

  const markShown = (sessionId: string, text: string): void => {
    const pass = passes.get(sessionId);
    for (const [turnId, json] of pass?.given ?? [])
      if (text.includes(json) || text.includes(JSON.stringify(json).slice(1, -1))) pass?.shown.add(turnId);
  };

  const windowOf = async (trail: ReflectionTrail): Promise<Window> => {
    const since = trail.trigger?.dryRun?.since;
    return since === undefined ? { after: (await records.get())?.covered ?? 0 } : { since };
  };
  /** A dry run over a past time works with the Capabilities of that time. */
  const capabilitiesMadeBefore = async (trail: ReflectionTrail): Promise<string | undefined> => {
    if (!trail.trigger?.dryRun) return undefined;
    const { since, after } = await windowOf(trail);
    return since ?? (after === undefined ? undefined : (await records.turnAt(after))?.settledAt);
  };

  const describeTurn = async (
    turn: SettledTurnRecord,
    sessionMessages: readonly MessageRecord[],
    visible: (capabilityId: string) => Promise<string | undefined>,
    showJudgments: boolean,
    /** How much of its usual length the description may have. */
    share: number,
  ): Promise<DigestTurn> => {
    const part = (limit: number): number => Math.ceil(limit * share);
    const own = sessionMessages.filter(({ metadata }) => metadata["turnId"] === turn.turnId);
    const inputs = own.filter(({ role }) => role === "user");
    const [first, ...added] = inputs;
    const reply = own.findLast(({ role, content }) => role === "assistant" && content.trim().length > 0);
    const calls = (await toolCalls.listForTurn(turn.sessionId, turn.turnId)).filter(
      ({ sensitivity }) => sensitivity === "normal",
    );
    const failed = calls.filter(({ status }) => ["failed", "denied", "ambiguous"].includes(status));
    const others = calls.filter((call) => !failed.includes(call) && call.toolName !== WRAPPER_TOOL);
    const outcomes = showJudgments ? await capabilities.listTurnOutcomes(turn.turnId) : [];
    const loads = (
      await Promise.all(
        (await capabilities.listTurnLoads(turn.turnId)).map(async ({ capabilityId }) => {
          const name = await visible(capabilityId);
          const judged = outcomes.find((outcome) => outcome.capabilityId === capabilityId)?.result;
          return name === undefined ? [] : [{ capabilityId, name, ...(judged && { judged }) }];
        }),
      )
    ).flat();
    const omitted = {
      failedCalls: Math.max(0, failed.length - part(FAILED_CALLS)),
      calls: Math.max(0, others.length - part(CALLS)),
      messages: Math.max(0, added.length - part(ADDED_MESSAGES)),
    };
    return createConditionalObject({
      turnId: turn.turnId,
      settledAt: turn.settledAt,
      ended: turn.status,
      said: [
        ...(first ? [{ by: turnStartedBy(first), text: said(first, part(SAID_CHARACTERS)) }] : []),
        ...added.slice(-part(ADDED_MESSAGES)).map((message) => ({
          by: turnStartedBy(message),
          text: said(message, part(SAID_CHARACTERS / 3)),
        })),
      ],
      reply: reply ? said(reply, part(REPLY_CHARACTERS)) : "",
      capabilities: loads.slice(0, part(LOADED_CAPABILITIES)),
      failedCalls: failed.slice(-part(FAILED_CALLS)).map((call) => ({
        tool: call.toolName,
        status: z.enum(["failed", "denied", "ambiguous"]).parse(call.status),
        input: cut(RequestSchema.parse(call.request), part(CALL_CHARACTERS * 2)),
        error: cut(ErrorSchema.parse(call.response), part(300)),
      })),
      calls: others
        .slice(0, part(CALLS))
        .map((call) => cut(`${call.toolName} ${RequestSchema.parse(call.request)}`, part(CALL_CHARACTERS))),
    })
      .addOptional(Object.values(omitted).some((count) => count > 0) ? { omitted } : undefined)
      .finish();
  };

  /** The whole library. A dry run over a past window does not see what was made in that window. */
  const describeLibrary = async (madeBefore: string | undefined) => {
    const definitions = (await capabilities.listDefinitions()).filter(
      ({ createdAt }) => madeBefore === undefined || createdAt < madeBefore,
    );
    const bindings = new Map(
      (await capabilities.getBindings(definitions.map(({ capabilityId }) => capabilityId))).map((binding) => [
        binding.capabilityId,
        binding,
      ]),
    );
    const trackRecords = await capabilities.trackRecords(
      Array.from(bindings.values(), ({ revision }) => revision.capabilityRevisionId),
    );
    const loads = await capabilities.loadCounts();
    return definitions.flatMap((definition) => {
      const binding = bindings.get(definition.capabilityId);
      if (!binding) return [];
      const { scope, revision } = binding;
      const record = trackRecords.get(revision.capabilityRevisionId);
      const loaded = loads.get(definition.capabilityId);
      return [
        createConditionalObject({
          capabilityId: definition.capabilityId,
          name: definition.name,
          applicability: cut(definition.applicability, 240),
          state: binding.state,
          scope:
            scope.kind === "project"
              ? `project ${scope.project.root}`
              : scope.kind === "session"
                ? `session ${scope.sessionId}`
                : scope.kind,
          activationMode: binding.activationMode,
          bindingRevision: binding.revisionNumber,
          capabilityRevisionId: revision.capabilityRevisionId,
          createdAt: definition.createdAt,
          changedAt: binding.updatedAt,
          trackRecord: {
            helped: record?.helped ?? 0,
            hurt: record?.hurt ?? 0,
            unclear: record?.unclear ?? 0,
          },
          loadedInTurns: loaded?.turns ?? 0,
        })
          .addOptional(loaded && { lastLoadedAt: loaded.lastAt })
          .finish(),
      ];
    });
  };

  const describeTriggers = async () => {
    const unread = new Map(options.unread().map((result) => [result.trigger, result.finishedAt]));
    return (await options.triggers())
      .filter(({ name }) => name !== REFLECTION_TRIGGER)
      .map(({ name, path, enabled, schedule, lastRun }) =>
        createConditionalObject({ name, file: path, enabled })
          .addOptional(schedule && { schedule: `${schedule.words} (${schedule.timezone})` })
          .addOptional(
            lastRun && {
              lastRun: `${lastRun.at} ${lastRun.state}${lastRun.detail ? `: ${cut(lastRun.detail, 200)}` : ""}`,
            },
          )
          .addOptional(unread.has(name) ? { unreadSince: unread.get(name) } : undefined)
          .finish(),
      );
  };

  /** An earlier pass that failed left its changes in place and its turns unread. */
  const describeUnfinished = async (sessionId: string, after: number) => {
    const calls = await records.listPassCalls({ tool: "capabilities.refine", after });
    const changes = await Promise.all(
      calls.map(async (call) => {
        const parsed = RefineCallSchema.safeParse(call);
        if (!parsed.success || call.sessionId === sessionId) return [];
        const { output } = parsed.data.response;
        if (output.status === "no_change" || output.status === "stale") return [];
        const cited = await Promise.all(parsed.data.request.input.evidenceTurns.map(records.sequenceOf));
        // The last completed pass settled after the turns it covered too, and none of those are read again.
        if (!cited.some((sequence) => sequence !== undefined && sequence > after)) return [];
        const { capabilityId, status, message } = output;
        const name = (await capabilities.getDefinition(capabilityId))?.name ?? capabilityId;
        return [{ capabilityId, name, status, summary: cut(message, 200), at: call.createdAt }];
      }),
    );
    return firstWithin(changes.flat(), CHANGES_BYTES);
  };

  const digest = async (sessionId: string, trail: ReflectionTrail, cursor: PageCursor | undefined) => {
    const dryRun = trail.trigger?.dryRun !== undefined;
    const window = await windowOf(trail);
    const { since } = window;
    const from = cursor?.part === "turns" ? cursor.at : (window.after ?? 0);
    const total = await records.countTurns({ after: from, since });
    const madeBefore = await capabilitiesMadeBefore(trail);

    const assemble = (
      next: string | null,
      overview: Pick<DigestPage, "changedByUnfinishedPass" | "capabilities" | "triggers" | "triggersOmitted">,
      turns: readonly PageTurn[],
    ): DigestPage => ({
      next,
      turnsInPage: turns.length,
      turnsLeft: total - turns.length,
      ...overview,
      projects: Array.from(
        Map.groupBy(turns, ({ conversation }) => conversation.project),
        ([project, inProject]) => ({
          project,
          sessions: Array.from(
            Map.groupBy(inProject, ({ turn }) => turn.sessionId),
            ([id, [first, ...rest]]) => ({
              sessionId: id,
              title: first?.conversation.title ?? "",
              ...(first?.conversation.trigger !== undefined && {
                startedByTrigger: first.conversation.trigger,
              }),
              ...(first?.conversation.before && { before: first.conversation.before }),
              turns: [...(first ? [first] : []), ...rest].map(({ described }) => described),
            }),
          ),
        }),
      ),
    });

    let overview: Parameters<typeof assemble>[1] = {};
    if (cursor?.part !== "turns") {
      const offset = cursor?.at ?? 0;
      if (!cursor) {
        const all = await describeTriggers();
        const triggers = firstWithin(all, TRIGGERS_BYTES);
        const changes = dryRun ? [] : await describeUnfinished(sessionId, from);
        overview = {
          ...(changes.length > 0 && { changedByUnfinishedPass: [...changes] }),
          triggers: [...triggers],
          ...(triggers.length < all.length && { triggersOmitted: all.length - triggers.length }),
        };
      }
      const library = (await describeLibrary(madeBefore)).slice(offset);
      const empty = jsonBytes(
        assemble(`capabilities:${String(offset)}`, { ...overview, capabilities: [] }, []),
      );
      const shown = firstWithin(library, PAGE_BYTES - empty);
      overview = { ...overview, capabilities: [...shown] };
      if (shown.length < library.length)
        return { page: assemble(`capabilities:${String(offset + shown.length)}`, overview, []), given: [] };
    }

    const names = new Map<string, Promise<string | undefined>>();
    const visible = async (capabilityId: string): Promise<string | undefined> => {
      const name =
        names.get(capabilityId) ??
        capabilities
          .getDefinition(capabilityId)
          .then((definition) =>
            definition && (madeBefore === undefined || definition.createdAt < madeBefore)
              ? definition.name
              : undefined,
          );
      names.set(capabilityId, name);
      return await name;
    };
    const turns: PageTurn[] = [];
    const describe = async (turn: SettledTurnRecord, share: number): Promise<PageTurn> => {
      const known = turns.find((candidate) => candidate.turn.sessionId === turn.sessionId)?.conversation;
      const of = async (described: SettledTurnRecord, own: readonly MessageRecord[]) =>
        await describeTurn(described, own, visible, !dryRun, share);
      if (known) return { turn, described: await of(turn, known.messages), conversation: known };
      const session = await sessions.get(turn.sessionId);
      const sessionMessages = await messages.listForSession(turn.sessionId);
      const previous = await records.previousTurn(turn);
      return {
        turn,
        described: await of(turn, sessionMessages),
        conversation: {
          messages: sessionMessages,
          project: session?.projectRoot ?? null,
          title: cut(session?.title ?? "", 120),
          trigger: z.object({ trigger: z.object({ name: z.string() }) }).safeParse(session?.metadata).data
            ?.trigger.name,
          before: previous && (await of(previous, sessionMessages)),
        },
      };
    };
    const behind = (last: PageTurn | undefined): string => `turns:${String(last?.turn.sequence ?? from)}`;
    const fits = (candidate: PageTurn): boolean =>
      jsonBytes(assemble(behind(candidate), overview, [...turns, candidate])) <= PAGE_BYTES;
    for (const turn of await records.listTurns({ after: from, since, limit: PAGE_TURNS })) {
      let next = await describe(turn, 1);
      // A turn that is too long even for a page of its own is shown shorter there.
      if (cursor?.part === "turns" && turns.length === 0)
        for (let share = 1 / 2; !fits(next) && share >= SMALLEST_SHARE; share /= 2)
          next = await describe(turn, share);
      else if (!fits(next)) break;
      turns.push(next);
    }
    return {
      page: assemble(total > turns.length ? behind(turns.at(-1)) : null, overview, turns),
      given: turns.flatMap(({ described, conversation }) => [
        ...(conversation.before ? [conversation.before] : []),
        described,
      ]),
    };
  };

  const digestTool = (sessionId: string, trail: ReflectionTrail, isPass: boolean): ToolDefinition =>
    defineTool({
      name: "reflection.digest",
      label: "Read turns to reflect on",
      description:
        "Read a bounded page of what there is to reflect on: first the Capability library with track records and load counts, and the triggers, then the turns that settled since the last completed pass, in the order they settled, grouped by project and session. `said` names who spoke: only `user` is the user. Return each page whole from its own execute call, which is as much as one result shows, and call it again with `next` as `after` until `next` is null. Only turns that came back to you unchanged count as read. It is a map: open any turn in full with the history tools.",
      inputSchema: z.strictObject({ after: CursorSchema.exactOptional() }),
      outputSchema: DigestSchema.transform(toJsonValue),
      effect: () => ({ effect: "read", resource: "reflection:digest", estimatedCost: 0 }),
      execute: async ({ after }) => {
        const { page, given } = await digest(sessionId, trail, after);
        if (isPass) {
          const pass = passes.get(sessionId) ?? begin(sessionId, 0);
          for (const turn of given) pass.given.set(turn.turnId, JSON.stringify(DigestTurnSchema.parse(turn)));
        }
        return toJsonValue(page);
      },
    });

  const judgeable = async (turnId: string, capabilityId: string, madeBefore: string | undefined) => {
    const turn = await foregroundTurns.get(turnId);
    if (!turn?.settledAt) return undefined;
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

  const outcomesTool = (trail: ReflectionTrail) =>
    defineTool({
      name: "capabilities.record_outcomes",
      label: "Record Capability outcomes",
      description:
        "Record how Capabilities served past turns that had loaded them, many at once. Each names the turn, the Capability, and helped, hurt, or unclear with the reason. A revision keeps its first judgment for a turn. A revision that hurt twice and never helped is paused at once.",
      inputSchema: OutcomeInputSchema,
      outputSchema: OutcomeOutputSchema,
      effect: () => ({ effect: "write", resource: "capability:outcomes", estimatedCost: 0 }),
      execute: async ({ outcomes }) => {
        const madeBefore = await capabilitiesMadeBefore(trail);
        const judged = await Promise.all(
          outcomes.map(async (outcome) => ({
            outcome,
            load: await judgeable(outcome.turnId, outcome.capabilityId, madeBefore),
          })),
        );
        if (trail.trigger?.dryRun)
          return {
            outcomes: judged.map(({ outcome: { turnId, capabilityId }, load }) => ({
              turnId,
              capabilityId,
              status: load ? ("recorded" as const) : ("not_loaded" as const),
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
          outcomes: judged.map(({ outcome: { turnId, capabilityId }, load }) => ({
            turnId,
            capabilityId,
            status: !load
              ? ("not_loaded" as const)
              : recorded.next().value?.recorded
                ? ("recorded" as const)
                : ("already_judged" as const),
          })),
          paused: paused.map(({ capabilityId, message }) => ({ capabilityId, message })),
        };
      },
    });

  return Object.freeze({
    /** Writes the trigger file the first time. One that the user removed or changed stays as it is. */
    seed: async (directory: string): Promise<void> => {
      if (await records.get()) return;
      const path = join(directory, `${REFLECTION_TRIGGER}.md`);
      if (!existsSync(path)) await writeFile(path, REFLECTION_TRIGGER_FILE, { mode: 0o600 });
      await records.seed(options.now().toISOString());
    },
    windowOf,
    since: async (): Promise<string | undefined> => (await records.get())?.seededAt,
    /** How many turns a pass would read now. */
    waitingTurns: async (since?: string): Promise<number> =>
      await records.countTurns(await windowOf({ trigger: dryRunTrigger(since) })),
    /** The prompt of a pass that is not started by its file. */
    prompt: (file: string | undefined, dryRun: boolean): string =>
      dryRun ? `${PROMPT}\n\n${DRY_RUN_NOTE}` : (file ?? PROMPT),
    /** The tools that only reflection has. Agents that a pass starts can read and not judge. */
    tools: (sessionId: string, trail: ReflectionTrail, isPass: boolean): readonly ToolDefinition[] => [
      digestTool(sessionId, trail, isPass),
      ...(isPass ? [outcomesTool(trail)] : []),
    ],
    capabilitiesMadeBefore,
    /** Says what a dry run starts with. Its comparison needs that and what it was shown. */
    beginDryRun: (sessionId: string, waiting: number): void => void begin(sessionId, waiting),
    /** The turns that the model of a dry run has seen. Nothing after a restart. */
    readDryRun: (sessionId: string) => passes.get(sessionId),
    /** Whether the digest gave the pass in this session a turn. */
    wasGiven: (sessionId: string, turnId: string): boolean =>
      passes.get(sessionId)?.given.has(turnId) ?? false,
    /**
     * The model of a pass got this text in full. The turns in there were shown, as values or as printed
     * JSON. One of which it took only a part was not.
     */
    shownInFull: markShown,
    /** Learns again from the records what the pass was given and shown, when its turn goes on after a restart. */
    restore: async (sessionId: string, turnId: string): Promise<void> => {
      const pass = begin(sessionId, 0);
      const calls = await toolCalls.listForTurn(sessionId, turnId);
      for (const call of calls) {
        if (call.toolName !== "reflection.digest" || call.status !== "completed") continue;
        const { output } = z.looseObject({ output: DigestSchema }).parse(call.response);
        for (const { sessions: conversations } of output.projects)
          for (const { before, turns } of conversations)
            for (const turn of [...(before ? [before] : []), ...turns])
              pass.given.set(turn.turnId, JSON.stringify(turn));
      }
      for (const call of calls) {
        const shown = ExecuteResultSchema.safeParse(call.response);
        if (call.toolName !== "execute" || call.status !== "completed" || !shown.success) continue;
        for (const { text } of shown.data.content) markShown(sessionId, text);
      }
    },
    /**
     * Ends a pass. Only one that completed moves the cursor, and only to the last turn before the first
     * one that its model was not shown.
     */
    finish: async (
      sessionId: string,
      turnId: string,
      end: { readonly completed: boolean; readonly dryRun: boolean },
    ): Promise<void> => {
      const pass = passes.get(sessionId);
      if (!pass || end.dryRun) return;
      passes.delete(sessionId);
      if (!end.completed) return;
      const waiting = await records.listTurns({
        after: (await records.get())?.covered,
        limit: pass.shown.size + 1,
      });
      const unseen = waiting.findIndex((turn) => !pass.shown.has(turn.turnId));
      const covered = unseen < 0 ? waiting : waiting.slice(0, unseen);
      const last = covered.at(-1);
      if (last)
        await records.completePass({
          turnId,
          covered: last.sequence,
          turns: covered.length,
          finishedAt: options.now().toISOString(),
        });
    },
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
  const { reflection, triggers, foregroundTurns, messages } = workspace.operational;
  const state = await reflection.get();
  const newTurns = await reflection.countTurns({ after: state?.covered });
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
