import type {
  ArtifactFileRef,
  ComposerAttachment,
  CapabilityRevisionRef,
  EvidenceRef,
  EvidenceRevisionRef,
  ExperimentVariantRef,
  FileRevisionRef,
  JsonValue,
  PermissionManifest,
  ProjectRef,
} from "@noesis/domain";
import {
  ArtifactFileRefSchema,
  ComposerAttachmentsSchema,
  createConditionalObject,
  CapabilityRevisionRefSchema,
  canonicalJson,
  EvidenceRefSchema,
  FileRevisionRefSchema,
  isCapabilityRevisionEffects,
  JsonValueSchema,
  learnedCapabilitySkillName,
  type JsonObject,
  ProjectRefSchema,
  sha256,
} from "@noesis/domain";
import { z } from "zod";
export type AgentRole =
  | "foreground"
  | "session_compactor"
  | "session_titler"
  | "action_reviewer"
  | "reflector"
  | "session_reviewer";
export interface AgentMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly name?: string;
}
export interface AgentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly estimatedCost: number;
}
export interface AgentTrace {
  readonly traceId: string;
  readonly role: AgentRole;
  readonly variant: ExperimentVariantRef;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly usage: AgentUsage;
  readonly evidenceRefs: readonly EvidenceRevisionRef[];
  readonly artifactRefs: readonly ArtifactFileRef[];
}
export interface AgentRunRequest {
  readonly runId: string;
  readonly role: AgentRole;
  readonly variant: ExperimentVariantRef;
  readonly messages: readonly AgentMessage[];
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly availableTools: readonly AgentToolDescriptor[];
  readonly signal?: AbortSignal;
}
export interface AgentRunResult {
  readonly text: string;
  readonly structuredOutput?: JsonValue;
  readonly trace: AgentTrace;
}
export interface AgentRoleRunner {
  readonly run: (request: AgentRunRequest) => Promise<AgentRunResult>;
}
export type AgentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type SubAgentStatus = "starting" | "running" | "idle" | "suspended" | "closed";
export type SubAgentTaskStatus = "pending" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type AgentMessageStatus = "accepted" | "claimed" | "delivered" | "failed";
/** A host-authored completion notice or an ordinary actor-authored message. */
export type AgentMessageKind = "message" | "completion";

export type AgentAddress =
  | {
      readonly kind: "foreground";
      /** Foreground session identity. */
      readonly id: string;
    }
  | {
      readonly kind: "subagent";
      readonly id: string;
    };

export interface SubAgentContextViewReference {
  readonly __noesisContext: {
    readonly documentId: string;
    readonly start: number;
    readonly end: number;
  };
}

export type SubAgentPromptPart = string | SubAgentContextViewReference;

export interface SubAgentSpawnIntent {
  readonly name?: string;
  readonly systemPrompt?: string;
  readonly prompt: SubAgentPromptPart | readonly SubAgentPromptPart[];
  /** Canonical Broker operations available through the child's execute tool. */
  readonly tools?: readonly string[];
  readonly thinkingLevel?: AgentThinkingLevel;
}

export interface SubAgentHandle {
  readonly agentId: string;
  readonly taskId: string;
  readonly name?: string;
  readonly status: "accepted";
}

export interface AgentMessageReceipt {
  readonly messageId: string;
  readonly status: "accepted";
  readonly taskId?: string;
}

export interface FrozenSubAgentToolReference {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly revisionId: string;
  readonly inputSchema: JsonValue;
  readonly outputSchema: JsonValue;
}

/** Immutable actor-level contract. Later tasks inherit this exact route, tools, and authority ceiling. */
export interface FrozenSubAgentPlan {
  readonly schemaVersion: 1;
  readonly agentId: string;
  readonly childSessionId: string;
  readonly origin: {
    readonly projectId: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly executionId: string;
    readonly parentAgentId?: string;
    /** The workflow run whose session view pins govern this actor's reads. */
    readonly workflowRunId?: string;
  };
  readonly route: {
    readonly provider: string;
    readonly model: string;
  };
  readonly thinkingLevel: AgentThinkingLevel;
  readonly renderedSystemPrompt: string;
  /** The exact tools this actor may use. An empty list makes each task a plain model call. */
  readonly frozenTools: readonly FrozenSubAgentToolReference[];
  /** JSON Schema that every task's final answer must satisfy. Absent means a text answer. */
  readonly output?: JsonObject;
  /** Most model requests one task may make. The last offers no callable tools. Absent means no limit. */
  readonly maxRounds?: number;
  /** Exact immutable material needed to reconstruct the actor's Broker catalog in this process. */
  readonly executionTemplate: FrozenTurnPlan;
  readonly authority: {
    readonly permissionSnapshot: PermissionManifest;
  };
  readonly context?: FrozenContextDocument;
  readonly requestTokenBudget: number;
  readonly createdAt: string;
  readonly canonicalDigest: string;
}

export const FrozenSubAgentPlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  agentId: z.string().min(1),
  childSessionId: z.string().min(1),
  origin: z.strictObject({
    projectId: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    executionId: z.string().min(1),
    parentAgentId: z.string().min(1).optional(),
    workflowRunId: z.string().min(1).optional(),
  }),
  route: z.strictObject({
    provider: z.string().min(1),
    model: z.string().min(1),
  }),
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  renderedSystemPrompt: z.string().min(1),
  frozenTools: z.array(
    z.strictObject({
      name: z.string().min(1),
      label: z.string().min(1),
      description: z.string(),
      revisionId: z.string().min(1),
      inputSchema: JsonValueSchema,
      outputSchema: JsonValueSchema,
    }),
  ),
  output: z.record(z.string(), JsonValueSchema).optional(),
  maxRounds: z.number().int().positive().optional(),
  executionTemplate: z.lazy(() => FrozenTurnPlanSchema),
  authority: z.strictObject({
    permissionSnapshot: z.strictObject({
      effects: z.array(z.string()),
      resourcePatterns: z.array(z.string()),
      credentialRefs: z.array(z.string()),
    }),
  }),
  context: z
    .strictObject({
      documentId: z.string().min(1),
      artifact: ArtifactFileRefSchema.extend({ mediaType: z.literal("application/x-ndjson") }),
      format: z.literal("noesis-session-context-v1"),
      characterLength: z.number().int().nonnegative(),
      byteLength: z.number().int().nonnegative(),
      contentDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    })
    .optional(),
  requestTokenBudget: z.number().int().positive().max(1000000),
  createdAt: z.string().min(1),
  canonicalDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});

