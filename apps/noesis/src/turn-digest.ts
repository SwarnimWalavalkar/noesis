import { CapabilityRefinementResultSchema } from "@noesis/learning";
import { createConditionalObject, JsonValueSchema, toJsonValue } from "@noesis/domain";
import type { TriggerSummary, UnreadResult } from "@noesis/protocol";
import { MODEL_OUTPUT_BYTES } from "@noesis/runtime-pi";
import { defineTool, type ToolDefinition } from "@noesis/tools";
import {
  type MessageRecord,
  type NoesisWorkspaceStore,
  type SettledTurnRecord,
  type ToolCallRecord,
  type TurnWindow,
  turnStartedBy,
} from "@noesis/workspace";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

const DAY_MS = 24 * 60 * 60_000;
/** The first run of a trigger has no last one, and reads this much. */
const FIRST_RUN_MS = 7 * DAY_MS;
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
/** The code around other calls. Those calls say what it did. */
export const WRAPPER_TOOL = "execute";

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
export function firstWithin<Item extends object>(items: readonly Item[], limit: number): readonly Item[] {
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
  /** The Capabilities that already rest on this turn, whoever published them. */
  ledTo: z.array(z.strictObject({ capabilityId: z.string(), name: z.string() })).exactOptional(),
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
/** What the `execute` calls among these gave to the model. */
export const shownToModel = (calls: readonly ToolCallRecord[]): readonly string[] =>
  calls.flatMap(({ toolName, status, response }) =>
    toolName === WRAPPER_TOOL && status === "completed"
      ? (ExecuteResultSchema.safeParse(response).data?.content ?? []).map(({ text }) => text)
      : [],
  );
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
          /** The turn right before the first one here. An earlier page or run covered it. */
          before: DigestTurnSchema.exactOptional(),
          turns: z.array(DigestTurnSchema),
        }),
      ),
    }),
  ),
  /**
   * Only on the first page with the library. What an earlier run that did not finish already changed
   * because of turns that are read again now.
   */
  changedByUnfinishedRun: z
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
  /** The library comes first when it was asked for. A long one goes on over the next pages, and the turns follow. */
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
  /** Only on the first page with the library. */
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
export const RequestSchema = z.union([
  z.object({ input: JsonValueSchema }).transform(({ input }) => TextSchema.parse(input)),
  TextSchema,
]);
export const ErrorSchema = z
  .object({ error: TextSchema })
  .transform(({ error }) => error)
  .catch("");

const RefineCallSchema = z.object({
  request: z.object({ input: z.object({ evidenceTurns: z.array(z.string()) }) }),
  response: z.object({ output: CapabilityRefinementResultSchema }),
});

/** The turn that reads, or the one that an agent reads for. */
export interface TurnReader {
  readonly sessionId: string;
  readonly turnId: string;
  /** The trigger that started it. It reads on where the last completed run of that trigger stopped. */
  readonly trigger?: string | undefined;
  /** A dry run of reflection, over the turns since that time or since the last pass. */
  readonly dryRun?: { readonly since?: string } | undefined;
}

const DigestInputSchema = z.strictObject({
  after: CursorSchema.exactOptional(),
  since: z.iso
    .datetime({ offset: true })
    .transform((time) => new Date(time).toISOString())
    .exactOptional(),
  project: z
    .string()
    .refine(isAbsolute, "must be an absolute directory")
    .transform((path) => resolve(path))
    .exactOptional(),
  sessionId: z.string().min(1).exactOptional(),
  library: z.boolean().exactOptional(),
});
type DigestQuery = z.output<typeof DigestInputSchema>;

export interface TurnDigestOptions {
  readonly workspace: NoesisWorkspaceStore;
  readonly now: () => Date;
  readonly triggers: () => Promise<readonly TriggerSummary[]>;
  readonly unread: () => readonly UnreadResult[];
}

type ReadingFor = Omit<TurnReader, "sessionId" | "turnId">;

/** What a turn that goes on now was given to read, and how far that moves its trigger. */
interface Reading {
  /** The turns it was given, as JSON. */
  readonly given: Map<string, string>;
  /** Those that its model has seen. */
  readonly shown: Set<string>;
  /** Where its trigger was, for each project it read, or for all of them as undefined. */
  readonly from: Map<string | undefined, TurnWindow>;
  readonly waiting: number;
}

