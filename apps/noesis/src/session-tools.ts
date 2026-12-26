import type { ModelRoute } from "@noesis/protocol";
import type { AgentContextInspection, FrozenTurnPlan } from "@noesis/agent-types";
import { ThinkingLevelSchema, type ResolvedNoesisConfig } from "@noesis/config";
import { createConditionalObject } from "@noesis/domain";
import { defineTool, type ToolDefinition } from "@noesis/tools";
import { supportedThinkingLevels } from "./config-tools.ts";
import type { ContextCheckpointRecord, SessionRecord } from "@noesis/workspace";
import { z } from "zod";

export interface SessionPort {
  readonly session: (sessionId: string) => Promise<SessionRecord | undefined>;
  /** Settings the user or agent may change on a running session. */
  readonly settings: (sessionId: string) => {
    readonly title: string;
    readonly thinkingLevel: FrozenTurnPlan["thinkingLevel"];
  };
  /** Applies the given settings together in one write. */
  readonly updateSettings: (
    sessionId: string,
    change: { readonly title?: string; readonly thinkingLevel?: FrozenTurnPlan["thinkingLevel"] },
  ) => Promise<void>;
  /** The model catalog, for checking which reasoning levels the session's model supports. */
  readonly modelRoutes: () => readonly Pick<ModelRoute, "provider" | "model" | "thinkingLevels">[];
  readonly completedTurns: (sessionId: string) => number;
  /** The live configuration, for the default route and context settings. */
  readonly config: () => ResolvedNoesisConfig;
  /** The same read model as /context: the last model request, or a preview before the first one. */
  readonly inspectContext: (sessionId: string) => Promise<AgentContextInspection>;
  /** Compaction checkpoints from oldest to the active one. */
  readonly checkpoints: (sessionId: string) => Promise<readonly ContextCheckpointRecord[]>;
}