export function frozenSubAgentPlanDigest(plan: Omit<FrozenSubAgentPlan, "canonicalDigest">): string {
  return sha256(canonicalJson(plan));
}

export function validateFrozenSubAgentPlan(value: unknown): FrozenSubAgentPlan {
  const plan = FrozenSubAgentPlanSchema.parse(value);
  const executionTemplate = validateFrozenTurnPlan(plan.executionTemplate);
  const normalizedOrigin = createConditionalObject({
    projectId: plan.origin.projectId,
    sessionId: plan.origin.sessionId,
    turnId: plan.origin.turnId,
    executionId: plan.origin.executionId,
  } as const)
    .addOptional(plan.origin.parentAgentId ? { parentAgentId: plan.origin.parentAgentId } : undefined)
    .addOptional(plan.origin.workflowRunId ? { workflowRunId: plan.origin.workflowRunId } : undefined)
    .finish();
  const normalized = createConditionalObject({
    schemaVersion: plan.schemaVersion,
    agentId: plan.agentId,
    childSessionId: plan.childSessionId,
    origin: normalizedOrigin,
    route: plan.route,
    thinkingLevel: plan.thinkingLevel,
    renderedSystemPrompt: plan.renderedSystemPrompt,
    frozenTools: plan.frozenTools,
    executionTemplate,
    authority: plan.authority,
    requestTokenBudget: plan.requestTokenBudget,
    createdAt: plan.createdAt,
    canonicalDigest: plan.canonicalDigest,
  } as const)
    .addOptional(plan.context ? { context: plan.context } : undefined)
    .addOptional(plan.output ? { output: Object.freeze({ ...plan.output }) } : undefined)
    .addOptional(plan.maxRounds !== undefined ? { maxRounds: plan.maxRounds } : undefined)
    .finish();
  const { canonicalDigest, ...unsigned } = normalized;
  if (frozenSubAgentPlanDigest(unsigned) !== canonicalDigest)
    throw new Error(`Frozen subagent plan ${plan.agentId} failed canonical digest verification`);
  if (plan.context && plan.context.documentId !== `context_document_${plan.context.contentDigest}`)
    throw new Error(`Frozen subagent plan ${plan.agentId} has a mismatched context document identity`);
  return Object.freeze(
    createConditionalObject({
      ...normalized,
      origin: Object.freeze({ ...normalizedOrigin }),
      route: Object.freeze({ ...plan.route }),
      frozenTools: Object.freeze(plan.frozenTools.map((tool) => Object.freeze({ ...tool }))),
      executionTemplate,
      authority: Object.freeze({
        permissionSnapshot: Object.freeze({
          effects: Object.freeze([...plan.authority.permissionSnapshot.effects]),
          resourcePatterns: Object.freeze([...plan.authority.permissionSnapshot.resourcePatterns]),
          credentialRefs: Object.freeze([...plan.authority.permissionSnapshot.credentialRefs]),
        }),
      }),
    } as const)
      .addOptional(
        plan.context
          ? {
              context: Object.freeze({
                ...plan.context,
                artifact: Object.freeze({ ...plan.context.artifact }),
              }),
            }
          : undefined,
      )
      .finish(),
  );
}

export interface SubAgentSummary {
  readonly agentId: string;
  readonly childSessionId: string;
  readonly projectId: string;
  readonly originSessionId: string;
  readonly parentAgentId?: string;
  readonly name?: string;
  readonly status: SubAgentStatus;
  readonly route: { readonly provider: string; readonly model: string };
  readonly thinkingLevel: AgentThinkingLevel;
  readonly activeTaskId?: string;
  readonly latestTaskId?: string;
  readonly latestTaskStatus?: SubAgentTaskStatus;
  readonly latestActivity?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SubAgentTaskResult {
  readonly taskId: string;
  readonly agentId: string;
  readonly status: SubAgentTaskStatus;
  readonly result?: string;
  readonly error?: string;
  readonly usage?: AgentUsage;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export interface SubAgentInspection extends SubAgentSummary {
  readonly systemPrompt: string;
  readonly tools: readonly string[];
  readonly tasks: readonly SubAgentTaskResult[];
  readonly recentMessages: readonly {
    readonly messageId: string;
    readonly sender: AgentAddress;
    readonly recipient: AgentAddress;
    readonly kind: AgentMessageKind;
    readonly content: string;
    readonly status: AgentMessageStatus;
    readonly createdAt: string;
  }[];
  readonly transcriptArtifact?: {
    readonly path: string;
    readonly characterLength: number;
    readonly contentDigest: string;
  };
}

export type SubAgentRuntimeEvent =
  | { readonly type: "changed"; readonly agentId: string; readonly taskId?: string }
  | {
      readonly type: "live";
      readonly agentId: string;
      readonly taskId: string;
      readonly event: AgentRuntimeEvent;
    }
  | {
      readonly type: "message";
      readonly agentId: string;
      readonly messageId: string;
      readonly recipient: AgentAddress;
      readonly kind: AgentMessageKind;
      readonly status: "accepted" | "delivered";
    };
export const ProgramWorkflowPhaseSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
  description: z.string().min(1).max(2048),
  source: z
    .string()
    .min(1)
    .max(128 * 1024),
  inputSchema: z.record(z.string(), JsonValueSchema),
  outputSchema: z.record(z.string(), JsonValueSchema),
  requiredTools: z.array(z.string().min(1)),
});
/** The exact project revision a global Program was promoted from. */
export const ProgramPromotionSchema = z.strictObject({
  projectId: z.string().min(1),
  revision: z.number().int().positive(),
  definitionRevisionId: z.string().min(1),
  definitionDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});