/**
 * Reads the settled turns of the home in bounded pages, and keeps for each trigger how far its runs
 * read. What was read is what the model was shown: a page that the code took and did not return, or one
 * from a run that did not complete, is read again.
 */
export function createTurnDigest(options: TurnDigestOptions) {
  const { workspace } = options;
  const { turnReads: records, messages, toolCalls, sessions, foregroundTurns } = workspace.operational;
  const { capabilities } = workspace;
  /** One for each session, because a session runs one turn at a time. */
  const readings = new Map<string, Reading>();
  const begin = (sessionId: string, waiting = 0): Reading => {
    const reading: Reading = { given: new Map(), shown: new Set(), from: new Map(), waiting };
    readings.set(sessionId, reading);
    return reading;
  };
  const markShown = (sessionId: string, text: string): void => {
    const reading = readings.get(sessionId);
    for (const [turnId, json] of reading?.given ?? [])
      if (text.includes(json) || text.includes(JSON.stringify(json).slice(1, -1))) reading?.shown.add(turnId);
  };

  const windowOf = async (
    { trigger, dryRun }: ReadingFor,
    {
      sessionId,
      since = dryRun?.since ?? (sessionId === undefined ? undefined : new Date(0).toISOString()),
      project,
    }: Pick<DigestQuery, "since" | "project" | "sessionId"> = {},
  ): Promise<TurnWindow> => {
    const window = { reader: trigger, project, sessionId };
    if (since !== undefined) return { ...window, since };
    if (trigger === undefined)
      throw new Error(
        "Only a turn that a trigger started goes on where its last run stopped. Give `since`, such as the time a day ago, or `sessionId`.",
      );
    const readTo = await records.readTo(trigger, project);
    return {
      ...window,
      after:
        readTo ?? (await records.lastBefore(new Date(options.now().getTime() - FIRST_RUN_MS).toISOString())),
    };
  };
  /** A dry run over a past time works with the Capabilities of that time. */
  const capabilitiesMadeBefore = async (reader: ReadingFor): Promise<string | undefined> => {
    if (!reader.dryRun) return undefined;
    const { since, after } = await windowOf(reader);
    return since ?? (after === undefined ? undefined : (await records.turnAt(after))?.settledAt);
  };

  const describeTurn = async (
    turn: SettledTurnRecord,
    sessionMessages: readonly MessageRecord[],
    visible: (capabilityId: string) => Promise<string | undefined>,
    /** What was judged and learned since. A dry run works without it. */
    showHindsight: boolean,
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
    const outcomes = showHindsight ? await capabilities.listTurnOutcomes(turn.turnId) : [];
    const loads = (
      await Promise.all(
        (await capabilities.listTurnLoads(turn.turnId)).map(async ({ capabilityId }) => {
          const name = await visible(capabilityId);
          const judged = outcomes.find((outcome) => outcome.capabilityId === capabilityId)?.result;
          return name === undefined ? [] : [{ capabilityId, name, ...(judged && { judged }) }];
        }),
      )
    ).flat();
    const ledTo = (
      await Promise.all(
        (showHindsight ? await capabilities.listLearnedFromTurn(turn.turnId) : []).map(
          async (capabilityId) => {
            const name = await visible(capabilityId);
            return name === undefined ? [] : [{ capabilityId, name }];
          },
        ),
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
      .addOptional(ledTo.length > 0 ? { ledTo: ledTo.slice(0, part(LOADED_CAPABILITIES)) } : undefined)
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

  const describeTriggers = async (reader: string | undefined) => {
    const unread = new Map(options.unread().map((result) => [result.trigger, result.finishedAt]));
    return (await options.triggers())
      .filter(({ name }) => name !== reader)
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

  /** An earlier run that failed left its changes in place and its turns unread. */
  const describeUnfinished = async (trigger: string, turnId: string, after: number) => {
    const calls = await records.listRunCalls({ trigger, tool: "capabilities.refine", after });
    const changes = await Promise.all(
      calls.map(async (call) => {
        const parsed = RefineCallSchema.safeParse(call);
        if (!parsed.success || call.turnId === turnId) return [];
        const { output } = parsed.data.response;
        if (!("capabilityId" in output) || output.status === "stale") return [];
        const cited = await Promise.all(parsed.data.request.input.evidenceTurns.map(records.sequenceOf));
        // The last completed run settled after the turns it covered too, and none of those are read again.
        if (!cited.some((sequence) => sequence !== undefined && sequence > after)) return [];
        const { capabilityId, status, message } = output;
        const name = (await capabilities.getDefinition(capabilityId))?.name ?? capabilityId;
        return [{ capabilityId, name, status, summary: cut(message, 200), at: call.createdAt }];
      }),
    );
    return firstWithin(changes.flat(), CHANGES_BYTES);
  };

  const digest = async (reader: TurnReader, { after: cursor, library = false, ...query }: DigestQuery) => {
    const isDryRun = reader.dryRun !== undefined;
    const window = await windowOf(reader, query);
    const from = cursor?.part === "turns" ? cursor.at : (window.after ?? 0);
    const total = await records.count({ ...window, after: from });
    const madeBefore = await capabilitiesMadeBefore(reader);

    const assemble = (
      next: string | null,
      overview: Pick<DigestPage, "changedByUnfinishedRun" | "capabilities" | "triggers" | "triggersOmitted">,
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
    if (cursor?.part === "capabilities" || (library && !cursor)) {
      const offset = cursor?.at ?? 0;
      if (!cursor) {
        const all = await describeTriggers(reader.trigger);
        const triggers = firstWithin(all, TRIGGERS_BYTES);
        const changes =
          isDryRun || reader.trigger === undefined
            ? []
            : await describeUnfinished(reader.trigger, reader.turnId, from);
        overview = {
          ...(changes.length > 0 && { changedByUnfinishedRun: [...changes] }),
          triggers: [...triggers],
          ...(triggers.length < all.length && { triggersOmitted: all.length - triggers.length }),
        };
      }
      const definitions = (await describeLibrary(madeBefore)).slice(offset);
      const empty = jsonBytes(
        assemble(`capabilities:${String(offset)}`, { ...overview, capabilities: [] }, []),
      );
      const shown = firstWithin(definitions, PAGE_BYTES - empty);
      overview = { ...overview, capabilities: [...shown] };
      if (shown.length < definitions.length)
        return {
          window,
          page: assemble(`capabilities:${String(offset + shown.length)}`, overview, []),
          given: [],
        };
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
        await describeTurn(described, own, visible, !isDryRun, share);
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
    for (const turn of await records.list({ ...window, after: from, limit: PAGE_TURNS })) {
      let next = await describe(turn, 1);
      // A turn that is too long even for a page of its own is shown shorter there.
      if (overview.capabilities === undefined && turns.length === 0)
        for (let share = 1 / 2; !fits(next) && share >= SMALLEST_SHARE; share /= 2)
          next = await describe(turn, share);
      else if (!fits(next)) break;
      turns.push(next);
    }
    return {
      window,
      page: assemble(total > turns.length ? behind(turns.at(-1)) : null, overview, turns),
      given: turns.flatMap(({ described, conversation }) => [
        ...(conversation.before ? [conversation.before] : []),
        described,
      ]),
    };
  };

  /** A turn was given a page. One that goes on for its trigger moves that forward when it completes. */
  const giveTo = async (
    { sessionId, trigger, dryRun }: TurnReader,
    window: TurnWindow,
    turns: readonly DigestTurn[],
  ): Promise<void> => {
    const reading = readings.get(sessionId) ?? begin(sessionId);
    for (const turn of turns) reading.given.set(turn.turnId, JSON.stringify(DigestTurnSchema.parse(turn)));
    if (trigger === undefined || dryRun || window.since !== undefined || reading.from.has(window.project))
      return;
    reading.from.set(window.project, window);
    // A first run that fails or finds nothing leaves the next one the same start.
    await records.startAt(trigger, window.project, window.after ?? 0);
  };

  return Object.freeze({
    /** `reads` is false for an agent, which reads and moves nothing. */
    tool: (reader: TurnReader, reads: boolean): ToolDefinition =>
      defineTool({
        name: "history.digest",
        label: "Read past turns",
        description:
          "Read what happened in Noesis, in bounded pages: the turns that settled, in the order they settled, grouped by project and session, with who said what, the reply, the calls, what failed, and in `ledTo` the Capabilities that already rest on a turn. In a turn that a trigger started, without `since`, it goes on after the turns that the last completed run of that trigger read (the first run: the last 7 days), and leaves out the turns that this trigger started. Every other turn gives `since`, a time with its offset such as 2027-03-31T09:00:00+02:00. `project` is the absolute directory of one project, with a place of its own. `sessionId` reads one session from its start and moves no place. `library: true` puts the Capability library with track records and load counts, and the triggers, before the turns. `said` names who spoke: only `user` is the user. Return each page whole from its own execute call, which is as much as one result shows, and call it again with `next` as `after`, and the same other arguments, until `next` is null. Only turns that came back to you unchanged count as read. It is a map: open any session in full with history.open_session.",
        inputSchema: DigestInputSchema,
        outputSchema: DigestSchema.transform(toJsonValue),
        effect: () => ({ effect: "read", resource: "noesis-history:digest", estimatedCost: 0 }),
        execute: async (query) => {
          const { page, given, window } = await digest(reader, query);
          if (reads) await giveTo(reader, window, given);
          return toJsonValue(page);
        },
      }),
    /** How many turns this reader would read now. */
    waiting: async (reader: ReadingFor): Promise<number> => await records.count(await windowOf(reader)),
    capabilitiesMadeBefore,
    /** Says what a dry run starts with. Its comparison needs that and what it was shown. */
    beginDryRun: (sessionId: string, waiting: number): void => void begin(sessionId, waiting),
    /** The turns that the model of a dry run has seen. Nothing after a restart. */
    readDryRun: (sessionId: string) => readings.get(sessionId),
    /** Whether the turn of this session goes on for its trigger, so that it looks back at other turns. */
    looksBack: (sessionId: string): boolean => (readings.get(sessionId)?.from.size ?? 0) > 0,
    /** Whether the digest showed the model of this session's turn another turn. */
    wasShown: (sessionId: string, turnId: string): boolean =>
      readings.get(sessionId)?.shown.has(turnId) ?? false,
    /**
     * Whether a turn has read another one, which has ended: the digest showed it to its model, or both
     * are in one session.
     */
    hasRead: async ({ sessionId }: Pick<TurnReader, "sessionId">, turnId: string): Promise<boolean> => {
      const turn = await foregroundTurns.get(turnId);
      return (
        turn?.settledAt !== undefined &&
        (turn.sessionId === sessionId || (readings.get(sessionId)?.shown.has(turnId) ?? false))
      );
    },
    /**
     * A model got this text in full. The turns in there were shown, as values or as printed JSON. One of
     * which it took only a part was not.
     */
    shownInFull: markShown,
    /** Learns again from the records what a turn was given and shown, when it goes on after a restart. */
    restore: async (reader: TurnReader): Promise<void> => {
      const calls = (await toolCalls.listForTurn(reader.sessionId, reader.turnId)).filter(
        ({ status }) => status === "completed",
      );
      for (const call of calls) {
        if (call.toolName !== "history.digest") continue;
        const { output } = z.object({ output: DigestSchema }).parse(call.response);
        const { input } = z.object({ input: DigestInputSchema }).parse(call.request);
        await giveTo(
          reader,
          await windowOf(reader, input),
          output.projects.flatMap(({ sessions: conversations }) =>
            conversations.flatMap(({ before, turns }) => [...(before ? [before] : []), ...turns]),
          ),
        );
      }
      if (!readings.has(reader.sessionId)) return;
      for (const text of shownToModel(calls)) markShown(reader.sessionId, text);
    },
    /**
     * Ends a turn. Only one that completed, with no agent of it still at work, moves its trigger, and
     * only to the last turn before the first one that its model was not shown.
     */
    finish: async (
      { sessionId, turnId, trigger, dryRun }: TurnReader,
      isComplete: () => Promise<boolean>,
    ): Promise<void> => {
      const reading = readings.get(sessionId);
      if (!reading || dryRun) return;
      readings.delete(sessionId);
      if (trigger === undefined || reading.from.size === 0 || !(await isComplete())) return;
      for (const [project, window] of reading.from) {
        const waiting = await records.list({
          ...window,
          after: Math.max(window.after ?? 0, (await records.readTo(trigger, project)) ?? 0),
          limit: reading.shown.size + 1,
        });
        const unseen = waiting.findIndex((turn) => !reading.shown.has(turn.turnId));
        const read = unseen < 0 ? waiting : waiting.slice(0, unseen);
        const last = read.at(-1);
        if (last)
          await records.complete({
            trigger,
            project,
            turnId,
            readTo: last.sequence,
            turns: read.length,
            finishedAt: options.now().toISOString(),
          });
      }
    },
  });
}
export type TurnDigest = ReturnType<typeof createTurnDigest>;