/** The time on this computer with its offset, as a trigger's `at` takes it. */
function localNow(now = new Date()): string {
  const offset = -now.getTimezoneOffset();
  const part = (value: number): string => String(Math.floor(Math.abs(value))).padStart(2, "0");
  const shown = new Date(now.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${shown}${offset < 0 ? "-" : "+"}${part(offset / 60)}:${part(offset % 60)}`;
}

const ROUTE_KEYS = ["provider", "model", "thinkingLevel"] as const;
const MAX_TITLE_CHARACTERS = 120;

const routeFields = { provider: z.string(), model: z.string(), thinkingLevel: ThinkingLevelSchema };
const RouteSchema = z.strictObject(routeFields);
const UsageSchema = z.strictObject({
  inputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  estimatedCost: z.number(),
});
const SessionInspectOutputSchema = z.strictObject({
  session: z.strictObject({
    sessionId: z.string(),
    title: z.string(),
    project: z.strictObject({ projectId: z.string(), root: z.string() }).nullable(),
    createdAt: z.string().nullable(),
    /** The time on this computer, to write a trigger's `at`. */
    now: z.string(),
    completedTurns: z.number(),
    turnId: z.string(),
  }),
  route: z.strictObject({
    ...routeFields,
    default: RouteSchema,
    differsFromDefault: z.array(z.enum(ROUTE_KEYS)),
    /** Differs from thinkingLevel after /reasoning or session.update during this turn. */
    nextTurnThinkingLevel: ThinkingLevelSchema,
    note: z.string(),
    subAgentDefaults: z.strictObject({ ...routeFields, requestTokenBudget: z.number() }).nullable(),
  }),
  context: z.strictObject({
    source: z.enum(["request", "preview"]),
    capturedAt: z.string(),
    provider: z.string(),
    model: z.string(),
    contextWindow: z.number(),
    requestBudget: z.number(),
    outputReserve: z.number(),
    usedTokens: z.number(),
    percentOfWindow: z.number(),
    percentOfRequestBudget: z.number(),
    components: z.array(z.strictObject({ label: z.string(), tokens: z.number() })),
    cache: z
      .strictObject({ inputTokens: z.number(), readTokens: z.number(), writeTokens: z.number() })
      .nullable(),
    note: z.string(),
    historyBudget: z.number().nullable(),
    autoCompact: z.boolean(),
  }),
  compaction: z.strictObject({
    checkpoints: z.number(),
    notesInContext: z.number(),
    omittedNotes: z.number(),
    history: z.array(
      z.strictObject({
        checkpointId: z.string(),
        createdAt: z.string(),
        kind: z.enum(["legacy_snapshot", "note_delta"]),
        messagesCovered: z.number(),
        summaryTokens: z.number(),
        tokenBudget: z.number(),
        ...routeFields,
        usage: UsageSchema,
      }),
    ),
    note: z.string(),
  }),
  permissions: z.strictObject({
    effects: z.array(z.string()),
    resourcePatterns: z.array(z.string()),
    credentialRefs: z.array(z.string()),
  }),
});

const percent = (part: number, whole: number): number =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0;

/** Summarizes /context's component breakdown without the component text, which is already in the prompt. */
function summarizeContextWindow(inspection: AgentContextInspection) {
  const usedTokens = inspection.components.reduce((sum, component) => sum + component.tokens, 0);
  return {
    source: inspection.source,
    capturedAt: inspection.capturedAt,
    provider: inspection.provider,
    model: inspection.model,
    contextWindow: inspection.contextWindow,
    requestBudget: inspection.inputBudget,
    outputReserve: inspection.outputReserve,
    usedTokens,
    percentOfWindow: percent(usedTokens, inspection.contextWindow),
    percentOfRequestBudget: percent(usedTokens, inspection.inputBudget),
    components: inspection.components.map(({ label, tokens }) => ({ label, tokens })),
    cache: inspection.cache
      ? {
          inputTokens: inspection.cache.inputTokens,
          readTokens: inspection.cache.readTokens,
          writeTokens: inspection.cache.writeTokens,
        }
      : null,
    note: inspection.note,
  };
}

/** Read-only facts about the running session, bound to the frozen plan of the current turn. */
export function createSessionTools(port: SessionPort, plan: FrozenTurnPlan): readonly ToolDefinition[] {
  return Object.freeze([createSessionInspectionTool(port, plan), createSessionUpdateTool(port, plan)]);
}

function createSessionInspectionTool(port: SessionPort, plan: FrozenTurnPlan): ToolDefinition {
  return defineTool({
    name: "session.inspect",
    label: "Inspect this session",
    description:
      "Read facts about the current session: its identity and project, the model route this turn runs on and how it compares with the configured default, context window use broken down like /context, compaction history, and this turn's permissions. Use this to answer 'which model are you using', 'how full is your context', or 'has this session been compacted'. The full earlier transcript is the codemode `context` object, not part of this result.",
    inputSchema: z.strictObject({}),
    outputSchema: SessionInspectOutputSchema,
    effect: () => ({ effect: "read", resource: `session:${plan.sessionId}`, estimatedCost: 0 }),
    execute: async () => {
      const [session, inspection, checkpoints] = await Promise.all([
        port.session(plan.sessionId),
        port.inspectContext(plan.sessionId),
        port.checkpoints(plan.sessionId),
      ]);
      const config = port.config();
      const defaults = {
        provider: config.agent.provider,
        model: config.agent.model,
        thinkingLevel: config.agent.thinkingLevel,
      };
      const route = { provider: plan.provider, model: plan.model, thinkingLevel: plan.thinkingLevel };
      const differsFromDefault = ROUTE_KEYS.filter((key) => route[key] !== defaults[key]);
      return {
        session: {
          sessionId: plan.sessionId,
          title: port.settings(plan.sessionId).title,
          project: plan.project ? { projectId: plan.project.projectId, root: plan.project.root } : null,
          createdAt: session?.createdAt ?? null,
          now: localNow(),
          completedTurns: port.completedTurns(plan.sessionId),
          turnId: plan.turnId,
        },
        route: {
          ...route,
          default: defaults,
          differsFromDefault,
          nextTurnThinkingLevel: port.settings(plan.sessionId).thinkingLevel,
          note: "The provider and model are pinned for the session; only the user can switch them, with /provider or /model, which starts a new session. session.update or /reasoning changes the reasoning level from the next turn. config.update changes only the defaults for new sessions.",
          subAgentDefaults: plan.subAgentDefaults ? { ...plan.subAgentDefaults } : null,
        },
        context: {
          ...summarizeContextWindow(inspection),
          historyBudget: plan.contextTokenBudget ?? null,
          autoCompact: config.context.autoCompact ?? true,
        },
        compaction: {
          checkpoints: checkpoints.length,
          notesInContext: plan.contextCheckpoint?.notes?.length ?? (plan.contextCheckpoint ? 1 : 0),
          omittedNotes: plan.contextCheckpoint?.omittedNoteCount ?? 0,
          history: checkpoints.map((checkpoint) => ({
            checkpointId: checkpoint.checkpointId,
            createdAt: checkpoint.createdAt,
            kind: checkpoint.summaryKind,
            messagesCovered: checkpoint.sources.length,
            summaryTokens: checkpoint.estimatedSummaryTokens,
            tokenBudget: checkpoint.tokenBudget,
            provider: checkpoint.provider,
            model: checkpoint.model,
            thinkingLevel: checkpoint.thinkingLevel,
            usage: { ...checkpoint.usage },
          })),
          note: "Compaction notes are already in your prompt; this lists when and how they were made.",
        },
        permissions: {
          effects: [...plan.permissionSnapshot.effects],
          resourcePatterns: [...plan.permissionSnapshot.resourcePatterns],
          credentialRefs: [...plan.permissionSnapshot.credentialRefs],
        },
      };
    },
  });
}

const SessionTitleText = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TITLE_CHARACTERS)
  .regex(/^\P{Cc}*$/u, "Title must not contain control characters");
/** A session title, from session.update or the session titler. */
export const SessionTitleSchema = z.strictObject({ title: SessionTitleText });
const SessionUpdateInputSchema = z
  .strictObject({
    thinkingLevel: ThinkingLevelSchema.optional(),
    title: SessionTitleText.optional(),
  })
  .refine((input) => input.thinkingLevel !== undefined || input.title !== undefined, {
    message: "Set thinkingLevel, title, or both",
  });
const SessionSettingsSchema = z.strictObject({ title: z.string(), thinkingLevel: ThinkingLevelSchema });
const SessionUpdateOutputSchema = z.strictObject({
  sessionId: z.string(),
  previous: SessionSettingsSchema,
  current: SessionSettingsSchema,
  appliesWhen: z.string(),
});

/** Changes the running session's own settings. Model and provider stay pinned; compaction stays with the user. */
function createSessionUpdateTool(port: SessionPort, plan: FrozenTurnPlan): ToolDefinition {
  return defineTool({
    name: "session.update",
    label: "Update this session",
    description:
      "Change the current session's reasoning level or title. The reasoning level must be one the session's model supports and applies from the next turn; this turn keeps its level. Setting a title replaces the one Noesis generated from the first message, and it is what /resume shows. The session's model and provider cannot change here: the user switches them with /model or /provider, which starts a new session. Use config.update to change defaults for future sessions.",
    inputSchema: SessionUpdateInputSchema,
    outputSchema: SessionUpdateOutputSchema,
    effect: () => ({ effect: "write", resource: `session:${plan.sessionId}`, estimatedCost: 0 }),
    execute: async ({ thinkingLevel, title }) => {
      const previous = port.settings(plan.sessionId);
      if (thinkingLevel !== undefined) {
        const route = port
          .modelRoutes()
          .find((candidate) => candidate.provider === plan.provider && candidate.model === plan.model);
        const supported = route ? supportedThinkingLevels(route) : undefined;
        if (supported && !supported.includes(thinkingLevel))
          throw new Error(
            `${plan.provider}/${plan.model} does not support reasoning level ${thinkingLevel}. Supported: ${supported.join(", ")}`,
          );
      }
      await port.updateSettings(
        plan.sessionId,
        createConditionalObject({})
          .addOptional(thinkingLevel !== undefined ? { thinkingLevel } : undefined)
          .addOptional(title !== undefined ? { title } : undefined)
          .finish(),
      );
      const current = port.settings(plan.sessionId);
      return {
        sessionId: plan.sessionId,
        previous: { title: previous.title, thinkingLevel: previous.thinkingLevel },
        current: { title: current.title, thinkingLevel: current.thinkingLevel },
        appliesWhen: `The reasoning level applies from the next turn; this turn keeps ${plan.thinkingLevel}. The title applies now.`,
      };
    },
  });
}