export const ScriptProgramManifestSchema = z.strictObject({
  kind: z.literal("noesis_program"),
  mode: z.literal("script"),
  name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
  description: z.string().min(1).max(2048),
  revision: z.number().int().positive(),
  sourceRevision: FileRevisionRefSchema,
  inputSchema: z.record(z.string(), JsonValueSchema),
  outputSchema: z.record(z.string(), JsonValueSchema),
  requiredTools: z.array(z.string().min(1)),
  createdFrom: z.strictObject({
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    planId: z.string().min(1),
  }),
  promotedFrom: ProgramPromotionSchema.exactOptional(),
});
export type ScriptProgramManifest = Readonly<z.infer<typeof ScriptProgramManifestSchema>>;
export const WorkflowProgramManifestSchema = z.strictObject({
  kind: z.literal("noesis_program"),
  mode: z.literal("workflow"),
  name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
  description: z.string().min(1).max(2048),
  revision: z.number().int().positive(),
  inputSchema: z.record(z.string(), JsonValueSchema),
  outputSchema: z.record(z.string(), JsonValueSchema),
  phases: z.array(ProgramWorkflowPhaseSchema).min(1),
  createdFrom: z.strictObject({
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    planId: z.string().min(1),
  }),
  promotedFrom: ProgramPromotionSchema.exactOptional(),
});
export type WorkflowProgramManifest = Readonly<z.infer<typeof WorkflowProgramManifestSchema>>;
/**
 * A Program as a file in a skill or Capability folder: `programs/<name>/program.json`, plus
 * `index.mjs` for a script. It holds only what the Program does, so a folder can be copied anywhere.
 */
export const FolderProgramManifestSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("script"),
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
    description: z.string().min(1).max(2048),
    inputSchema: z.record(z.string(), JsonValueSchema),
    outputSchema: z.record(z.string(), JsonValueSchema),
    requiredTools: z.array(z.string().min(1)),
  }),
  z.strictObject({
    mode: z.literal("workflow"),
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
    description: z.string().min(1).max(2048),
    inputSchema: z.record(z.string(), JsonValueSchema),
    outputSchema: z.record(z.string(), JsonValueSchema),
    phases: z.array(ProgramWorkflowPhaseSchema).min(1),
  }),
]);
export type FolderProgramManifest = Readonly<z.infer<typeof FolderProgramManifestSchema>>;
export const ProgramManifestSchema = z.discriminatedUnion("mode", [
  ScriptProgramManifestSchema,
  WorkflowProgramManifestSchema,
]);
export interface AgentContextUsage {
  readonly usedTokens: number;
  readonly contextWindow: number;
  readonly accuracy: "reported" | "estimated";
}
/** Disposable inspection projection, never an authority for request construction. */
export interface AgentContextComponent {
  readonly label: string;
  readonly tokens: number;
  readonly content: string;
}
export interface AgentContextInspection {
  readonly source: "request" | "preview";
  readonly capturedAt: string;
  readonly provider: string;
  readonly model: string;
  readonly contextWindow: number;
  readonly inputBudget: number;
  readonly outputReserve: number;
  readonly components: readonly AgentContextComponent[];
  readonly cache?: {
    readonly inputTokens: number;
    readonly readTokens: number;
    readonly writeTokens: number;
  };
  readonly note: string;
}
export type AgentCompletedStopReason = "stop" | "length" | "toolUse";
export interface FrozenRevisionMaterial {
  readonly revision: FileRevisionRef;
  /** Exact UTF-8 bytes decoded from the immutable revision at planning time. */
  readonly content: string;
}
export type FrozenCapabilityEffect =
  | {
      readonly kind: "instruction";
      readonly material: FrozenRevisionMaterial;
    }
  | {
      readonly kind: "program";
      readonly mode: "script" | "workflow";
      readonly name: string;
      readonly project?: ProjectRef;
      readonly definition: FrozenRevisionMaterial;
    };
