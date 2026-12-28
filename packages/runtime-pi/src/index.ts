import { imageBlocks } from "./image-input.ts";
import { installPromptCacheKey } from "./prompt-cache.ts";
import {
  canonicalJson,
  capabilityGuidance,
  createConditionalObject,
  learnedCapabilitySkillName,
  sha256,
} from "@noesis/domain";
import { AgentHarness, TODO_CONTEXT, type AgentLane, type Skill } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  Models,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  type AgentAssistantMessageBoundary,
  type AgentContextUsage,
  type AgentContextInspection,
  type AgentRuntimeImage,
  type AgentRuntimeEvent,
  type AgentUsage,
  type AgentRuntimeRequest,
  type AgentRuntimeResult,
  type AgentSteerResult,
  capabilityFolderIndex,
  type FrozenPastToolCall,
  type FrozenTurnPlan,
  type NoesisAgentRuntime,
  type PastToolCall,
  pastToolCallDigest,
  renderFrozenConversationHistoryContent,
  validateFrozenTurnPlan,
} from "@noesis/agent-types";
import { toAgentActionPayload } from "./action-payload.ts";
import { inspectCacheUsage, requestContextComponents } from "./context-inspection.ts";
import { createPiRequestBudgetProjector, createPiRequestGuardedModels } from "./context-budget.ts";
import {
  createPiExecuteTool,
  type PiCodeExecutionAdapter,
  type PreparedPiCodeExecution,
} from "./execute-tool.ts";
import {
  createBrokerToolAliases,
  createPiBrokerTools,
  FOREGROUND_DIRECT_TOOL_NAMES,
} from "./broker-tools.ts";
import {
  createJournaledPiSession,
  NOESIS_PI_COMPACTION_SETTINGS,
  NOESIS_PI_LANE_NAME,
} from "./session-lifecycle.ts";
import {
  addAbsenceNotice,
  checkRunContract,
  releasePart,
  holdAtSafePoint,
  readRunSoFar,
  RUNTIME_NAME,
  type TakenSteer,
  userMessageText,
} from "./run-resume.ts";
import { resolvePiSkillInvocation } from "./skill-invocation.ts";
import type { PiSkillLibrary, PiSkillResource } from "./skill-library.ts";
export type {
  AgentCompletedStopReason,
  AgentContextUsage,
  AgentRuntimeEvent,
  AgentRuntimeRequest,
  AgentRuntimeResult,
  AgentSteerResult,
  AgentThinkingLevel,
  NoesisAgentRuntime,
} from "@noesis/agent-types";
export * from "./action-payload.ts";
export * from "./auth.ts";
export * from "./auth-recovery.ts";
export * from "./context-budget.ts";
export * from "./execute-tool.ts";
export * from "./broker-tools.ts";
export { MODEL_OUTPUT_BYTES, presentModelOutput } from "./model-output.ts";
export { foregroundToolContext } from "./context-inspection.ts";
export * from "./model-catalog.ts";
export * from "./model-selection.ts";
export * from "./mcp-sampling.ts";
import { usageOf } from "./usage.ts";
export * from "./pi-role-backend.ts";
export * from "./provider-ids.ts";
export * from "./role-context.ts";
export * from "./role-runner.ts";
export * from "./role-types.ts";
export * from "./skill-invocation.ts";
export * from "./package-source.ts";
export * from "./skill-library.ts";
export * from "./subagent-output.ts";
export * from "./subagent-run.ts";
function assistantText(message: { readonly content: readonly unknown[] }): string {
  return message.content
    .flatMap((part) => {
      if (!part || typeof part !== "object" || !("type" in part) || part.type !== "text" || !("text" in part))
        return [];
      return typeof part.text === "string" ? [part.text] : [];
    })
    .join("");
}
function assistantReasoning(message: { readonly content: readonly unknown[] }): string {
  return message.content
    .flatMap((part) => {
      if (
        !part ||
        typeof part !== "object" ||
        !("type" in part) ||
        part.type !== "thinking" ||
        !("thinking" in part) ||
        ("redacted" in part && part.redacted === true)
      )
        return [];
      return typeof part.thinking === "string" && part.thinking.length > 0 ? [part.thinking] : [];
    })
    .join("\n\n");
}
function escapeSkillPromptXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
export function formatSkillsForNoesisPrompt(
  skills: readonly Pick<Skill, "name" | "description" | "disableModelInvocation">[],
  canLoad: boolean,
): string {
  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  if (!canLoad || visible.length === 0) return "";
  return [
    "The following skills provide specialized instructions for matching tasks.",
    "Load the full frozen instructions through `execute` with `tools.skills.load({ name })`; do not read a listed skill as a project file.",
    "",
    "<available_skills>",
    ...visible.flatMap((skill) => [
      "  <skill>",
      `    <name>${escapeSkillPromptXml(skill.name)}</name>`,
      `    <description>${escapeSkillPromptXml(skill.description)}</description>`,
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
}
function verifyFrozenRequest(request: AgentRuntimeRequest): FrozenTurnPlan | undefined {
  if (!request.frozenTurnPlan) return undefined;
  const plan = validateFrozenTurnPlan(request.frozenTurnPlan);
  if (
    plan.sessionId !== request.trailId ||
    plan.provider !== request.provider ||
    plan.model !== request.model ||
    plan.thinkingLevel !== request.thinkingLevel ||
    plan.renderedSystemPrompt !== request.systemPrompt
  )
    throw new Error(`Runtime request does not match frozen turn plan ${plan.planId}`);
  for (const selection of plan.selectedCapabilities) {
    // An on-demand Capability reaches the model as a skill, so its text is not in the prompt.
    if (selection.delivery === "on_demand") continue;
    for (const effect of selection.effects) {
      if (effect.kind !== "instruction") continue;
      // A Capability file reaches the prompt as its guidance only.
      const content = capabilityGuidance(effect.material.content).trim();
      if (content && !plan.renderedSystemPrompt.includes(content))
        throw new Error(
          `Frozen turn plan ${plan.planId} does not serve instruction effect ${effect.material.revision.revisionId}`,
        );
    }
  }
  return plan;
}
/**
 * An on-demand Capability's instructions as one skill. The model sees its name and "when" text
 * and loads the body when the Capability applies.
 */
function onDemandCapabilitySkill(
  selection: FrozenTurnPlan["selectedCapabilities"][number],
): PiSkillResource | undefined {
  const instructions = selection.effects.flatMap((effect) =>
    effect.kind === "instruction" ? [effect.material] : [],
  );
  const first = instructions[0];
  if (!first) return undefined;
  const content = [
    `# ${selection.name}`,
    `Use when: ${selection.applicability}`,
    ...instructions.map((material) => capabilityGuidance(material.content).trim()),
    ...capabilityFolderIndex(selection),
  ].join("\n\n");
  return Object.freeze({
    name: learnedCapabilitySkillName(selection.capabilityId, selection.name),
    description: `Learned Capability "${selection.name}". Use when: ${selection.applicability}`,
    content,
    filePath: first.revision.workingPath,
    contentDigest: sha256(content),
    capabilityRevision: first.revision,
    disableModelInvocation: false,
  });
}
function capabilitySkillResources(plan: FrozenTurnPlan | undefined): readonly PiSkillResource[] {
  if (!plan) return Object.freeze([]);
  return Object.freeze(
    plan.selectedCapabilities.flatMap((selection) => {
      const skill = selection.delivery === "on_demand" ? onDemandCapabilitySkill(selection) : undefined;
      return skill ? [skill] : [];
    }),
  );
}
function mergeSkillResources(
  discovered: readonly PiSkillResource[],
  capability: readonly PiSkillResource[],
): readonly PiSkillResource[] {
  const merged = new Map(discovered.map((skill) => [skill.name, skill]));
  const commandOwners = new Map<string, string>();
  for (const skill of discovered)
    for (const command of [skill.name, ...(skill.aliases ?? [])]) commandOwners.set(command, skill.name);
  for (const skill of capability) {
    const existing = merged.get(skill.name);
    if (existing && existing.contentDigest !== skill.contentDigest)
      throw new Error(`Capability skill ${skill.name} conflicts with another frozen skill`);
    if (existing) continue;
    const commandOwner = commandOwners.get(skill.name);
    if (commandOwner)
      throw new Error(
        `Capability skill ${skill.name} conflicts with an explicit command owned by ${commandOwner}`,
      );
    merged.set(skill.name, skill);
    commandOwners.set(skill.name, skill.name);
  }
  return Object.freeze([...merged.values()].sort((left, right) => left.name.localeCompare(right.name)));
}
/** Accepts the calls that the plan names, as SQLite still has them. */
function plannedToolCalls(
  planId: string,
  planned: readonly FrozenPastToolCall[] = [],
  given: readonly PastToolCall[] = [],
): readonly PastToolCall[] {
  if (
    planned.length !== given.length ||
    planned.some(({ contentDigest }, index) => {
      const call = given[index];
      return !call || pastToolCallDigest(call) !== contentDigest;
    })
  )
    throw new Error(`Runtime history tool calls do not match frozen turn plan ${planId}`);
  return given;
}
function historyForRequest(
  request: AgentRuntimeRequest,
  plan: FrozenTurnPlan | undefined,
): NonNullable<AgentRuntimeRequest["history"]> {
  if (!plan) return Object.freeze([...(request.history ?? [])]);
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  const frozen: NonNullable<AgentRuntimeRequest["history"]> = Object.freeze([
    ...(plan.contextCheckpoint
      ? [
          Object.freeze({
            role: "assistant" as const,
            content: plan.contextCheckpoint.summary,
            createdAt: plan.contextCheckpoint.createdAt,
          }),
        ]
      : []),
    ...(plan.conversationHistory ?? []).map((entry) =>
      Object.freeze({
        role: entry.role,
        content: renderFrozenConversationHistoryContent(entry),
        createdAt: entry.createdAt,
        attachments: entry.attachments,
      }),
    ),
  ]);
  if (request.history !== undefined) {
    const matches =
      request.history.length === frozen.length &&
      request.history.every(
        (message, index) =>
          message.role === frozen[index]?.role &&
          message.content === frozen[index]?.content &&
          message.createdAt === frozen[index]?.createdAt &&
          canonicalJson(message.attachments ?? []) === canonicalJson(frozen[index]?.attachments ?? []),
      );
    if (!matches) throw new Error(`Runtime history does not match frozen turn plan ${plan.planId}`);
  }
  return frozen.map((entry, index) => {
    const images = request.history?.[index]?.images ?? [];
    const omitted = request.history?.[index]?.omittedImageArtifactIds ?? [];
    const imageRefs = (entry.attachments ?? []).filter((attachment) =>
      attachment.mimeType.startsWith("image/"),
    );
    const omissionCounts = new Map<string, number>();
    for (const id of omitted) omissionCounts.set(id, (omissionCounts.get(id) ?? 0) + 1);
    // References may repeat. Each omission accounts for one occurrence, not every
    // occurrence of an artifact that may also have an admitted image block.
    const expected = [...imageRefs]
      .reverse()
      .filter((attachment) => {
        const id = attachment.artifact.artifactId;
        const count = omissionCounts.get(id) ?? 0;
        if (!count) return true;
        omissionCounts.set(id, count - 1);
        return false;
      })
      .reverse();
    if ([...omissionCounts.values()].some((count) => count !== 0))
      throw new Error(`Runtime history omissions do not match frozen turn plan ${plan.planId}`);
    const plannedEntry = plan.conversationHistory?.[index - (plan.contextCheckpoint ? 1 : 0)];
    const toolCalls = plannedToolCalls(
      plan.planId,
      plan.contextCheckpoint && index === 0 ? plan.contextCheckpoint.toolCalls : plannedEntry?.toolCalls,
      request.history?.[index]?.toolCalls,
    );
    if (
      images.length !== expected.length ||
      images.some((image, imageIndex) => {
        const expectedRef = expected[imageIndex];
        const digest = plannedEntry?.imageDigests?.find(
          (item) => item.artifactId === expectedRef?.artifact.artifactId,
        )?.contentDigest;
        return (
          image.mimeType !== expectedRef?.mimeType ||
          !digest ||
          sha256(Buffer.from(image.data, "base64")) !== digest
        );
      })
    )
      throw new Error(`Runtime history images do not match frozen turn plan ${plan.planId}`);
    // Frozen content already includes authoritative attachment text. Never forward a caller override.
    return Object.freeze({ ...entry, images, toolCalls });
  });
}
export interface AssistantDeltaAggregator {
  /** Start the next Pi assistant message in the same tool-loop turn. */
  readonly beginMessage: () => void;
  /** Return the exact display delta, including a separator between text-bearing assistant messages. */
  readonly push: (delta: string) => string;
  readonly text: () => string;
}
export function createAssistantDeltaAggregator(): AssistantDeltaAggregator {
  let aggregate = "";
  let currentMessageHasText = false;
  return {
    beginMessage() {
      currentMessageHasText = false;
    },
    push(delta) {
      if (!delta) return "";
      const separator = aggregate && !currentMessageHasText ? "\n\n" : "";
      const emitted = `${separator}${delta}`;
      aggregate += emitted;
      currentMessageHasText = true;
      return emitted;
    },
    text: () => aggregate,
  };
}
const EARLIER_WORK_NOTICE =
  "[Message from Noesis, not from the user: this session goes on. First come notes on its earlier part and the tool calls made there.]";
const emptyUsage = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }),
});
function historyTimestamp(createdAt: string | undefined, fallback: number): number {
  if (!createdAt) return fallback;
  const parsed = Date.parse(createdAt);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function priorUserMessage(
  content: string,
  timestamp: number,
  images?: readonly AgentRuntimeImage[],
): UserMessage {
  const message: UserMessage = {
    role: "user",
    content: [{ type: "text", text: content }, ...imageBlocks(images)],
    timestamp,
  };
  return Object.freeze(message);
}
function priorAssistantMessage(
  content: string,
  timestamp: number,
  model: NonNullable<ReturnType<Models["getModel"]>>,
  toolCall?: ToolCall,
): AssistantMessage {
  const message: AssistantMessage = {
    role: "assistant",
    content: [
      ...(content.length > 0 ? [{ type: "text" as const, text: content }] : []),
      ...(toolCall ? [toolCall] : []),
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage,
    stopReason: toolCall ? "toolUse" : "stop",
    timestamp,
  };
  return Object.freeze(message);
}
/**
 * The assistant's text and the calls after it, as the messages that Pi would have made. The calls come one
 * by one, because Noesis runs them one by one. Their IDs are made here, so that every provider takes them.
 */
function priorAssistantMessages(
  content: string,
  toolCalls: readonly PastToolCall[],
  timestamp: number,
  model: NonNullable<ReturnType<Models["getModel"]>>,
  toolNames: ReadonlyMap<string, string>,
): readonly (AssistantMessage | ToolResultMessage)[] {
  const calls = toolCalls.flatMap(({ toolCallId, name, input, result, isError }) => {
    const toolName = toolNames.get(name);
    if (toolName === undefined) return [];
    const id = `call_${sha256(toolCallId).slice(0, 24)}`;
    return [
      {
        call: { type: "toolCall", id, name: toolName, arguments: { ...input } } satisfies ToolCall,
        answer: {
          role: "toolResult",
          toolCallId: id,
          toolName,
          content: [{ type: "text", text: result }],
          isError,
          timestamp,
        } satisfies ToolResultMessage,
      },
    ];
  });
  if (calls.length === 0) return content.length > 0 ? [priorAssistantMessage(content, timestamp, model)] : [];
  return calls.flatMap(({ call, answer }, index) => [
    priorAssistantMessage(index === 0 ? content : "", timestamp, model, call),
    answer,
  ]);
}
// BOUNDARY: Pi owns this callback payload and does not publish a concrete update contract; this
// adapter recognizes its optional activity envelope and preserves every other payload unchanged.
function piToolUpdatePayload(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("details" in value)) return value;
  const details = value.details;
  if (
    !details ||
    typeof details !== "object" ||
    !("kind" in details) ||
    details.kind !== "activity" ||
    !("event" in details)
  )
    return value;
  const executionId =
    "executionId" in details && typeof details.executionId === "string" ? details.executionId : undefined;
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  return Object.freeze(
    createConditionalObject({
      kind: "activity",
    } as const)
      .addOptional(executionId ? { executionId } : undefined)
      .add({
        activity: details.event,
      } as const)
      .finish(),
  );
}
export interface PiAgentRuntime extends NoesisAgentRuntime {
  readonly name: typeof RUNTIME_NAME;
}
export interface CreatePiAgentRuntimeOptions {
  readonly codeExecution?: PiCodeExecutionAdapter;
  readonly skills?: Pick<PiSkillLibrary, "claimPinnedSnapshot"> & Partial<Pick<PiSkillLibrary, "snapshot">>;
  readonly requirePinnedSkillSnapshot?: boolean;
  readonly now?: () => string;
  /** The Noesis release. A run that another one started does not go on. */
  readonly release?: string;
}
export function createPiAgentRuntime(
  cwd: string,
  models: Models,
  options: CreatePiAgentRuntimeOptions = {},
): PiAgentRuntime {
  interface ActivePiExecution {
    readonly controller: AbortController;
    readonly provider: string;
    readonly model: string;
    readonly pendingSteers: PendingPiSteer[];
    readonly takenSteers: TakenSteer[];
    readonly discardJournal: () => Promise<void>;
    readonly consumed: () => AgentSteerResult;
    acceptsSteering: boolean;
    hasQueuedSteering: boolean;
    atSafePoint: boolean;
    harness?: AgentHarness;
    lane?: AgentLane;
    closePiSession?: () => Promise<void>;
    preparedCode?: PreparedPiCodeExecution;
    requestHarnessAbort?: () => Promise<void>;
    abortError?: unknown;
    abortStatusEmitted?: boolean;
  }
  interface PendingPiSteer {
    readonly text: string;
    /** User steering supersedes proposed tool calls; runtime reminders do not. */
    readonly interruptsTools: boolean;
    readonly promise: Promise<AgentSteerResult>;
    readonly resolve: (result: AgentSteerResult) => void;
  }
  const notConsumed = (
    reason: Extract<
      AgentSteerResult,
      {
        readonly status: "not-consumed";
      }
    >["reason"],
  ): AgentSteerResult => Object.freeze({ status: "not-consumed", reason });
  const settlePendingSteers = (execution: ActivePiExecution, result: AgentSteerResult): void => {
    const pending = execution.pendingSteers.splice(0);
    for (const receipt of pending) receipt.resolve(result);
  };
  const validateImages = (provider: string, modelId: string, images: readonly AgentRuntimeImage[]): void => {
    imageBlocks(images);
    if (images.length === 0) return;
    const model = models.getModel(provider, modelId);
    if (!model) throw new Error(`Pi model not found: ${provider}/${modelId}`);
    if (!model.input.includes("image"))
      throw new Error(
        `Model ${provider}/${modelId} does not support image input. Select an image-capable model.`,
      );
  };
  const active = new Map<string, ActivePiExecution>();
  let holding = false;
  const contextInspections = new Map<string, AgentContextInspection>();
  const run = async (
    request: AgentRuntimeRequest,
    emit: (event: AgentRuntimeEvent) => void,
    onUsage?: (usage: AgentUsage) => void,
  ): Promise<AgentRuntimeResult> => {
    const plan = verifyFrozenRequest(request);
    const { resume } = request;
    // A run that goes on reads the conversation before it from its journal.
    const history = resume ? [] : historyForRequest(request, plan);
    if (active.has(request.trailId)) throw new Error(`Trail ${request.trailId} is already active`);
    const now = options.now ?? (() => new Date().toISOString());
    let nextTimelineSequence = resume?.nextTimelineSequence ?? 1;
    const claimTimelineSequence = (): number => {
      const sequence = nextTimelineSequence;
      nextTimelineSequence += 1;
      return sequence;
    };
    const consumed = (): AgentSteerResult =>
      Object.freeze({ status: "consumed", timelineSequence: claimTimelineSequence(), consumedAt: now() });
    const execution: ActivePiExecution = {
      controller: new AbortController(),
      provider: request.provider,
      model: request.model,
      pendingSteers: [],
      takenSteers: [],
      consumed,
      discardJournal: async () => await request.journal?.discard(),
      acceptsSteering: false,
      hasQueuedSteering: false,
      atSafePoint: false,
    };
    const assistantMessages: AgentAssistantMessageBoundary[] = [
      ...(resume?.delivered.assistantMessages ?? []),
    ];
    active.set(request.trailId, execution);
    const abortedBeforePrompt = (): AgentRuntimeResult => {
      if (!execution.abortStatusEmitted) {
        execution.abortStatusEmitted = true;
        emit({ type: "status", status: "aborted" });
      }
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      return Object.freeze({
        text: "",
        assistantMessages: Object.freeze([]),
        provider: request.provider,
        model: request.model,
        outcome: "aborted" as const,
        stopReason: "aborted" as const,
      });
    };
    try {
      if (execution.controller.signal.aborted) return abortedBeforePrompt();
      const model = models.getModel(request.provider, request.model);
      if (!model) throw new Error(`Pi model not found: ${request.provider}/${request.model}`);
      emit({
        type: "model",
        provider: model.provider,
        model: model.id,
        contextWindow: model.contextWindow,
      });
      validateImages(request.provider, request.model, request.images ?? []);
      for (const message of history) {
        if (message.role !== "user" && message.images?.length)
          throw new Error("Only user history may contain images");
        validateImages(request.provider, request.model, message.images ?? []);
      }
      const auth = await models.getAuth(model);
      if (execution.controller.signal.aborted) return abortedBeforePrompt();
      if (!auth) {
        if (request.provider === "openai-codex")
          throw new Error(
            "Codex OAuth is not configured. Run `noesis auth login openai-codex` before using this model.",
          );
        if (request.provider === "openrouter")
          throw new Error(
            "OpenRouter authentication is missing. Set OPENROUTER_API_KEY or run `noesis auth login openrouter`.",
          );
        if (request.provider === "anthropic")
          throw new Error(
            "Claude authentication is missing. Set ANTHROPIC_API_KEY or run `noesis auth login anthropic` for Claude Pro/Max OAuth.",
          );
        if (request.provider === "opencode")
          throw new Error(
            "OpenCode Zen authentication is missing. Set OPENCODE_API_KEY or run `noesis auth login opencode`.",
          );
        if (request.provider === "opencode-go")
          throw new Error(
            "OpenCode Go authentication is missing. Set OPENCODE_GO_API_KEY or run `noesis auth login opencode-go`.",
          );
        throw new Error(`Pi credentials are missing for provider ${request.provider}.`);
      }
      const pinnedSkillSnapshot = plan ? options.skills?.claimPinnedSnapshot(plan.planId) : undefined;
      if (plan && options.skills && options.requirePinnedSkillSnapshot && !pinnedSkillSnapshot)
        throw new Error(`Frozen turn plan ${plan.planId} has no skill snapshot pinned at admission`);
      const discoveredSkillSnapshot =
        pinnedSkillSnapshot ??
        (options.skills?.snapshot
          ? await options.skills.snapshot(execution.controller.signal)
          : Object.freeze({ skills: Object.freeze([]), diagnostics: Object.freeze([]) }));
      const skillSnapshot = Object.freeze({
        skills: mergeSkillResources(discoveredSkillSnapshot.skills, capabilitySkillResources(plan)),
        diagnostics: discoveredSkillSnapshot.diagnostics,
      });
      const preparedCode =
        plan && options.codeExecution
          ? await options.codeExecution.prepare(plan, execution.controller.signal, {
              skills: skillSnapshot.skills,
            })
          : undefined;
      // Learned skills and saved Programs are reached only through codemode.
      if (
        plan &&
        !preparedCode &&
        plan.selectedCapabilities.some(
          (selection) =>
            selection.delivery === "on_demand" ||
            selection.effects.some((effect) => effect.kind === "program"),
        )
      )
        throw new Error(
          `Frozen turn plan ${plan.planId} has a learned skill or Program without a codemode execution adapter`,
        );
      if (preparedCode) execution.preparedCode = preparedCode;
      if (execution.controller.signal.aborted) return abortedBeforePrompt();
      const brokerRecordedDirectActionIds = new Set<string>();
      const emitCodeEvent = (
        event: Parameters<Parameters<typeof createPiExecuteTool>[0]["emit"]>[0],
        parentActionId?: string,
        recordedByBroker = false,
      ): void => {
        if (
          recordedByBroker &&
          parentActionId === undefined &&
          event.type === "tool-start" &&
          event.callId.startsWith("direct:")
        )
          brokerRecordedDirectActionIds.add(event.callId);
        if (event.type === "tool-start")
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          emit(
            createConditionalObject({
              type: "tool-start",
              actionId: event.callId,
            } as const)
              .addOptional(parentActionId ? { parentActionId } : undefined)
              .add({
                name: event.name,
                input: toAgentActionPayload(event.input ?? {}),
                timelineSequence: claimTimelineSequence(),
              } as const)
              .addOptional(recordedByBroker ? { recordedByBroker: true } : undefined)
              .finish(),
          );
        else if (event.type === "progress" && event.callId && event.name)
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          emit(
            createConditionalObject({
              type: "tool-update",
              actionId: event.callId,
            } as const)
              .addOptional(parentActionId ? { parentActionId } : undefined)
              .add({
                name: event.name,
                update: toAgentActionPayload(event.value),
              } as const)
              .addOptional(recordedByBroker ? { recordedByBroker: true } : undefined)
              .finish(),
          );
        else if (event.type === "tool-end")
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          emit(
            createConditionalObject({
              type: "tool-end",
              actionId: event.callId,
            } as const)
              .addOptional(parentActionId ? { parentActionId } : undefined)
              .add({
                name: event.name,
                isError: !event.ok,
                result: toAgentActionPayload(
                  event.result ?? (event.error ? { error: event.error } : { ok: event.ok }),
                ),
              } as const)
              .addOptional(recordedByBroker ? { recordedByBroker: true } : undefined)
              .finish(),
          );
      };
      const directAliases = preparedCode
        ? createBrokerToolAliases(preparedCode.catalog)
        : new Map<string, string>();
      const { session, close, begin, resumed } = createJournaledPiSession(request);
      execution.closePiSession = close;
      if (execution.controller.signal.aborted) return abortedBeforePrompt();
      const executeTool =
        plan && preparedCode
          ? createPiExecuteTool({
              prepared: preparedCode,
              turnId: plan.turnId,
              signal: execution.controller.signal,
              emit: emitCodeEvent,
            })
          : undefined;
      const directTools =
        plan && preparedCode
          ? createPiBrokerTools({
              prepared: preparedCode,
              turnId: plan.turnId,
              signal: execution.controller.signal,
              canonicalNames: FOREGROUND_DIRECT_TOOL_NAMES,
              emit: emitCodeEvent,
            })
          : Object.freeze([]);
      const directToolNames = new Set(directTools.map((tool) => tool.name));
      const canonicalDirectToolNames = new Map(
        FOREGROUND_DIRECT_TOOL_NAMES.flatMap((canonicalName) => {
          const alias = directAliases.get(canonicalName);
          return alias ? [[alias, canonicalName] as const] : [];
        }),
      );
      const pendingDirectToolInputs = new Map<string, ReturnType<typeof toAgentActionPayload>>();
      const piSkills = skillSnapshot.skills.map((skill): Skill => ({
        name: skill.name,
        description: skill.description,
        content: skill.content,
        filePath: skill.filePath,
        disableModelInvocation: skill.disableModelInvocation,
      }));
      const explicitSkill = resolvePiSkillInvocation(request.prompt, skillSnapshot.skills);
      if (explicitSkill && !resume) {
        const actionId = `skill-load:${plan?.turnId ?? request.trailId}:${explicitSkill.name}`;
        emit({
          type: "tool-start",
          actionId,
          name: "skills.load",
          input: Object.freeze({ name: explicitSkill.name }),
          timelineSequence: claimTimelineSequence(),
        });
        emit({
          type: "tool-end",
          actionId,
          name: "skills.load",
          isError: false,
          result: explicitSkill.actionEvidence,
        });
      }
      const agentTools = executeTool ? [executeTool, ...directTools] : [];
      const initialActiveToolNames = executeTool
        ? [
            "execute",
            ...FOREGROUND_DIRECT_TOOL_NAMES.map((name) => {
              const alias = directAliases.get(name);
              if (!alias) throw new Error(`Frozen tool catalog has no direct alias for ${name}`);
              return alias;
            }),
          ]
        : [];
      const skillsSystemPrompt = formatSkillsForNoesisPrompt(piSkills, executeTool !== undefined);
      const completeSystemPrompt = [request.systemPrompt, skillsSystemPrompt].filter(Boolean).join("\n\n");
      const contract = {
        ...releasePart(options.release),
        runtime: RUNTIME_NAME,
        model: `${model.provider}/${model.id}`,
        "thinking level": request.thinkingLevel,
        "system prompt": sha256(completeSystemPrompt),
        "tool catalog": preparedCode?.catalog.catalogDigest ?? "",
        tools: sha256(
          canonicalJson(
            agentTools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            })),
          ),
        ),
        skills: sha256(canonicalJson(skillSnapshot.skills.map((skill) => [skill.name, skill.contentDigest]))),
      };
      checkRunContract(resumed, contract);
      let requestBudgetFailure: Error | undefined;
      const requestModels = createPiRequestGuardedModels(models, () => requestBudgetFailure);
      const { harness } = await AgentHarness.create(
        {
          session,
          models: requestModels,
          model,
          tools: agentTools,
          activeToolNames: initialActiveToolNames,
          thinkingLevel: request.thinkingLevel,
          compaction: NOESIS_PI_COMPACTION_SETTINGS,
          steeringMode: "all",
          toolExecution: "sequential",
          resources: {
            skills: piSkills,
          },
          systemPrompt: completeSystemPrompt,
        },
        TODO_CONTEXT,
      );
      execution.harness = harness;
      installPromptCacheKey(harness, cwd, `foreground:${request.trailId}`);
      const lane = await harness.lane(NOESIS_PI_LANE_NAME, TODO_CONTEXT);
      execution.lane = lane;
      const unsubscribeNotice = resume ? addAbsenceNotice(harness, resume.writtenAt, now()) : () => undefined;
      const unsubscribeHold = holdAtSafePoint(harness, execution, execution.controller.signal, () => holding);
      const requestBudget =
        plan?.requestTokenBudget === undefined
          ? undefined
          : Object.freeze({ planId: plan.planId, tokens: plan.requestTokenBudget });
      const requestBudgetProjector = createPiRequestBudgetProjector();
      const unsubscribeBudgetGuard =
        requestBudget === undefined
          ? () => undefined
          : harness.hooks.on("transform_context", async ({ messages }, context) => {
              try {
                const activeToolNames = new Set(await lane.getActiveTools(context));
                const activeTools = (await harness.getTools(context)).filter((tool) =>
                  activeToolNames.has(tool.name),
                );
                const activeToolMaterial = JSON.stringify(
                  activeTools.map((tool) => ({
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  })),
                );
                const projection = requestBudgetProjector.project({
                  messages,
                  systemPrompt: completeSystemPrompt,
                  activeToolMaterial,
                  activeToolCount: activeTools.length,
                  tokenBudget: requestBudget.tokens,
                  planId: requestBudget.planId,
                });
                requestBudgetFailure = undefined;
                contextInspections.set(request.trailId, {
                  source: "request",
                  capturedAt: now(),
                  provider: model.provider,
                  model: model.id,
                  contextWindow: model.contextWindow,
                  inputBudget: requestBudget.tokens,
                  outputReserve: model.maxTokens,
                  components: requestContextComponents({
                    systemPrompt: request.systemPrompt,
                    skillsPrompt: skillsSystemPrompt,
                    tools: activeToolMaterial,
                    messages: projection.messages,
                  }),
                  note: "Last model request, after tool-result projection. Component tokens are estimates, not provider billing. Provider framing and image token costs may differ. The response generated afterward is not included.",
                });
                if (contextInspections.size > 32) {
                  const oldest = contextInspections.keys().next().value;
                  if (oldest) contextInspections.delete(oldest);
                }
                return { messages: projection.messages };
              } catch (cause) {
                requestBudgetFailure = cause instanceof Error ? cause : new Error(String(cause));
                return undefined;
              }
            });
      // A provider refuses calls in the history when the request offers no tools.
      const pastToolNames = new Map(
        executeTool
          ? [
              ["execute", "execute"] as const,
              ...[...canonicalDirectToolNames].map(([alias, name]) => [name, alias] as const),
            ]
          : [],
      );
      const historyBaseTimestamp = Date.now() - history.length;
      for (const [index, message] of history.entries()) {
        const timestamp = historyTimestamp(message.createdAt, historyBaseTimestamp + index);
        const fromUser = message.role === "user";
        // Gemini refuses a conversation that starts with a call, as it does after a compaction.
        const startsWithCalls = index === 0 && !fromUser && (message.toolCalls?.length ?? 0) > 0;
        const earlier = [
          ...(startsWithCalls ? [priorUserMessage(EARLIER_WORK_NOTICE, timestamp)] : []),
          ...(fromUser
            ? [
                priorUserMessage(
                  [message.content, message.attachmentText].filter(Boolean).join("\n\n"),
                  timestamp,
                  message.images,
                ),
              ]
            : []),
          ...priorAssistantMessages(
            fromUser ? "" : message.content,
            message.toolCalls ?? [],
            timestamp,
            model,
            pastToolNames,
          ),
        ];
        for (const entry of earlier) await lane.appendMessage(entry, TODO_CONTEXT);
      }
      let abortPromise: Promise<void> | undefined;
      const requestHarnessAbort = (): Promise<void> => {
        abortPromise ??= lane.abort(TODO_CONTEXT).then(
          (result) => {
            if (!result.ok && result.error._tag !== "NoActiveOperation") execution.abortError = result.error;
          },
          (cause: unknown) => {
            execution.abortError = cause instanceof Error ? cause : new Error(String(cause));
          },
        );
        return abortPromise;
      };
      execution.requestHarnessAbort = requestHarnessAbort;
      const abortHarness = () => requestHarnessAbort();
      execution.controller.signal.addEventListener("abort", abortHarness, { once: true });
      if (execution.controller.signal.aborted) await requestHarnessAbort();
      const assistantDeltas = createAssistantDeltaAggregator();
      for (const { text } of assistantMessages) {
        assistantDeltas.beginMessage();
        assistantDeltas.push(text);
      }
      let initialUserMessageObserved = resume !== undefined;
      let terminalAssistant: AssistantMessage | undefined;
      const deliverReasoning = (message: AssistantMessage): void => {
        const reasoning = assistantReasoning(message);
        if (reasoning.length > 0)
          emit({
            type: "reasoning-message",
            text: reasoning,
            timelineSequence: claimTimelineSequence(),
            createdAt: now(),
          });
      };
      const deliverText = (message: AssistantMessage): void => {
        const text = assistantText(message);
        if (text.length === 0) return;
        const boundary = Object.freeze({ text, timelineSequence: claimTimelineSequence(), createdAt: now() });
        assistantMessages.push(boundary);
        emit({ type: "assistant-message", ...boundary });
      };
      const unsubscribers = [
        harness.events.on("queue_update", (event) => {
          execution.hasQueuedSteering = event.queues.some(
            (item) =>
              item.kind === "steer" &&
              !(
                item.type === "message" &&
                item.message.role === "user" &&
                "content" in item.message &&
                execution.pendingSteers.some(
                  (receipt) =>
                    !receipt.interruptsTools &&
                    "content" in item.message &&
                    receipt.text === userMessageText(item.message),
                )
              ),
          );
        }),
        harness.events.on("message_start", (event) => {
          if (event.message.role !== "assistant") return;
          assistantDeltas.beginMessage();
        }),
        // Pi says this after its commit, so what is delivered here is always in the journal too.
        harness.events.on("entry_added", ({ entry }) => {
          if (entry.type !== "message") return;
          const { message } = entry;
          if (message.role === "user") {
            if (!initialUserMessageObserved) {
              initialUserMessageObserved = true;
              return;
            }
            const text = userMessageText(message);
            const pendingIndex = execution.pendingSteers.findIndex((receipt) => receipt.text === text);
            if (pendingIndex >= 0) {
              const [receipt] = execution.pendingSteers.splice(pendingIndex, 1);
              receipt?.resolve(consumed());
              return;
            }
            const takenIndex = execution.takenSteers.findIndex(
              (steer) => !steer.consumed && steer.text === text,
            );
            if (takenIndex >= 0) execution.takenSteers.splice(takenIndex, 1, { text, consumed: true });
            return;
          }
          if (message.role !== "assistant") return;
          terminalAssistant = message;
          onUsage?.(usageOf(message));
          if (execution.controller.signal.aborted) return;
          const inspection = contextInspections.get(request.trailId);
          const cache = inspectCacheUsage(message.usage);
          if (inspection && cache && message.stopReason !== "error" && message.stopReason !== "aborted") {
            contextInspections.set(request.trailId, { ...inspection, cache });
          }
          deliverReasoning(message);
          deliverText(message);
        }),
        harness.events.on("message_update", (event) => {
          if (event.event.type === "text_delta") {
            const delta = assistantDeltas.push(event.event.delta);
            if (delta) emit({ type: "delta", text: delta });
          } else if (event.event.type === "thinking_delta" && event.event.delta.length > 0)
            emit({ type: "reasoning-delta", text: event.event.delta });
        }),
        harness.events.on("tool_start", (event) => {
          if (directToolNames.has(event.toolName)) {
            pendingDirectToolInputs.set(event.toolCallId, toAgentActionPayload(event.args));
            return;
          }
          emit({
            type: "tool-start",
            actionId: event.toolCallId,
            name: event.toolName,
            input: toAgentActionPayload(event.args),
            timelineSequence: claimTimelineSequence(),
          });
        }),
        harness.events.on("tool_update", (event) => {
          if (directToolNames.has(event.toolName)) return;
          emit({
            type: "tool-update",
            actionId: event.toolCallId,
            name: event.toolName,
            update: toAgentActionPayload(piToolUpdatePayload(event.partialResult)),
          });
        }),
        harness.events.on("tool_end", (event) => {
          if (directToolNames.has(event.toolName)) {
            const actionId = `direct:${event.toolCallId}`;
            const directInput = pendingDirectToolInputs.get(event.toolCallId) ?? {};
            pendingDirectToolInputs.delete(event.toolCallId);
            if (brokerRecordedDirectActionIds.delete(actionId)) return;
            const canonicalName = canonicalDirectToolNames.get(event.toolName) ?? event.toolName;
            emit({
              type: "tool-start",
              actionId,
              name: canonicalName,
              input: directInput,
              timelineSequence: claimTimelineSequence(),
            });
            emit({
              type: "tool-end",
              actionId,
              name: canonicalName,
              isError: event.isError,
              result: toAgentActionPayload(event.result),
            });
            return;
          }
          emit({
            type: "tool-end",
            actionId: event.toolCallId,
            name: event.toolName,
            isError: event.isError,
            result: toAgentActionPayload(event.result),
          });
        }),
      ];
      const unsubscribe = (): void => {
        for (const dispose of unsubscribers.toReversed()) dispose();
      };
      const unsubscribeSteeringToolGuard = harness.hooks.on("before_tool", () =>
        execution.hasQueuedSteering
          ? {
              block: { reason: "Skipped because a newer user steering message is pending." },
            }
          : undefined,
      );
      const unsubscribeProviderAbort = harness.hooks.on("after_response", async (event, context) => {
        if (event.message.stopReason === "aborted") await lane.requestAbort(event.runId, context);
        return undefined;
      });
      if (resume && resumed) {
        const { answers, hasQueuedSteering, takenSteers } = await readRunSoFar(
          lane,
          resumed.firstSeq,
          resume.delivered,
        );
        terminalAssistant = answers.at(-1);
        // The process may have ended between Pi's commit and the delivery of what it committed.
        const reasoned = answers.filter((message) => assistantReasoning(message).length > 0);
        const spoken = answers.filter((message) => assistantText(message).length > 0);
        for (const message of reasoned.slice(resume.delivered.reasoningMessages)) deliverReasoning(message);
        for (const message of spoken.slice(resume.delivered.assistantMessages.length)) deliverText(message);
        emit({ type: "resumed", timelineSequence: claimTimelineSequence(), createdAt: now() });
        execution.hasQueuedSteering = hasQueuedSteering;
        execution.takenSteers.push(...takenSteers);
      } else await begin(contract);
      execution.acceptsSteering = true;
      emit({ type: "status", status: "started" });
      try {
        if (execution.controller.signal.aborted) return abortedBeforePrompt();
        const runResult = resume
          ? await lane.resume(TODO_CONTEXT)
          : await lane.prompt(
              [explicitSkill?.prompt ?? request.prompt, request.attachmentText].filter(Boolean).join("\n\n"),
              imageBlocks(request.images),
              TODO_CONTEXT,
            );
        // The model may have finished before the process ended. Then its last answer is the result.
        if (!runResult.ok && !(runResult.error._tag === "NothingToResume" && terminalAssistant))
          throw runResult.error;
        if (execution.controller.signal.aborted) return abortedBeforePrompt();
        if (runResult.ok && runResult.value.status === "suspended") {
          await requestHarnessAbort();
          if (execution.abortError) throw execution.abortError;
          throw new Error("Pi suspended the foreground run for a deferred response");
        }
        const message = terminalAssistant;
        if (!message) {
          const detail = runResult.ok
            ? ("error" in runResult.value && runResult.value.error?.message) ||
              `operation ${runResult.value.status}`
            : runResult.error.message;
          throw new Error(`Pi run ended without a terminal assistant response: ${detail}`);
        }
        if (message.stopReason === "pending" || message.stopReason === "deferred")
          throw new Error(`Pi run ended with a ${message.stopReason} assistant response`);
        if (assistantMessages.length === 0) deliverText(message);
        const text = assistantMessages
          .map((boundary) => boundary.text)
          .filter((part) => part.length > 0)
          .join("\n\n");
        const usedTokens =
          message.usage.totalTokens ||
          message.usage.input + message.usage.output + message.usage.cacheRead + message.usage.cacheWrite;
        const contextUsage =
          usedTokens > 0 && model.contextWindow > 0
            ? ({
                usedTokens,
                contextWindow: model.contextWindow,
                accuracy: "reported",
              } satisfies AgentContextUsage)
            : undefined;
        if (contextUsage) emit({ type: "usage", ...contextUsage });
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        const base = createConditionalObject({
          text,
          assistantMessages: Object.freeze([...assistantMessages]),
          provider: message.provider,
          model: message.model,
        } as const)
          .addOptional(contextUsage ? { contextUsage } : undefined)
          .finish();
        if (message.stopReason === "error") {
          const error = message.errorMessage?.trim() || "The provider returned an error without details.";
          emit({ type: "status", status: "failed", error });
          return { ...base, outcome: "failed", stopReason: "error", error };
        }
        if (message.stopReason === "aborted") {
          emit({ type: "status", status: "aborted" });
          return { ...base, outcome: "aborted", stopReason: "aborted" };
        }
        emit({ type: "status", status: "completed" });
        return { ...base, outcome: "completed", stopReason: message.stopReason };
      } finally {
        execution.acceptsSteering = false;
        execution.controller.signal.removeEventListener("abort", abortHarness);
        unsubscribe();
        unsubscribeSteeringToolGuard();
        unsubscribeProviderAbort();
        unsubscribeBudgetGuard();
        unsubscribeNotice();
        unsubscribeHold();
        await abortPromise;
        settlePendingSteers(
          execution,
          notConsumed(execution.controller.signal.aborted ? "aborted" : "turn-ended"),
        );
      }
    } catch (error) {
      if (execution.controller.signal.aborted && !execution.harness) return abortedBeforePrompt();
      throw error;
    } finally {
      try {
        try {
          // A failed abort may leave an operation suspended. Close seals the lane and drains its drive.
          if (execution.lane && !execution.abortError) await execution.lane.waitForIdle(TODO_CONTEXT);
        } finally {
          try {
            await execution.harness?.close(TODO_CONTEXT);
          } finally {
            try {
              await execution.preparedCode?.close().catch(() => undefined);
            } finally {
              await execution.closePiSession?.();
            }
          }
        }
      } finally {
        execution.acceptsSteering = false;
        settlePendingSteers(
          execution,
          notConsumed(execution.controller.signal.aborted ? "aborted" : "turn-ended"),
        );
        if (active.get(request.trailId) === execution) active.delete(request.trailId);
      }
    }
  };
  const queueSteer = async (
    trailId: string,
    text: string,
    images: readonly AgentRuntimeImage[],
    interruptsTools: boolean,
  ): Promise<AgentSteerResult> => {
    const execution = active.get(trailId);
    const lane = execution?.lane;
    if (!execution || !lane) return notConsumed("not-running");
    if (!execution.acceptsSteering)
      return notConsumed(execution.controller.signal.aborted ? "aborted" : "turn-ended");
    validateImages(execution.provider, execution.model, images);
    const blocks = imageBlocks(images);
    const takenIndex = execution.takenSteers.findIndex((steer) => steer.text === text);
    const [taken] = takenIndex < 0 ? [] : execution.takenSteers.splice(takenIndex, 1);
    if (taken?.consumed) return execution.consumed();
    const deferred = Promise.withResolvers<AgentSteerResult>();
    const receipt: PendingPiSteer = Object.freeze({
      text,
      interruptsTools,
      promise: deferred.promise,
      resolve: deferred.resolve,
    });
    execution.pendingSteers.push(receipt);
    // It is still in the lane's own queue.
    if (taken) return receipt.promise;
    try {
      const queued = await lane.steer(text, blocks, TODO_CONTEXT);
      if (!queued.ok) throw queued.error;
    } catch {
      // Pi can fail after queue insertion while notifying queue observers. Keep the receipt pending:
      // only a user message_end or terminal turn settlement can prove the outcome.
    }
    return receipt.promise;
  };
  const steer = async (
    trailId: string,
    text: string,
    images?: readonly AgentRuntimeImage[],
  ): Promise<AgentSteerResult> => await queueSteer(trailId, text, images ?? [], true);
  const remind = async (trailId: string, text: string): Promise<AgentSteerResult> =>
    await queueSteer(trailId, text, [], false);
  const abort = async (trailId: string): Promise<void> => {
    const execution = active.get(trailId);
    if (!execution) return;
    execution.acceptsSteering = false;
    // First, so that a process that ends now does not go on with what the user stopped.
    try {
      await execution.discardJournal();
    } finally {
      execution.controller.abort();
    }
    await execution.requestHarnessAbort?.();
    if (execution.abortError) throw execution.abortError;
  };
  return Object.freeze({
    name: RUNTIME_NAME,
    run,
    steer,
    remind,
    validateImages,
    abort,
    holdAtSafePoints: () => {
      holding = true;
    },
    isAtSafePoint: (trailId: string) => active.get(trailId)?.atSafePoint ?? false,
    inspectContext: (trailId: string) => contextInspections.get(trailId),
  });
}