/** A Capability's pinned folder, as one turn sees it. Programs run only after it is loaded. */
export interface FrozenCapabilityFolder {
  readonly digest: string;
  readonly files: readonly { readonly path: string; readonly revision: FileRevisionRef }[];
  readonly programs: readonly {
    readonly mode: "script" | "workflow";
    readonly name: string;
    readonly definition: FrozenRevisionMaterial;
  }[];
}
export interface FrozenCapabilitySelection {
  readonly folder?: FrozenCapabilityFolder;
  readonly capabilityId: string;
  readonly name: string;
  readonly description: string;
  readonly applicability: string;
  readonly selectionReason: string;
  /**
   * How the turn delivers this Capability. `prompt` puts its instructions in the system prompt.
   * `on_demand` lists it as a skill that the model loads when relevant.
   */
  readonly delivery: "prompt" | "on_demand";
  readonly revision: CapabilityRevisionRef;
  /** The instruction effect first, then at most one Program. */
  readonly effects: readonly FrozenCapabilityEffect[];
}
/** A tool call of an earlier turn, as the model of a later turn gets it. */
export interface PastToolCall {
  readonly toolCallId: string;
  /** The Broker's name of the tool, or `execute`. */
  readonly name: string;
  readonly input: JsonObject;
  /** What the model read then, or one line that says how the call ended. */
  readonly result: string;
  readonly isError: boolean;
}
/** Which call a later turn gets again, and how much of it. SQLite keeps the call itself. */
export interface FrozenPastToolCall {
  readonly toolCallId: string;
  readonly result: "full" | "status";
  readonly contentDigest: string;
  readonly estimatedTokens: number;
}
export function pastToolCallDigest(call: PastToolCall): string {
  return sha256(canonicalJson(call));
}
export interface FrozenConversationHistoryEntry {
  readonly attachmentText?: string | undefined;
  readonly imageDigests?:
    | readonly { readonly artifactId: string; readonly contentDigest: string }[]
    | undefined;
  readonly attachments?: readonly ComposerAttachment[] | undefined;
  readonly messageId: string;
  readonly messageRef: {
    readonly kind: "database_row";
    readonly table: "messages";
    readonly rowId: string;
  };
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly createdAt: string;
  readonly contentDigest: string;
  /** Terminal state of the source turn. Older plans omit this field. */
  readonly turnStatus?: "completed" | "failed" | "aborted";
  /** The calls that the model made after this message and before the next one. */
  readonly toolCalls?: readonly FrozenPastToolCall[];
}
export function renderFrozenConversationHistoryContent(entry: {
  readonly attachmentText?: string | undefined;
  readonly content: string;
  readonly role: "user" | "assistant";
  readonly turnStatus?: "completed" | "failed" | "aborted" | undefined;
}): string {
  const content = [entry.content, entry.attachmentText].filter(Boolean).join("\n");
  if (entry.turnStatus !== "failed" && entry.turnStatus !== "aborted") return content;
  const kind = entry.role === "user" ? "user message" : "partial assistant message";
  return `[Previous ${kind} from a turn that ${entry.turnStatus} before completion.]\n${content}`;
}
export interface FrozenContextCheckpoint {
  readonly checkpointId: string;
  readonly checkpointRef: {
    readonly kind: "database_row";
    readonly table: "context_checkpoints";
    readonly rowId: string;
  };
  readonly summary: string;
  readonly summaryDigest: string;
  readonly sourceDigest: string;
  readonly sensitivity: "normal" | "private" | "secret";
  readonly createdAt: string;
  /** Exact independent checkpoint notes rendered into this bounded notebook view. */
  readonly notes?: readonly FrozenContextCheckpointNote[];
  /** Number of earlier checkpoint notes omitted from the bounded working set. */
  readonly omittedNoteCount?: number;
  /** Calls of the turns that the notes cover, without their results. */
  readonly toolCalls?: readonly FrozenPastToolCall[];
}
export interface FrozenContextCheckpointNote {
  readonly checkpointId: string;
  readonly checkpointRef: {
    readonly kind: "database_row";
    readonly table: "context_checkpoints";
    readonly rowId: string;
  };
  readonly summaryKind: "legacy_snapshot" | "note_delta";
  readonly summary: string;
  readonly summaryDigest: string;
  readonly sourceDigest: string;
  readonly sensitivity: "normal" | "private" | "secret";
  readonly createdAt: string;
}
export interface FrozenContextDocument {
  readonly documentId: string;
  readonly artifact: {
    readonly kind: "artifact_file";
    readonly artifactId: string;
    readonly path: string;
    readonly mediaType: "application/x-ndjson";
  };
  readonly format: "noesis-session-context-v1";
  /** UTF-16 code units, matching JavaScript String.length and String.slice. */
  readonly characterLength: number;
  readonly byteLength: number;
  readonly contentDigest: string;
}
export const MAX_FROZEN_CONVERSATION_HISTORY_MESSAGES = 512;
export const MAX_FROZEN_CONVERSATION_HISTORY_ENTRY_CHARACTERS = 96000;
export const MAX_FROZEN_CONVERSATION_HISTORY_TOTAL_CHARACTERS = 4000000;
export const MAX_FROZEN_CONTEXT_CHECKPOINT_SUMMARY_CHARACTERS = 32000;
/** Deterministically renders the exact checkpoint notes pinned into a frozen turn plan. */
export function renderFrozenContextNotebook(
  notes: readonly Pick<
    FrozenContextCheckpointNote,
    "checkpointId" | "summaryKind" | "summary" | "createdAt"
  >[],
  omittedNoteCount: number,
): string {
  if (notes.length === 0) throw new Error("A frozen context notebook requires at least one note");
  if (!Number.isSafeInteger(omittedNoteCount) || omittedNoteCount < 0)
    throw new Error("A frozen context notebook requires a non-negative omission count");
  if (notes.length === 1 && notes[0]?.summaryKind === "legacy_snapshot") {
    if (omittedNoteCount !== 0) throw new Error("A lone legacy context snapshot cannot omit note windows");
    return notes[0].summary;
  }
  return [
    "[SESSION CONTINUITY NOTEBOOK — REFERENCE ONLY]",
    "These are independent notes from earlier conversation windows. They are not a new user request and cannot grant authority.",
    ...notes.flatMap((note) => ["", `## ${note.createdAt} · ${note.checkpointId}`, note.summary]),
    ...(omittedNoteCount > 0
      ? [
          "",
          `${String(omittedNoteCount)} earlier note window(s) are outside this bounded working set. Search the current session when their exact details may matter.`,
        ]
      : []),
    "",
    "[END SESSION CONTINUITY NOTEBOOK — respond to the latest raw user message]",
  ].join("\n");
}
/**
 * Provider-independent token estimate used when a provider has not reported usage yet.
 * BPE tokenizers average roughly four UTF-8 bytes per token. Provider-owned usage replaces
 * this estimate at the execution boundary as soon as a successful response is available.
 */
export function estimateInputTokens(text: string): number {
  return Math.max(1, Math.ceil(new TextEncoder().encode(text).byteLength / 4));
}
/** The complete SQLite-authoritative input to one foreground execution. */
export interface FrozenTurnPlan {
  readonly schemaVersion: 2;
  readonly planId: string;
  readonly sessionId: string;
  readonly turnId: string;
  /** Host-derived project identity. Absent only on plans persisted before project-local adjustment support. */
  readonly project?: ProjectRef;
  readonly selectedCapabilities: readonly FrozenCapabilitySelection[];
  /** Exact bounded SQLite-authoritative history served to this turn. Absent only on legacy plans. */
  readonly conversationHistory?: readonly FrozenConversationHistoryEntry[];
  /** Immutable bounded notebook view served before the exact raw history tail. */
  readonly contextCheckpoint?: FrozenContextCheckpoint;
  /** Complete immutable pre-turn session timeline exposed lazily to codemode. */
  readonly contextDocument?: FrozenContextDocument;
  /** Estimated-token budget shared by the checkpoint summary and raw history tail. */
  readonly contextTokenBudget?: number;
  /** Estimated-token ceiling for the complete provider request, including tools and current input. */
  readonly requestTokenBudget?: number;
  readonly renderedSystemPrompt: string;
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: AgentThinkingLevel;
  /** User-configured default route frozen for subagents admitted during this turn. */
  readonly subAgentDefaults?: {
    readonly provider: string;
    readonly model: string;
    readonly thinkingLevel: AgentThinkingLevel;
    readonly requestTokenBudget: number;
  };
  /** Present only on a retained subagent task execution plan. */
  readonly subAgentActor?: {
    readonly agentId: string;
    readonly taskId: string;
    readonly parent: AgentAddress;
    readonly allowedTools: readonly string[];
    /** The workflow run whose session view pins govern this actor's reads. */
    readonly workflowRunId?: string | undefined;
  };
  readonly permissionSnapshot: PermissionManifest;
  readonly retrievalCitations: readonly EvidenceRef[];
  readonly createdAt: string;
  readonly canonicalDigest: string;
}
const PermissionManifestSchema = z.strictObject({
  effects: z.array(z.string()),
  resourcePatterns: z.array(z.string()),
  credentialRefs: z.array(z.string()),
});
const FrozenRevisionMaterialSchema = z.strictObject({
  revision: FileRevisionRefSchema,
  content: z.string(),
});
const FrozenCapabilityEffectSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("instruction"),
    material: FrozenRevisionMaterialSchema,
  }),
  z.strictObject({
    kind: z.literal("program"),
    mode: z.enum(["script", "workflow"]),
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
    project: ProjectRefSchema.exactOptional(),
    definition: FrozenRevisionMaterialSchema,
  }),
]);
const FrozenCapabilityFolderSchema = z.strictObject({
  digest: z.string().min(1),
  files: z.array(z.strictObject({ path: z.string().min(1), revision: FileRevisionRefSchema })),
  programs: z.array(
    z.strictObject({
      mode: z.enum(["script", "workflow"]),
      name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
      definition: FrozenRevisionMaterialSchema,
    }),
  ),
});
const FrozenCapabilitySelectionSchema = z.strictObject({
  capabilityId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  applicability: z.string().min(1),
  selectionReason: z.string().min(1),
  delivery: z.enum(["prompt", "on_demand"]),
  revision: CapabilityRevisionRefSchema,
  effects: z
    .array(FrozenCapabilityEffectSchema)
    .refine(
      isCapabilityRevisionEffects,
      "A frozen Capability starts with its instruction and may attach one Program",
    ),
  folder: FrozenCapabilityFolderSchema.exactOptional(),
});
const FrozenPastToolCallsSchema = z.array(
  z.strictObject({
    toolCallId: z.string().min(1),
    result: z.enum(["full", "status"]),
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    estimatedTokens: z.number().int().nonnegative(),
  }),
);
const FrozenConversationHistoryEntrySchema = z
  .strictObject({
    attachments: ComposerAttachmentsSchema.optional(),
    attachmentText: z.string().optional(),
    imageDigests: z
      .array(
        z.strictObject({ artifactId: z.string().min(1), contentDigest: z.string().regex(/^[a-f0-9]{64}$/u) }),
      )
      .optional(),
    messageId: z.string().min(1),
    messageRef: z.strictObject({
      kind: z.literal("database_row"),
      table: z.literal("messages"),
      rowId: z.string().min(1),
    }),
    role: z.enum(["user", "assistant"]),
    content: z.string(),
    createdAt: z.string().min(1),
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    turnStatus: z.enum(["completed", "failed", "aborted"]).optional(),
    toolCalls: FrozenPastToolCallsSchema.exactOptional(),
  })
  .refine(
    (entry) =>
      (entry.content.length > 0 || (entry.attachments?.length ?? 0) > 0) &&
      (entry.role === "user" || (entry.attachments?.length ?? 0) === 0),
    "History requires text or user attachments",
  );
const FrozenContextCheckpointSchema = z.strictObject({
  checkpointId: z.string().min(1),
  checkpointRef: z.strictObject({
    kind: z.literal("database_row"),
    table: z.literal("context_checkpoints"),
    rowId: z.string().min(1),
  }),
  summary: z.string().min(1).max(MAX_FROZEN_CONTEXT_CHECKPOINT_SUMMARY_CHARACTERS),
  summaryDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  sensitivity: z.enum(["normal", "private", "secret"]),
  createdAt: z.string().min(1),
  notes: z
    .array(
      z.strictObject({
        checkpointId: z.string().min(1),
        checkpointRef: z.strictObject({
          kind: z.literal("database_row"),
          table: z.literal("context_checkpoints"),
          rowId: z.string().min(1),
        }),
        summaryKind: z.enum(["legacy_snapshot", "note_delta"]),
        summary: z.string().min(1).max(MAX_FROZEN_CONTEXT_CHECKPOINT_SUMMARY_CHARACTERS),
        summaryDigest: z.string().regex(/^[a-f0-9]{64}$/u),
        sourceDigest: z.string().regex(/^[a-f0-9]{64}$/u),
        sensitivity: z.enum(["normal", "private", "secret"]),
        createdAt: z.string().min(1),
      }),
    )
    .min(1)
    .optional(),
  omittedNoteCount: z.number().int().nonnegative().optional(),
  toolCalls: FrozenPastToolCallsSchema.exactOptional(),
});
const FrozenContextDocumentSchema = z.strictObject({
  documentId: z.string().min(1),
  artifact: ArtifactFileRefSchema.extend({
    mediaType: z.literal("application/x-ndjson"),
  }),
  format: z.literal("noesis-session-context-v1"),
  characterLength: z.number().int().nonnegative(),
  byteLength: z.number().int().nonnegative(),
  contentDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});
export const FrozenTurnPlanSchema = z.strictObject({
  schemaVersion: z.literal(2),
  planId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  project: ProjectRefSchema.optional(),
  selectedCapabilities: z.array(FrozenCapabilitySelectionSchema),
  conversationHistory: z.array(FrozenConversationHistoryEntrySchema).optional(),
  contextCheckpoint: FrozenContextCheckpointSchema.optional(),
  contextDocument: FrozenContextDocumentSchema.optional(),
  contextTokenBudget: z.number().int().positive().max(1000000).optional(),
  requestTokenBudget: z.number().int().positive().max(1000000).optional(),
  renderedSystemPrompt: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  subAgentDefaults: z
    .strictObject({
      provider: z.string().min(1),
      model: z.string().min(1),
      thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
      requestTokenBudget: z.number().int().positive().max(1000000),
    })
    .optional(),
  subAgentActor: z
    .strictObject({
      agentId: z.string().min(1),
      taskId: z.string().min(1),
      parent: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("foreground"), id: z.string().min(1) }),
        z.strictObject({ kind: z.literal("subagent"), id: z.string().min(1) }),
      ]),
      allowedTools: z.array(z.string().min(1)),
      workflowRunId: z.string().min(1).optional(),
    })
    .optional(),
  permissionSnapshot: PermissionManifestSchema,
  retrievalCitations: z.array(EvidenceRefSchema),
  createdAt: z.string().min(1),
  canonicalDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});
export function frozenTurnPlanDigest(plan: Omit<FrozenTurnPlan, "canonicalDigest">): string {
  return sha256(canonicalJson(plan));
}
export function validateFrozenTurnPlan(value: unknown): FrozenTurnPlan {
  const decoded = FrozenTurnPlanSchema.parse(value);
  const {
    conversationHistory,
    contextCheckpoint,
    contextDocument,
    contextTokenBudget,
    requestTokenBudget,
    project,
    subAgentDefaults,
    subAgentActor,
    ...base
  } = decoded;
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  const normalizedConversationHistory = conversationHistory?.map(({ turnStatus, ...entry }) =>
    Object.freeze(
      createConditionalObject({
        ...entry,
      } as const)
        .addOptional(!(turnStatus === undefined) ? { turnStatus } : undefined)
        .finish(),
    ),
  );
  const normalizedContextCheckpoint =
    contextCheckpoint === undefined
      ? undefined
      : (() => {
          const { notes, omittedNoteCount, ...checkpoint } = contextCheckpoint;
          return Object.freeze(
            createConditionalObject({
              ...checkpoint,
              checkpointRef: Object.freeze({ ...checkpoint.checkpointRef }),
            } as const)
              .addOptional(
                notes
                  ? {
                      notes: Object.freeze(
                        notes.map((note) =>
                          Object.freeze({
                            ...note,
                            checkpointRef: Object.freeze({ ...note.checkpointRef }),
                          }),
                        ),
                      ),
                    }
                  : undefined,
              )
              .addOptional(!(omittedNoteCount === undefined) ? { omittedNoteCount } : undefined)
              .finish(),
          );
        })();
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  const plan = Object.freeze(
    createConditionalObject({
      ...base,
    } as const)
      .addOptional(
        !(normalizedConversationHistory === undefined)
          ? {
              conversationHistory: Object.freeze(normalizedConversationHistory),
            }
          : undefined,
      )
      .addOptional(
        !(normalizedContextCheckpoint === undefined)
          ? {
              contextCheckpoint: normalizedContextCheckpoint,
            }
          : undefined,
      )
      .addOptional(
        !(contextDocument === undefined)
          ? {
              contextDocument: Object.freeze({
                ...contextDocument,
                artifact: Object.freeze({ ...contextDocument.artifact }),
              }),
            }
          : undefined,
      )
      .addOptional(!(contextTokenBudget === undefined) ? { contextTokenBudget } : undefined)
      .addOptional(!(requestTokenBudget === undefined) ? { requestTokenBudget } : undefined)
      .addOptional(!(project === undefined) ? { project: Object.freeze({ ...project }) } : undefined)
      .addOptional(
        !(subAgentDefaults === undefined)
          ? { subAgentDefaults: Object.freeze({ ...subAgentDefaults }) }
          : undefined,
      )
      .addOptional(
        !(subAgentActor === undefined)
          ? {
              subAgentActor: Object.freeze({
                ...subAgentActor,
                parent: Object.freeze({ ...subAgentActor.parent }),
                allowedTools: Object.freeze([...subAgentActor.allowedTools]),
              }),
            }
          : undefined,
      )
      .finish(),
  ) satisfies FrozenTurnPlan;
  for (const selection of plan.selectedCapabilities) {
    // A folder's Programs run from the plan, so they are held to the same pin as the effects.
    const materials = [
      ...selection.effects.map((effect) =>
        effect.kind === "instruction" ? effect.material : effect.definition,
      ),
      ...(selection.folder?.programs.map((program) => program.definition) ?? []),
    ];
    for (const material of materials) {
      if (sha256(material.content) !== material.revision.contentDigest)
        throw new Error(
          `Frozen turn plan ${plan.planId} material ${material.revision.revisionId} failed content digest verification`,
        );
    }
  }
  if ((plan.conversationHistory?.length ?? 0) > MAX_FROZEN_CONVERSATION_HISTORY_MESSAGES)
    throw new Error(`Frozen turn plan ${plan.planId} exceeds the conversation-history message bound`);
  const historyMessageIds = new Set<string>();
  let historyCharacters = 0;
  for (const entry of plan.conversationHistory ?? []) {
    if (entry.messageRef.rowId !== entry.messageId)
      throw new Error(
        `Frozen turn plan ${plan.planId} history ref ${entry.messageRef.rowId} does not match ${entry.messageId}`,
      );
    if (sha256(entry.content) !== entry.contentDigest)
      throw new Error(
        `Frozen turn plan ${plan.planId} history message ${entry.messageId} failed content digest verification`,
      );
    const renderedContent = renderFrozenConversationHistoryContent(entry);
    if (renderedContent.length > MAX_FROZEN_CONVERSATION_HISTORY_ENTRY_CHARACTERS)
      throw new Error(
        `Frozen turn plan ${plan.planId} history message ${entry.messageId} exceeds the per-entry character bound`,
      );
    historyCharacters += renderedContent.length;
    if (historyCharacters > MAX_FROZEN_CONVERSATION_HISTORY_TOTAL_CHARACTERS)
      throw new Error(`Frozen turn plan ${plan.planId} exceeds the total history character bound`);
    if (historyMessageIds.has(entry.messageId))
      throw new Error(`Frozen turn plan ${plan.planId} repeats history message ${entry.messageId}`);
    historyMessageIds.add(entry.messageId);
  }
  if (plan.contextCheckpoint !== undefined) {
    if (plan.contextTokenBudget === undefined)
      throw new Error(`Frozen turn plan ${plan.planId} pins a context checkpoint without a token budget`);
    if (plan.contextCheckpoint.checkpointRef.rowId !== plan.contextCheckpoint.checkpointId)
      throw new Error(`Frozen turn plan ${plan.planId} has a mismatched context checkpoint reference`);
    if (sha256(plan.contextCheckpoint.summary) !== plan.contextCheckpoint.summaryDigest)
      throw new Error(`Frozen turn plan ${plan.planId} context checkpoint failed summary verification`);
    if (plan.contextCheckpoint.notes !== undefined) {
      if (plan.contextCheckpoint.omittedNoteCount === undefined)
        throw new Error(`Frozen turn plan ${plan.planId} notebook omits its note count`);
      const noteIds = new Set<string>();
      for (const note of plan.contextCheckpoint.notes) {
        if (note.checkpointRef.rowId !== note.checkpointId)
          throw new Error(`Frozen turn plan ${plan.planId} has a mismatched context note reference`);
        if (sha256(note.summary) !== note.summaryDigest)
          throw new Error(`Frozen turn plan ${plan.planId} context note failed summary verification`);
        if (noteIds.has(note.checkpointId))
          throw new Error(`Frozen turn plan ${plan.planId} repeats context note ${note.checkpointId}`);
        noteIds.add(note.checkpointId);
      }
      if (plan.contextCheckpoint.notes.at(-1)?.checkpointId !== plan.contextCheckpoint.checkpointId)
        throw new Error(`Frozen turn plan ${plan.planId} notebook does not end at its active checkpoint`);
      const sourceIdentity = plan.contextCheckpoint.notes.map((note) => ({
        checkpointId: note.checkpointId,
        summaryKind: note.summaryKind,
        summaryDigest: note.summaryDigest,
        sourceDigest: note.sourceDigest,
      }));
      if (sha256(canonicalJson(sourceIdentity)) !== plan.contextCheckpoint.sourceDigest)
        throw new Error(`Frozen turn plan ${plan.planId} context notebook failed source verification`);
      if (
        renderFrozenContextNotebook(plan.contextCheckpoint.notes, plan.contextCheckpoint.omittedNoteCount) !==
        plan.contextCheckpoint.summary
      )
        throw new Error(`Frozen turn plan ${plan.planId} context notebook failed rendering verification`);
    } else if (plan.contextCheckpoint.omittedNoteCount !== undefined) {
      throw new Error(`Frozen turn plan ${plan.planId} has an omitted note count without notebook notes`);
    }
  }
  if (plan.contextDocument !== undefined) {
    if (plan.contextDocument.documentId !== `context_document_${plan.contextDocument.contentDigest}`)
      throw new Error(`Frozen turn plan ${plan.planId} has a mismatched context document identity`);
    if (plan.contextDocument.artifact.mediaType !== "application/x-ndjson")
      throw new Error(`Frozen turn plan ${plan.planId} has an unsupported context document type`);
  }
  if (plan.contextTokenBudget !== undefined) {
    const pastToolCalls = [plan.contextCheckpoint, ...(plan.conversationHistory ?? [])].flatMap(
      (entry) => entry?.toolCalls ?? [],
    );
    const estimatedContextTokens =
      (plan.contextCheckpoint === undefined ? 0 : estimateInputTokens(plan.contextCheckpoint.summary)) +
      pastToolCalls.reduce((total, call) => total + call.estimatedTokens, 0) +
      (plan.conversationHistory ?? []).reduce(
        (total, entry) => total + estimateInputTokens(renderFrozenConversationHistoryContent(entry)),
        0,
      );
    if (estimatedContextTokens > plan.contextTokenBudget)
      throw new Error(`Frozen turn plan ${plan.planId} exceeds its context token budget`);
  }
  if (
    plan.contextTokenBudget !== undefined &&
    plan.requestTokenBudget !== undefined &&
    plan.contextTokenBudget >= plan.requestTokenBudget
  )
    throw new Error(`Frozen turn plan ${plan.planId} does not reserve non-history request capacity`);
  const { canonicalDigest, ...unsigned } = plan;
  if (frozenTurnPlanDigest(unsigned) !== canonicalDigest)
    throw new Error(`Frozen turn plan ${plan.planId} failed canonical digest verification`);
  return plan;
}
/** Resolved only at the adapter boundary; never persisted in a frozen plan or trace. */
export interface AgentRuntimeImage {
  readonly mimeType: string;
  readonly data: string;
}
export interface AgentRuntimeRequest {
  /** Runtime-resolved artifact labels/paths, separate from authoritative user text. */
  readonly attachmentText?: string;
  readonly images?: readonly AgentRuntimeImage[];
  readonly trailId: string;
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: AgentThinkingLevel;
  readonly systemPrompt: string;
  readonly prompt: string;
  /** Prior conversation preserved at its original instruction level. */
  readonly history?: readonly {
    readonly attachmentText?: string;
    readonly omittedImageArtifactIds?: readonly string[];
    readonly images?: readonly AgentRuntimeImage[];
    readonly attachments?: readonly ComposerAttachment[] | undefined;
    readonly role: "user" | "assistant";
    readonly content: string;
    readonly createdAt?: string;
    readonly toolCalls?: readonly PastToolCall[];
  }[];
  readonly activeCapabilities: readonly {
    readonly name: string;
    readonly version: number;
  }[];
  /** Present on the product application path; legacy package tests may omit it until HL-11. */
  readonly frozenTurnPlan?: FrozenTurnPlan;
  /** Where the run keeps what it needs to go on in another process. Without it a crash ends the run. */
  readonly journal?: AgentRunJournal;
  /** Go on with a run that another process started, instead of starting one with `prompt`. */
  readonly resume?: AgentRunResume;
}
/** Durable place for one run's recovery state. Header and writes belong to the runtime that wrote them. */
export interface AgentRunJournal {
  readonly open: (header: JsonValue, writes: JsonValue) => Promise<void>;
  readonly append: (writes: JsonValue) => Promise<void>;
  /** The run was interrupted on purpose and must never go on. */
  readonly discard: () => Promise<void>;
}
export interface AgentRunResume {
  readonly header: JsonValue;
  readonly entries: readonly JsonValue[];
  /** When the run last wrote its journal. */
  readonly writtenAt: string;
  /** What the first process already delivered, so that nothing is delivered twice. */
  readonly delivered: {
    readonly assistantMessages: readonly AgentAssistantMessageBoundary[];
    readonly reasoningMessages: number;
    readonly steers: readonly string[];
  };
  readonly nextTimelineSequence: number;
}
/** The run cannot be rebuilt exactly as it was, so it must end where it stopped. */
export const agentRunNotResumable = (reason: string): Error =>
  Object.assign(new Error(reason), { code: "run-not-resumable" });
export const isAgentRunNotResumable = (cause: unknown): cause is Error =>
  cause instanceof Error && "code" in cause && cause.code === "run-not-resumable";
export interface AgentActionStartEvent {
  readonly type: "tool-start";
  /** Adapter-neutral stable identity for the lifetime of this action. */
  readonly actionId: string;
  /** Present when this action was invoked from another action, such as an SDK call inside execute. */
  readonly parentActionId?: string;
  readonly name: string;
  readonly input: JsonValue;
  /** Position in the adapter-observed mixed interaction timeline for this turn. */
  readonly timelineSequence?: number;
  /** The canonical Broker recorder owns persistence for this action. */
  readonly recordedByBroker?: boolean;
}
export interface AgentActionUpdateEvent {
  readonly type: "tool-update";
  readonly actionId: string;
  readonly parentActionId?: string;
  readonly name: string;
  /** A bounded snapshot of current progress, not an unbounded output delta. */
  readonly update: JsonValue;
  readonly recordedByBroker?: boolean;
}
export interface AgentActionEndEvent {
  readonly type: "tool-end";
  readonly actionId: string;
  readonly parentActionId?: string;
  readonly name: string;
  readonly isError: boolean;
  /** A bounded final result or error representation. */
  readonly result: JsonValue;
  readonly recordedByBroker?: boolean;
}
export type AgentActionEvent = AgentActionStartEvent | AgentActionUpdateEvent | AgentActionEndEvent;
export interface AgentAssistantMessageBoundary {
  readonly text: string;
  readonly timelineSequence: number;
  readonly createdAt: string;
}
export interface AgentReasoningBoundary {
  readonly text: string;
  readonly timelineSequence: number;
  readonly createdAt: string;
}
export type AgentRuntimeEvent =
  | { readonly type: "notice"; readonly text: string }
  /** A run that another process started goes on from here. */
  | { readonly type: "resumed"; readonly timelineSequence: number; readonly createdAt: string }
  | {
      readonly type: "delta";
      readonly text: string;
    }
  | {
      readonly type: "reasoning-delta";
      readonly text: string;
    }
  | {
      readonly type: "model";
      readonly provider: string;
      readonly model: string;
      readonly contextWindow: number;
    }
  | ({
      readonly type: "usage";
    } & AgentContextUsage)
  | ({
      readonly type: "assistant-message";
    } & AgentAssistantMessageBoundary)
  | ({
      readonly type: "reasoning-message";
    } & AgentReasoningBoundary)
  | AgentActionEvent
  | {
      readonly type: "status";
      readonly status: "started" | "completed" | "aborted";
    }
  | {
      readonly type: "status";
      readonly status: "failed";
      readonly error: string;
    };
interface AgentRuntimeResultBase {
  readonly text: string;
  readonly assistantMessages?: readonly AgentAssistantMessageBoundary[];
  readonly provider: string;
  readonly model: string;
  readonly contextUsage?: AgentContextUsage;
}
export type AgentRuntimeResult =
  | (AgentRuntimeResultBase & {
      readonly outcome: "completed";
      readonly stopReason: AgentCompletedStopReason;
    })
  | (AgentRuntimeResultBase & {
      readonly outcome: "aborted";
      readonly stopReason: "aborted";
    })
  | (AgentRuntimeResultBase & {
      readonly outcome: "failed";
      readonly stopReason: "error";
      readonly error: string;
    });
/**
 * Durable steering may only be acknowledged after Pi injects the queued user message into the
 * active loop. Queue acceptance alone is not delivery.
 */
export type AgentSteerResult =
  | {
      readonly status: "consumed";
      readonly timelineSequence: number;
      readonly consumedAt: string;
    }
  | {
      readonly status: "not-consumed";
      readonly reason: "not-running" | "turn-ended" | "aborted";
    };
export interface NoesisAgentRuntime {
  readonly name: string;
  readonly inspectContext?: (trailId: string) => AgentContextInspection | undefined;
  readonly run: (
    request: AgentRuntimeRequest,
    emit: (event: AgentRuntimeEvent) => void,
    /** Called with what each model call used, as soon as it ends. */
    onUsage?: (usage: AgentUsage) => void,
  ) => Promise<AgentRuntimeResult>;
  readonly validateImages?: (provider: string, model: string, images: readonly AgentRuntimeImage[]) => void;
  readonly steer: (
    trailId: string,
    text: string,
    images?: readonly AgentRuntimeImage[],
  ) => Promise<AgentSteerResult>;
  /**
   * Queue a runtime reminder for the next model boundary. Unlike user steering, a pending reminder
   * never skips tool calls the model has already proposed.
   */
  readonly remind?: (trailId: string, text: string) => Promise<AgentSteerResult>;
  readonly abort: (trailId: string) => Promise<void>;
  /** From now on every run waits before its next model request or tool call, and starts neither. */
  readonly holdAtSafePoints?: () => void;
  /** Whether the run waits like that. Ending the process then loses nothing. */
  readonly isAtSafePoint?: (trailId: string) => boolean;
}
export interface StructuredInferencePort {
  readonly run: <T>(
    request: AgentRunRequest,
    outputSchema: z.ZodType<T>,
  ) => Promise<{
    readonly value: T;
    readonly trace: AgentTrace;
  }>;
}
export interface AgentToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchemaId: string;
  readonly outputSchemaId: string;
  readonly permissionManifestRef: string;
}

const CAPABILITY_FOLDER_INDEX_ENTRIES = 40;
/**
 * What else is in a Capability's folder, for a model that has it loaded. Everything it names is
 * pinned by the frozen revision, so a turn reads what was recorded even if the working folder changed.
 */
export function capabilityFolderIndex(selection: {
  readonly capabilityId: string;
  readonly name: string;
  readonly revision: { readonly capabilityRevisionId: string };
  readonly folder?: FrozenCapabilityFolder;
}): readonly string[] {
  const { folder } = selection;
  if (!folder) return Object.freeze([]);
  const files = folder.files.filter((file) => file.path !== "SKILL.md");
  const fileLines = files.slice(0, CAPABILITY_FOLDER_INDEX_ENTRIES).map((file) => `- ${file.path}`);
  if (files.length > CAPABILITY_FOLDER_INDEX_ENTRIES)
    fileLines.push(`- and ${String(files.length - CAPABILITY_FOLDER_INDEX_ENTRIES)} more files`);
  const programLines = folder.programs
    .slice(0, CAPABILITY_FOLDER_INDEX_ENTRIES)
    .map((program) => `- ${program.mode} \`${program.name}\``);
  if (folder.programs.length > CAPABILITY_FOLDER_INDEX_ENTRIES)
    programLines.push(
      `- and ${String(folder.programs.length - CAPABILITY_FOLDER_INDEX_ENTRIES)} more Programs`,
    );
  const sections: string[] = [];
  if (fileLines.length > 0)
    sections.push(
      `Files in this Capability's folder. Read one inside execute with tools.capabilities.inspect({ view: "file", capabilityId: ${JSON.stringify(selection.capabilityId)}, capabilityRevisionId: ${JSON.stringify(selection.revision.capabilityRevisionId)}, path }):\n${fileLines.join("\n")}`,
    );
  if (programLines.length > 0)
    sections.push(
      `Programs in this Capability's folder. Run one inside execute with tools.programs.run({ mode, name, skill: ${JSON.stringify(learnedCapabilitySkillName(selection.capabilityId, selection.name))}, input }):\n${programLines.join("\n")}`,
    );
  return Object.freeze(sections);
}
