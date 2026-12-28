import type { ComposerAttachment } from "@noesis/domain";
import type {
  AgentAddress,
  AgentMessageKind,
  AgentMessageStatus,
  AgentThinkingLevel,
  AgentUsage,
  FrozenSubAgentPlan,
  FrozenTurnPlan,
  SubAgentStatus,
  SubAgentTaskStatus,
} from "@noesis/agent-types";
import type {
  ActorRef,
  ArtifactFileRef,
  DatabaseRowRef,
  DataSensitivity,
  FileRevisionRef,
  JsonObject,
  JsonValue,
  WorkspaceStore,
} from "@noesis/domain";

export type Sensitivity = DataSensitivity;
export type SessionStatus = "idle" | "running" | "completed" | "aborted" | "failed";

export interface WorkspacePaths {
  readonly root: string;
  readonly database: string;
  readonly definitions: string;
  readonly candidates: string;
  readonly active: string;
  readonly revisions: string;
  readonly evidence: string;
  readonly artifacts: string;
  readonly staging: string;
}

export interface SessionRecord {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  /**
   * The absolute directory the session works in, set when it is created. Only a recorded move changes
   * it. A session without one works in the home's own workspace directory.
   */
  readonly projectRoot?: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly provider: string;
  readonly model: string;
  readonly runtime: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadata: JsonObject;
}

/** A session with what a list of sessions shows of it. */
export interface RecentSessionRecord {
  readonly session: SessionRecord;
  readonly turnCount: number;
  readonly messageCount: number;
  /** The beginning of the last answer, or of the last message when there is none. */
  readonly preview: string;
}

export type SessionDeletionResult = "purged" | "retained-for-audit" | "missing";

export interface MessageRecord {
  readonly messageId: string;
  readonly sessionId: string;
  readonly role: "user" | "assistant" | "system" | "tool";
  readonly content: string;
  readonly sensitivity: Sensitivity;
  readonly createdAt: string;
  readonly metadata: JsonObject;
  /** One adapter-authored, SQLite-validated position in this turn's mixed interaction timeline. */
  readonly timelineSequence?: number;
}

/**
 * Who said a message in the user role. Only `user` was typed by a person: the prompt of a trigger and
 * the message of another agent stand in the same place of a conversation.
 */
export const turnStartedBy = ({ metadata }: Pick<MessageRecord, "metadata">): "user" | "trigger" | "agent" =>
  metadata["origin"] === "trigger" ? "trigger" : metadata["origin"] === "collaboration" ? "agent" : "user";

/** One reviewed action. Only a flagged one has a decision, once the user made it or its turn ended. */
export interface ActionReviewRecord {
  readonly reviewId: string;
  readonly callId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly subAgentId?: string;
  readonly tool: string;
  readonly arguments: string;
  readonly workingDirectory: string;
  readonly verdict: "allow" | "flag";
  readonly decidedBy: "reviewer" | "noesis";
  readonly reason: string;
  readonly reviewerModel?: string;
  readonly latencyMs: number;
  readonly reviewedAt: string;
  readonly userDecision?: ActionReviewDecision;
}

export interface ActionReviewDecision {
  readonly decision: "approved" | "denied" | "cancelled";
  readonly reason?: string;
  readonly decidedAt: string;
}

/** What happened to one trigger last. Its settings and prompt are only in its file. */
export interface TriggerRunRecord {
  readonly name: string;
  /** The last due time that was handled, whether it fired or was skipped. */
  readonly scheduledAt: string;
  readonly fired?: {
    readonly at: string;
    readonly intentId: string;
    readonly sessionId?: string;
    readonly state: "queued" | "running" | "completed" | "failed" | "stopped";
    readonly detail?: string;
    readonly finishedAt?: string;
  };
  readonly skipped?: { readonly at: string; readonly reason: string };
}

/** One run of a trigger, or one time it did not run. */
export interface TriggerHistoryRecord {
  /** Counts up in the order in which they were recorded. */
  readonly runId: number;
  readonly at: string;
  readonly startedBy: "schedule" | "webhook" | "user";
  readonly state: "queued" | "running" | "completed" | "failed" | "stopped" | "skipped";
  /** Missing when it opened none, and when that session was deleted. */
  readonly sessionId?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  /** A line about how it ended, or why it was skipped. */
  readonly detail?: string;
  /** The last message of a completed run, whole. */
  readonly reply?: string;
}

/** Why a webhook request was not taken. Nothing of the request itself is kept. */
/** `secrets`: the store of secrets could not be read, so nothing could be verified. */
export type WebhookRefusal = "signature" | "timestamp" | "id" | "size" | "secrets";
export interface WebhookRefusalRecord {
  readonly trigger: string;
  readonly reason: WebhookRefusal;
  readonly count: number;
  /** When it happened last. */
  readonly at: string;
}

/** A webhook delivery that was acknowledged and has no inbox item yet. */
export interface ReceivedDeliveryRecord {
  readonly trigger: string;
  readonly deliveryId: string;
  readonly receivedAt: string;
  readonly intentId: string;
  readonly body: ArtifactFileRef;
}

/** The name of the trigger that runs reflection. */
export const REFLECTION_TRIGGER = "reflect";
/** Starts the idempotency key of the job that reflects on one turn, before its session and turn. */
export const PER_TURN_REFLECTION_KEY = "capability-reflection";

/** Which settled turns to read. */
export interface TurnWindow {
  /** Those after this sequence. */
  readonly after?: number | undefined;
  /** Those that settled at this time or later. */
  readonly since?: string | undefined;
  /** Those of sessions in this project. */
  readonly project?: string | undefined;
  readonly sessionId?: string | undefined;
  /**
   * The trigger they are read for. Turns that it started itself are left out. For reflection without
   * `since`, those that reflection after each turn already learned from are left out too.
   */
  readonly reader?: string | undefined;
}

/** A turn that ended, in the order they settled. */
export interface SettledTurnRecord {
  readonly turnId: string;
  readonly sessionId: string;
  /** Its place in the order in which turns settled. SQLite counts it, so no clock can change it. */
  readonly sequence: number;
  readonly settledAt: string;
  readonly status: "completed" | "aborted" | "failed";
  readonly outcomeId?: string;
}

/** What a session has for a user who has not opened it since. It names a session, a trigger, or both. */
export interface UnreadResultRecord {
  readonly sessionId?: string;
  readonly sessionTitle?: string;
  readonly trigger?: string;
  readonly outcome: "completed" | "failed" | "message" | "approval";
  readonly preview: string;
  readonly finishedAt: string;
}

export interface ContextCheckpointSource {
  readonly messageId: string;
  readonly contentDigest: string;
}

export interface ContextCheckpointRecord {
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly previousCheckpointId?: string;
  /** Legacy checkpoints recursively summarize prior checkpoints; note deltas describe only their own sources. */
  readonly summaryKind: "legacy_snapshot" | "note_delta";
  readonly summary: string;
  readonly summaryDigest: string;
  readonly sourceDigest: string;
  readonly sources: readonly ContextCheckpointSource[];
  readonly firstRetainedMessageId?: string;
  readonly lastCoveredMessageId: string;
  readonly tokenBudget: number;
  readonly estimatedSummaryTokens: number;
  readonly sensitivity: Sensitivity;
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
    readonly estimatedCost: number;
  };
  readonly createdAt: string;
}

export type ContextCheckpointActivationResult =
  | { readonly status: "activated"; readonly checkpoint: ContextCheckpointRecord }
  | { readonly status: "conflict"; readonly activeCheckpointId?: string };

export type UserIntentMode = "turn" | "steer";
export type UserIntentStatus = "pending" | "held" | "dispatching" | "unresolved" | "delivered" | "withdrawn";
export type UserIntentSteerOrigin = "explicit" | "queued";
/** Who put an item in a session's queue. */
export type UserIntentSource = "client" | "trigger" | "agent" | "webhook";

export interface UserIntentRecord {
  readonly intentId: string;
  readonly sessionId: string;
  readonly source: UserIntentSource;
  /** Cleared after delivery; the durable message becomes the sole authority for delivered text. */
  readonly text?: string;
  readonly attachments?: readonly ComposerAttachment[];
  readonly contentDigest: string;
  readonly deliveryMode: UserIntentMode;
  readonly status: UserIntentStatus;
  readonly queueSequence: number;
  readonly queuedBehindTurnId?: string;
  readonly targetTurnId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly heldAt?: string;
  readonly promotedAt?: string;
  readonly deliveredAt?: string;
  readonly unresolvedAt?: string;
  readonly withdrawnAt?: string;
  readonly steerOrigin?: UserIntentSteerOrigin;
  readonly attemptCount: number;
}

/** One message for the owner of a surface. See the migration for what each status means. */
export interface SurfaceMessageRecord {
  readonly messageId: string;
  readonly surface: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly conversation?: string;
  readonly text: string;
  readonly requestId?: string;
  readonly status: "pending" | "delivered" | "failed";
  readonly error?: string;
  readonly createdAt: string;
  readonly settledAt?: string;
}

/** The surface and the conversation that an inbox item came from. */
export interface SurfaceItemRecord {
  readonly intentId: string;
  readonly sessionId: string;
  readonly surface: string;
  readonly conversation: string;
  /** The account that wrote it, which was the owner then. */
  readonly sender: string;
  /** False once it was handed to a turn or taken back. */
  readonly waits: boolean;
  /** The turn that it started, once it did. */
  readonly turnId?: string;
}

export interface ToolCallRecord {
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly messageId?: string;
  readonly parentToolCallId?: string;
  readonly executionId?: string;
  readonly toolName: string;
  readonly request: unknown;
  readonly update?: unknown;
  readonly response?: unknown;
  /** Assigned by WorkspaceStore on first persistence and immutable thereafter. */
  readonly sequence?: number;
  /** Adapter-authored position shared with messages in this turn's durable timeline. */
  readonly timelineSequence?: number;
  readonly status: "requested" | "running" | "completed" | "failed" | "denied" | "ambiguous";
  readonly sensitivity: Sensitivity;
  readonly createdAt: string;
  readonly completedAt?: string;
}

export interface CodeExecutionRecord {
  readonly executionId: string;
  readonly logicalExecutionId: string;
  readonly parentExecutionId?: string;
  readonly sessionId: string;
  readonly projectId?: string;
  readonly turnId?: string;
  readonly catalogId: string;
  readonly catalogDigest: string;
  readonly sourceDigest: string;
  readonly program?: {
    readonly mode: "script";
    /** The project that owns the Program definition. Absent for a global or folder Program. */
    readonly projectId?: string;
    /** The skill or Capability folder that owns the Program definition. */
    readonly folderId?: string;
    readonly name: string;
    readonly revision: number;
    readonly definitionRevisionId: string;
  };
  readonly sourceArtifactId?: string;
  readonly stdoutArtifactId?: string;
  readonly stderrArtifactId?: string;
  readonly status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  readonly result?: JsonValue;
  readonly error?: string;
  readonly callCount: number;
  readonly startedAt: string;
  readonly completedAt?: string;
}

export interface WorkflowRunRecord {
  readonly runId: string;
  readonly projectId: string;
  readonly workflowName: string;
  readonly workflowRevision: number;
  readonly definitionRevisionId: string;
  readonly catalogId?: string;
  readonly catalogDigest?: string;
  readonly definitionDependenciesDigest?: string;
  readonly permissionDigest?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  readonly contextPin?: {
    readonly artifactId: string;
    readonly digest: string;
    readonly characterLength: number;
    readonly byteLength: number;
  };
  readonly sessionId: string;
  readonly turnId?: string;
  readonly status: "running" | "paused" | "completed" | "failed" | "cancelled";
  readonly currentPhase: number;
  readonly input: JsonValue;
  readonly output?: JsonValue;
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

export type ModelCallContextRef =
  | string
  | {
      readonly __noesisContext: {
        readonly documentId: string;
        readonly start: number;
        /** UTF-16 offset greater than or equal to start. */
        readonly end: number;
      };
    };

export interface ModelCallRecord {
  readonly modelCallId: string;
  readonly parentExecutionId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly contextArtifactId?: string;
  readonly requestArtifactId: string;
  readonly outputArtifactId?: string;
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  readonly contextRefs: readonly ModelCallContextRef[];
  readonly status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
    readonly estimatedCost: number;
  };
  readonly latencyMs?: number;
  readonly error?: string;
  readonly startedAt: string;
  readonly completedAt?: string;
}

export interface SubAgentRecord {
  readonly agentId: string;
  readonly childSessionId: string;
  readonly projectId: string;
  readonly originSessionId: string;
  readonly originTurnId: string;
  readonly originExecutionId: string;
  readonly parentAgentId?: string;
  readonly name?: string;
  readonly status: SubAgentStatus;
  readonly frozenPlan: FrozenSubAgentPlan;
  readonly frozenPlanArtifactId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt?: string;
}

export interface SubAgentTaskRecord {
  readonly taskId: string;
  readonly agentId: string;
  readonly triggerMessageId: string;
  readonly status: SubAgentTaskStatus;
  readonly resultArtifactId?: string;
  readonly resultPreview?: string;
  readonly error?: string;
  readonly usage?: AgentUsage;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export interface AgentMailboxMessageRecord {
  readonly messageId: string;
  readonly projectId: string;
  readonly sender: AgentAddress;
  readonly recipient: AgentAddress;
  readonly kind: AgentMessageKind;
  readonly content: string;
  readonly sensitivity: Sensitivity;
  readonly status: AgentMessageStatus;
  readonly sequence: number;
  readonly taskId?: string;
  readonly createdAt: string;
  readonly claimedAt?: string;
  readonly deliveredAt?: string;
  readonly failedAt?: string;
  readonly failure?: string;
}

export interface SubAgentTimelineRecord {
  readonly taskId: string;
  readonly sequence: number;
  readonly kind: "message" | "reasoning" | "tool_call" | "model_call" | "mailbox";
  readonly entryId: string;
  readonly createdAt: string;
}

export interface SubAgentModelCallRecord {
  readonly modelCallId: string;
  readonly taskId: string;
  readonly round: number;
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: AgentThinkingLevel;
  readonly requestArtifactId: string;
  readonly outputArtifactId?: string;
  readonly status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  readonly usage?: AgentUsage;
  readonly latencyMs?: number;
  readonly error?: string;
  readonly startedAt: string;
  readonly completedAt?: string;
}

interface WorkflowPhaseRunBase {
  readonly runId: string;
  readonly phaseIndex: number;
  readonly phaseName: string;
  readonly attempt: number;
  readonly input: JsonValue;
  readonly output?: JsonValue;
  readonly executionId?: string;
  readonly error?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
}
export type WorkflowPhaseRunRecord =
  | (WorkflowPhaseRunBase & {
      readonly status: "pending";
      readonly logicalExecutionId?: never;
    })
  | (WorkflowPhaseRunBase & {
      readonly status: "running" | "completed" | "failed" | "cancelled";
      readonly logicalExecutionId: string;
    });

/** What ended the wait of a workflow run. */
export type RunWake =
  | { readonly reason: "time" }
  | { readonly reason: "signal"; readonly name: string; readonly value: JsonValue; readonly at: string };
/** What a phase waits for. Whichever comes first ends the wait. It has at least one of the two. */
export interface RunWait {
  readonly until?: string;
  readonly signal?: string;
  /** The phase that waited runs another round, instead of the next one. */
  readonly again: boolean;
}
/** A workflow run that goes on without a turn. */
export interface DetachedRunRecord {
  readonly runId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly projectId: string;
  readonly program: string;
  /** `stopped`: a phase failed, and only `programs.resume` goes on. `told`: its session has the end. */
  readonly state: "ready" | "waiting" | "stopped" | "told";
  readonly status: WorkflowRunRecord["status"];
  readonly until?: string;
  readonly signal?: string;
  readonly again: boolean;
  readonly wake?: RunWake;
  /** The phase that is told what ended the wait. */
  readonly wakePhase?: number;
  /** What to do with the output. Without it the session goes on with it, and empty only shows it. */
  readonly prompt?: string;
  /** Another input for the phase that failed. */
  readonly correction?: JsonValue;
  /** How often the process ended during the phase that runs now. */
  readonly cuts: number;
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OutcomeRecord {
  readonly outcomeId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly status: "accepted" | "corrected" | "failed" | "unknown";
  readonly summary: string;
  readonly sensitivity: Sensitivity;
  readonly createdAt: string;
  readonly metadata: JsonObject;
}

const capabilityBindingAdmissionConflicts = new WeakSet<Error>();

export function capabilityBindingAdmissionConflictError(): Error {
  const error = new Error("Capability binding changed before frozen turn admission (CAS conflict)");
  capabilityBindingAdmissionConflicts.add(error);
  return error;
}

export function isCapabilityBindingAdmissionConflictError(cause: unknown): cause is Error {
  return cause instanceof Error && capabilityBindingAdmissionConflicts.has(cause);
}

export interface ProtectedTurnPlanStore {
  /** Admits a frozen turn plan once; re-admitting the same plan for the same turn returns it. */
  readonly admit: (plan: FrozenTurnPlan) => Promise<FrozenTurnPlan>;
  readonly get: (sessionId: string, turnId: string) => Promise<FrozenTurnPlan | undefined>;
}

export interface SearchConfiguration {
  readonly lexicalLimit: number;
  readonly maxExcerptChars: number;
  readonly includePrivate: boolean;
  readonly updatedAt: string;
}

export interface OperationalRepositories {
  readonly contextCheckpoints: {
    readonly get: (checkpointId: string) => Promise<ContextCheckpointRecord | undefined>;
    readonly getActive: (sessionId: string) => Promise<ContextCheckpointRecord | undefined>;
    /** Immutable ancestry ordered from the oldest retained checkpoint to the requested checkpoint. */
    readonly lineage: (checkpointId: string) => Promise<readonly ContextCheckpointRecord[]>;
    readonly activate: (request: {
      readonly checkpoint: ContextCheckpointRecord;
      readonly expectedActiveCheckpointId?: string;
      /** Exact replay-eligible context used to choose the covered prefix and retained suffix. */
      readonly expectedContextMessageIds: readonly string[];
    }) => Promise<ContextCheckpointActivationResult>;
  };
  readonly foregroundTurns: {
    readonly get: (turnId: string) => Promise<
      | {
          readonly turnId: string;
          readonly sessionId: string;
          readonly planId: string;
          readonly status: "running" | "completed" | "aborted" | "failed";
          readonly outcomeId?: string;
          readonly admittedAt: string;
          readonly settledAt?: string;
        }
      | undefined
    >;
    /** Ends a running turn that cannot go on after its process died, and what it left open. */
    readonly interrupt: (request: {
      readonly turnId: string;
      readonly sessionId: string;
      readonly interruptedAt: string;
    }) => Promise<void>;
    /** Also deletes the turn's journal. */
    readonly settle: (request: {
      readonly turnId: string;
      readonly outcomeId: string;
      readonly status: "completed" | "aborted" | "failed";
      readonly settledAt: string;
    }) => Promise<void>;
  };
  /**
   * Recovery state of running turns and subagent tasks, under the id of either. Its content is opaque
   * here, and it is gone once the run settles.
   */
  readonly runJournals: {
    readonly open: (journal: {
      readonly runId: string;
      readonly header: JsonValue;
      readonly writes: JsonValue;
      readonly writtenAt: string;
    }) => Promise<void>;
    /** Does nothing for a journal that was deleted. */
    readonly append: (entry: {
      readonly runId: string;
      readonly writes: JsonValue;
      readonly writtenAt: string;
    }) => Promise<void>;
    readonly read: (runId: string) => Promise<
      | {
          readonly header: JsonValue;
          /** When it was last written. */
          readonly writtenAt: string;
          readonly entries: readonly JsonValue[];
        }
      | undefined
    >;
    /** Counts one more attempt to go on, and returns how many there were. */
    readonly countResume: (runId: string) => Promise<number>;
    readonly delete: (runId: string) => Promise<void>;
    /** The running foreground turns with a journal, oldest first. */
    readonly listTurns: () => Promise<readonly { readonly turnId: string; readonly sessionId: string }[]>;
  };
  readonly sessions: {
    readonly get: (sessionId: string) => Promise<SessionRecord | undefined>;
    readonly sensitivity: (sessionId: string) => Promise<Sensitivity | undefined>;
    readonly put: (record: SessionRecord) => Promise<DatabaseRowRef>;
    readonly list: () => Promise<readonly SessionRecord[]>;
    /**
     * Sessions a person could pick up again, most recently active first. Leaves empty ones out.
     * `startedBy` keeps those that people started, or those that triggers did.
     */
    readonly listRecent: (options: {
      readonly projectRoot?: string;
      readonly startedBy?: "person" | "trigger";
      readonly limit: number;
    }) => Promise<readonly RecentSessionRecord[]>;
    /** The directories those sessions work in, most recently active first. */
    readonly listProjectRoots: () => Promise<readonly string[]>;
    /**
     * Records the project of each session that lacks it and is not one of the home's own, from the plan
     * of its latest turn. An older Noesis that used this home since leaves such sessions. Resolves to
     * how many it filled.
     */
    readonly fillMissingProjects: (homeRoot: string) => Promise<number>;
    /** Removes a session from user-visible history; referenced evidence is retained as a tombstone. */
    readonly delete: (sessionId: string, deletedAt: string) => Promise<SessionDeletionResult>;
    /** Deletes or tombstones the session only when it contains no conversation or recoverable intent. */
    readonly deleteIfEmpty: (sessionId: string, deletedAt: string) => Promise<boolean>;
    /** Does the same for every session that is not running, and returns how many there were. */
    readonly deleteEmpty: (deletedAt: string) => Promise<number>;
    /**
     * Does what `delete` does for every session of a single trigger run that was last active before
     * `before`, ended with exactly `silence`, and that no person wrote in, forked, or has yet to read.
     */
    readonly deleteSilentRuns: (request: {
      readonly before: string;
      readonly silence: string;
      readonly deletedAt: string;
    }) => Promise<number>;
    /** Records that the session goes on in another directory. Its past turns keep the one they ran in. */
    readonly moveToProject: (
      sessionId: string,
      projectRoot: string,
      movedAt: string,
    ) => Promise<SessionRecord>;
  };
  readonly messages: {
    readonly get: (messageId: string) => Promise<MessageRecord | undefined>;
    readonly put: (record: MessageRecord) => Promise<DatabaseRowRef>;
    readonly listForSession: (sessionId: string) => Promise<readonly MessageRecord[]>;
  };
  readonly userIntents: {
    /** Storing the same item again returns the one that is there. */
    readonly enqueue: (request: {
      readonly intentId: string;
      readonly sessionId: string;
      /** Defaults to `client`. */
      readonly source?: UserIntentSource;
      readonly text: string;
      readonly attachments?: readonly ComposerAttachment[];
      readonly queuedBehindTurnId?: string;
      /** Where the owner of a surface wrote it. The answer of its turn goes there. */
      readonly surface?: {
        readonly name: string;
        readonly conversation: string;
        /** The account that wrote it. */
        readonly sender: string;
      };
      readonly createdAt: string;
    }) => Promise<UserIntentRecord>;
    /**
     * Atomically withdraws pending source intents and recreates them in destination FIFO order.
     * The source rows remain immutable provenance for the session-changing command handoff.
     */
    readonly reroutePending: (request: {
      readonly sourceSessionId: string;
      readonly destinationSessionId: string;
      readonly intents: readonly {
        readonly sourceIntentId: string;
        readonly destinationIntentId: string;
      }[];
      readonly reroutedAt: string;
    }) => Promise<readonly UserIntentRecord[]>;
    /**
     * Atomically creates a turn intent and promotes it into a steer bound to a
     * running foreground turn. Returns undefined without inserting when the
     * target turn cannot be bound.
     */
    readonly enqueueAndPromoteToSteer: (request: {
      readonly intentId: string;
      readonly sessionId: string;
      readonly text: string;
      readonly attachments?: readonly ComposerAttachment[];
      readonly targetTurnId: string;
      readonly createdAt: string;
      readonly promotedAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    /**
     * Durably records an explicit steer until the live adapter reports readiness.
     * Returns undefined without inserting when the target turn cannot be bound.
     */
    readonly holdExplicitSteer: (request: {
      readonly intentId: string;
      readonly sessionId: string;
      readonly text: string;
      readonly attachments?: readonly ComposerAttachment[];
      readonly targetTurnId: string;
      readonly createdAt: string;
      readonly heldAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    /** Moves the newest queued turn into durable held-steer state. */
    readonly holdNewestPendingToSteer: (request: {
      readonly sessionId: string;
      readonly targetTurnId: string;
      readonly heldAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    /** Promotes a held steer to dispatching once the adapter can accept it. */
    readonly activateHeldSteer: (request: {
      readonly sessionId: string;
      readonly intentId: string;
      readonly targetTurnId: string;
      readonly promotedAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    /** Releases a held steer without losing whether it was explicit or queued. */
    readonly releaseHeldSteer: (request: {
      readonly sessionId: string;
      readonly intentId: string;
      readonly targetTurnId: string;
      readonly releasedAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    readonly listPending: (sessionId: string) => Promise<readonly UserIntentRecord[]>;
    readonly listHeld: (sessionId: string) => Promise<readonly UserIntentRecord[]>;
    readonly listDispatching: (sessionId: string) => Promise<readonly UserIntentRecord[]>;
    readonly listUnresolved: (sessionId: string) => Promise<readonly UserIntentRecord[]>;
    /** What a client sent goes first, whenever it came. */
    readonly claimOldestPending: (request: {
      readonly sessionId: string;
      readonly targetTurnId: string;
      readonly claimedAt: string;
      readonly onlyFromClients?: boolean;
    }) => Promise<UserIntentRecord | undefined>;
    readonly promoteNewestPendingToSteer: (request: {
      readonly sessionId: string;
      readonly targetTurnId: string;
      readonly promotedAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    readonly withdraw: (request: {
      readonly sessionId: string;
      readonly intentId: string;
      readonly withdrawnAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    /**
     * Withdraws an explicit steer only when the caller has positive evidence
     * that it was not consumed. The steer never passes through pending state.
     */
    readonly withdrawUnconsumedSteerDispatch: (request: {
      readonly sessionId: string;
      readonly intentId: string;
      readonly targetTurnId: string;
      readonly withdrawnAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    readonly markDelivered: (request: {
      readonly sessionId: string;
      readonly intentId: string;
      readonly targetTurnId: string;
      readonly deliveredAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    readonly recordSteerDelivery: (request: {
      readonly sessionId: string;
      readonly intentId: string;
      readonly targetTurnId: string;
      readonly text: string;
      readonly attachments?: readonly ComposerAttachment[];
      readonly sensitivity: Sensitivity;
      readonly timelineSequence: number;
      readonly deliveredAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    readonly markUnresolved: (request: {
      readonly sessionId: string;
      readonly intentId: string;
      readonly targetTurnId: string;
      readonly unresolvedAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    /** Release only when the caller has positive evidence that no delivery occurred. */
    readonly releaseUnconsumedDispatch: (request: {
      readonly sessionId: string;
      readonly intentId: string;
      readonly releasedAt: string;
    }) => Promise<UserIntentRecord | undefined>;
    readonly recoverDispatching: (request: {
      readonly sessionId: string;
      /** A turn that goes on. What it took from the queue stays its own. */
      readonly continuedTurnId?: string;
      readonly recoveredAt: string;
    }) => Promise<{
      readonly released: number;
      readonly delivered: number;
      readonly unresolved: number;
    }>;
  };
  readonly toolCalls: {
    readonly get: (toolCallId: string) => Promise<ToolCallRecord | undefined>;
    readonly put: (record: ToolCallRecord) => Promise<DatabaseRowRef>;
    readonly listForSession: (sessionId: string) => Promise<readonly ToolCallRecord[]>;
    readonly listForTurn: (sessionId: string, turnId: string) => Promise<readonly ToolCallRecord[]>;
    /** The calls that the model itself made in the session's turns, without what they called in turn. */
    readonly listDirectForSession: (sessionId: string) => Promise<readonly ToolCallRecord[]>;
    readonly listForExecution: (executionId: string) => Promise<readonly ToolCallRecord[]>;
    readonly interruptRunningForTurn: (turnId: string, interruptedAt: string) => Promise<number>;
  };
  readonly actionReviews: {
    readonly record: (record: Omit<ActionReviewRecord, "userDecision">) => Promise<void>;
    /** Records what became of a flagged action. The first decision stays. */
    readonly decide: (reviewId: string, decision: ActionReviewDecision) => Promise<void>;
    readonly listForSession: (sessionId: string) => Promise<readonly ActionReviewRecord[]>;
    /** The latest review of one call. */
    readonly findForCall: (callId: string) => Promise<ActionReviewRecord | undefined>;
    /** What the user denied last in a session, newest first, with the reasons they gave. */
    readonly listDenied: (sessionId: string, limit: number) => Promise<readonly ActionReviewRecord[]>;
    /** Deletes the reviews that are past their time. */
    readonly deleteExpired: (now: string) => Promise<void>;
    /** Cancels the flagged actions whose turn ended with the process that ran it. */
    readonly cancelWaiting: (cancelledAt: string) => Promise<void>;
  };
  readonly triggers: {
    readonly listRuns: () => Promise<readonly TriggerRunRecord[]>;
    /** The runs and skips of one trigger, newest first. */
    readonly listHistory: (name: string, limit: number) => Promise<readonly TriggerHistoryRecord[]>;
    /** Whether a trigger's scheduled time has a run, a skip, or an inbox item. */
    readonly isHandled: (due: {
      readonly name: string;
      readonly scheduledAt: string;
      readonly intentId: string;
    }) => Promise<boolean>;
    /**
     * Whether a delivery to a webhook started a run that was not taken back. With a time, only a run
     * recorded for that time counts, which is how a webhook that waits until a time records its delivery.
     */
    readonly hadDelivery: (name: string, scheduledAt?: string) => Promise<boolean>;
    /** Records the run of one inbox item. Again it changes nothing. */
    readonly recordFire: (fire: {
      readonly name: string;
      readonly startedBy: TriggerHistoryRecord["startedBy"];
      readonly scheduledAt: string;
      readonly intentId: string;
      readonly sessionId: string;
      readonly firedAt: string;
    }) => Promise<void>;
    readonly recordSkip: (skip: {
      readonly name: string;
      readonly startedBy: TriggerHistoryRecord["startedBy"];
      readonly scheduledAt: string;
      readonly reason: string;
    }) => Promise<void>;
    /** The item of a run was taken back before its turn began. */
    readonly recordTakenBack: (run: {
      readonly intentId: string;
      readonly at: string;
      readonly reason: string;
    }) => Promise<void>;
    /** Resolves to false when the item is of no recorded run. */
    readonly recordResult: (result: {
      readonly intentId: string;
      readonly turnId?: string;
      readonly result: "completed" | "failed";
      readonly detail?: string;
      readonly finishedAt: string;
    }) => Promise<boolean>;
    /** Work that followed from a run of that turn, else from the last run in the session, ended and says more than the run's own turn. */
    readonly recordLaterResult: (result: {
      readonly sessionId: string;
      readonly trigger: string;
      readonly turnId: string;
      readonly result: "completed" | "failed";
      readonly detail: string;
      readonly finishedAt: string;
    }) => Promise<void>;
    /** Everything that is recorded under one name, and the sessions it started, goes to another. */
    readonly rename: (from: string, to: string) => Promise<void>;
    /** Forgets runs from before a time, but not the last ones, for each way to start one, of the triggers to keep. */
    readonly deleteRuns: (request: {
      readonly before: string;
      readonly keep: readonly string[];
    }) => Promise<void>;
    readonly recordRefusal: (refusal: Omit<WebhookRefusalRecord, "count">) => Promise<void>;
    /** Newest first. */
    readonly listRefusals: () => Promise<readonly WebhookRefusalRecord[]>;
    /** The queued and running items that triggers put in any session, oldest first. */
    readonly listOpenItems: () => Promise<
      readonly {
        readonly intentId: string;
        readonly sessionId: string;
        readonly status: "pending" | "dispatching";
      }[]
    >;
    /** The session a trigger keeps under a name in one project. */
    readonly findSession: (session: {
      readonly trigger: string;
      readonly name: string;
      readonly projectRoot?: string;
    }) => Promise<string | undefined>;
    /** Why a delivery of this trigger would not be recorded now, if that is so. */
    readonly checkDelivery: (delivery: {
      readonly trigger: string;
      readonly deliveryId: string;
      readonly maxWaiting: number;
    }) => Promise<"repeated" | "full" | undefined>;
    /** Records a delivery, or why not. Without a body it is recorded as skipped. */
    readonly recordDelivery: (delivery: {
      readonly trigger: string;
      readonly deliveryId: string;
      readonly receivedAt: string;
      readonly intentId: string;
      readonly body?: ArtifactFileRef;
      readonly maxWaiting: number;
    }) => Promise<"repeated" | "full" | undefined>;
    /** The deliveries that still need an inbox item, oldest first. */
    readonly listReceivedDeliveries: () => Promise<readonly ReceivedDeliveryRecord[]>;
    readonly settleDelivery: (intentId: string, state: "admitted" | "skipped") => Promise<void>;
    /** Forgets settled deliveries that came before a time. */
    readonly deleteDeliveries: (before: string) => Promise<void>;
    readonly listUnread: () => Promise<readonly UnreadResultRecord[]>;
    readonly putUnread: (result: Omit<UnreadResultRecord, "sessionTitle">) => Promise<void>;
    /**
     * Clears what one session has, or without one, what triggers that could not open a session left:
     * the named one, or all of them. Resolves to whether there was something to clear.
     */
    readonly clearUnread: (of: {
      readonly sessionId?: string;
      readonly trigger?: string;
    }) => Promise<boolean>;
    readonly getPause: () => Promise<{ readonly reason: string; readonly at: string } | undefined>;
    readonly pause: (pause: { readonly reason: string; readonly at: string }) => Promise<void>;
    readonly resume: () => Promise<void>;
    /** What was spent since a time, as far as it is still kept. */
    readonly getSpend: (
      since: string,
    ) => Promise<{ readonly dollars: number; readonly unpricedTokens: number }>;
    /** Adds one model call and forgets everything before `since`. */
    readonly recordSpend: (spend: {
      readonly dollars: number;
      readonly unpricedTokens: number;
      readonly at: string;
      readonly since: string;
    }) => Promise<void>;
  };
  readonly reflection: {
    /** Nothing before the home got its reflection trigger. */
    readonly get: () => Promise<
      | {
          readonly seededAt: string;
          /** The sequence of the last turn that a completed pass covered. 0 is before every turn. */
          readonly covered: number;
          readonly lastPass?: {
            readonly turnId: string;
            readonly turns: number;
            readonly finishedAt: string;
          };
        }
      | undefined
    >;
    /**
     * Marks the trigger as written. Reflection starts after the turns that had settled by then, and
     * before the first one that reflection after each turn was still to learn from.
     */
    readonly seed: (seededAt: string) => Promise<void>;
  };
  readonly turnReads: {
    /** Settled turns in the order they settled. */
    readonly list: (window: TurnWindow & { readonly limit: number }) => Promise<readonly SettledTurnRecord[]>;
    readonly count: (window: TurnWindow) => Promise<number>;
    readonly turnAt: (sequence: number) => Promise<SettledTurnRecord | undefined>;
    readonly sequenceOf: (turnId: string) => Promise<number | undefined>;
    /** The turn before this one in its session. */
    readonly previousTurn: (turn: SettledTurnRecord) => Promise<SettledTurnRecord | undefined>;
    /** The sequence of the last turn that had settled before a time. 0 is before every turn. */
    readonly lastBefore: (time: string) => Promise<number>;
    /**
     * The completed calls of one tool in the turns that a trigger started and that settled after a
     * turn. No dry runs.
     */
    readonly listRunCalls: (query: {
      readonly trigger: string;
      readonly tool: string;
      readonly after?: number;
    }) => Promise<readonly ToolCallRecord[]>;
    /** Where the next run of a trigger reads on. Nothing before the first one that read. */
    readonly readTo: (trigger: string, project?: string) => Promise<number | undefined>;
    /** Where the first run of a trigger starts. It stays until a run completes, also over failed ones. */
    readonly startAt: (trigger: string, project: string | undefined, readTo: number) => Promise<void>;
    /** Moves that place forward. It never goes back. */
    readonly complete: (read: {
      readonly trigger: string;
      readonly project?: string | undefined;
      readonly readTo: number;
      readonly turnId: string;
      readonly turns: number;
      readonly finishedAt: string;
    }) => Promise<void>;
    /** Deletes the places of triggers that are gone. */
    readonly forget: (keep: readonly string[]) => Promise<void>;
  };
  readonly codeExecutions: {
    readonly get: (executionId: string) => Promise<CodeExecutionRecord | undefined>;
    readonly put: (record: CodeExecutionRecord) => Promise<void>;
    readonly listForSession: (sessionId: string) => Promise<readonly CodeExecutionRecord[]>;
    readonly interruptRunning: (interruptedAt: string) => Promise<number>;
  };
  readonly modelCalls: {
    readonly get: (modelCallId: string) => Promise<ModelCallRecord | undefined>;
    readonly put: (record: ModelCallRecord) => Promise<void>;
    readonly listForExecution: (executionId: string) => Promise<readonly ModelCallRecord[]>;
    readonly listForSession: (sessionId: string) => Promise<readonly ModelCallRecord[]>;
    readonly interruptRunning: (interruptedAt: string) => Promise<number>;
  };
  readonly subAgents: {
    readonly admit: (request: {
      readonly agent: SubAgentRecord;
      readonly task: SubAgentTaskRecord;
      readonly message: AgentMailboxMessageRecord;
      readonly childSession: SessionRecord;
    }) => Promise<void>;
    readonly get: (agentId: string) => Promise<SubAgentRecord | undefined>;
    readonly listForProject: (projectId: string) => Promise<readonly SubAgentRecord[]>;
    readonly put: (record: SubAgentRecord) => Promise<void>;
    readonly getTask: (taskId: string) => Promise<SubAgentTaskRecord | undefined>;
    readonly listTasks: (agentId: string) => Promise<readonly SubAgentTaskRecord[]>;
    /** The tasks of every agent that wait or run, those that run first. */
    readonly listUnfinishedTasks: () => Promise<readonly SubAgentTaskRecord[]>;
    readonly putTask: (record: SubAgentTaskRecord) => Promise<void>;
    /**
     * Ends a task: what it kept to go on after a crash is deleted, what it read counts as delivered,
     * and the notice for who asked for it is accepted, all at once. Returns the notice.
     */
    readonly settleTask: (settlement: {
      readonly task: SubAgentTaskRecord;
      readonly settledAt: string;
      readonly notice?: Omit<AgentMailboxMessageRecord, "sequence">;
    }) => Promise<AgentMailboxMessageRecord | undefined>;
    readonly claimTask: (taskId: string, startedAt: string) => Promise<SubAgentTaskRecord | undefined>;
    readonly appendMessage: (
      record: Omit<AgentMailboxMessageRecord, "sequence">,
    ) => Promise<AgentMailboxMessageRecord>;
    readonly admitMessageTask: (request: {
      readonly message: Omit<AgentMailboxMessageRecord, "sequence">;
      readonly task: SubAgentTaskRecord;
    }) => Promise<AgentMailboxMessageRecord>;
    /**
     * Start a follow-up task for a subagent message whose addressed task settled before consuming
     * it. The message keeps its original task, triggers the new task, and returns to `accepted`.
     */
    readonly admitMissedMessageTask: (request: {
      readonly messageId: string;
      readonly task: SubAgentTaskRecord;
    }) => Promise<AgentMailboxMessageRecord>;
    readonly getMessage: (messageId: string) => Promise<AgentMailboxMessageRecord | undefined>;
    readonly listMessages: (agentId: string) => Promise<readonly AgentMailboxMessageRecord[]>;
    readonly listAcceptedMessagesForRecipient: (
      recipient: AgentAddress,
    ) => Promise<readonly AgentMailboxMessageRecord[]>;
    /** The messages to any recipient that nobody has taken yet, oldest first. */
    readonly listWaitingMessages: () => Promise<readonly AgentMailboxMessageRecord[]>;
    readonly putMessage: (record: AgentMailboxMessageRecord) => Promise<void>;
    /**
     * Atomically record claimed foreground mailbox messages as one message of the session, with every
     * mailbox delivery. A running turn that consumed them has it at that place in its timeline.
     * Without a turn, it stands in the conversation by itself and the next turn reads it there.
     */
    readonly recordForegroundReminder: (request: {
      readonly sessionId: string;
      readonly consumedBy?: { readonly turnId: string; readonly timelineSequence: number };
      readonly messageIds: readonly string[];
      readonly content: string;
      readonly deliveredAt: string;
    }) => Promise<void>;
    readonly appendTimeline: (record: SubAgentTimelineRecord) => Promise<void>;
    readonly listTimeline: (taskId: string) => Promise<readonly SubAgentTimelineRecord[]>;
    readonly putModelCall: (record: SubAgentModelCallRecord) => Promise<void>;
    readonly listModelCalls: (taskId: string) => Promise<readonly SubAgentModelCallRecord[]>;
    /** Puts in order what a process that ended left. Its unfinished tasks stay as they are. */
    readonly recoverInterrupted: (interruptedAt: string) => Promise<void>;
  };
  readonly workflows: {
    readonly getRun: (runId: string) => Promise<WorkflowRunRecord | undefined>;
    readonly putRun: (record: WorkflowRunRecord) => Promise<void>;
    readonly claimPausedRun: (
      runId: string,
      sessionId: string,
      projectId: string,
      claimedAt: string,
    ) => Promise<WorkflowRunRecord | undefined>;
    readonly listRunsForSession: (sessionId: string) => Promise<readonly WorkflowRunRecord[]>;
    readonly putPhase: (record: WorkflowPhaseRunRecord) => Promise<void>;
    readonly listPhases: (runId: string) => Promise<readonly WorkflowPhaseRunRecord[]>;
    /**
     * Pins the first digest a run reads for a session view and returns the pinned digest. A later
     * read that returns a different digest has seen changed content.
     */
    readonly pinSessionView: (pin: {
      readonly runId: string;
      readonly sessionId: string;
      readonly includePrivate: boolean;
      readonly digest: string;
      readonly pinnedAt: string;
    }) => Promise<string>;
    readonly interruptRunning: (interruptedAt: string) => Promise<{
      readonly runs: number;
      readonly phases: number;
    }>;
  };
  /** What makes a workflow run go on without a turn. The run itself is in `workflows`. */
  readonly detachedRuns: {
    readonly get: (runId: string) => Promise<DetachedRunRecord | undefined>;
    /** Lets a run go on by itself from now on. */
    readonly detach: (runId: string, prompt?: string) => Promise<void>;
    /** Lets a stopped run go on. False when it was not stopped. */
    readonly resume: (runId: string, correction: JsonValue | undefined, at: string) => Promise<boolean>;
    /** Keeps a run that failed from going on, with the reason, until it is resumed. */
    readonly stop: (runId: string, error: string) => Promise<void>;
    /** The run is over, and there is nothing more to say about it. */
    readonly told: (runId: string) => Promise<void>;
    readonly phaseStarted: (runId: string) => Promise<void>;
    readonly phaseCompleted: (runId: string) => Promise<void>;
    /** Completes the running phase, and lets the run wait. It becomes detached if it was not. */
    readonly wait: (request: {
      readonly runId: string;
      readonly phaseIndex: number;
      readonly value: JsonValue;
      readonly wait: RunWait;
      readonly at: string;
    }) => Promise<void>;
    /** Makes the runs ready whose time or signal came. */
    readonly wakeDue: (now: string) => Promise<void>;
    /** The runs whose end their session does not have yet, the one that waited longest first. */
    readonly listOpen: () => Promise<readonly DetachedRunRecord[]>;
    /** Keeps a signal until a phase waits for it. */
    readonly signal: (signal: {
      readonly runId: string;
      readonly name: string;
      readonly signalId: string;
      readonly value: JsonValue;
      readonly receivedAt: string;
    }) => Promise<"accepted" | "repeated" | "over" | "full" | "unknown">;
  };
  /** The owners of the surfaces and the one queue of messages for them. */
  readonly surfaces: {
    readonly owner: (surface: string) => Promise<string | undefined>;
    /**
     * Says which account is the user, or with null that none is. Every message that still waits there
     * fails, because it was for the owner before, and no place that the owner before established is
     * used again. False when nothing changed.
     */
    readonly setOwner: (change: {
      readonly surface: string;
      readonly owner: string | null;
      readonly at: string;
    }) => Promise<boolean>;
    /**
     * Queues a message for the owner of now. One with the id or the request of an earlier one is not
     * queued again, and `created` is false then. Without a conversation it goes where this owner last
     * saw or wrote to its session there. `owner` is the account whose message it answers: when that is
     * not the owner any more, or when there is no owner, it is stored as failed and never sent.
     */
    readonly enqueue: (message: {
      readonly messageId: string;
      readonly surface: string;
      readonly sessionId: string;
      readonly turnId?: string;
      readonly conversation?: string;
      readonly owner?: string;
      readonly text: string;
      readonly requestId?: string;
      readonly createdAt: string;
    }) => Promise<{ readonly message: SurfaceMessageRecord; readonly created: boolean }>;
    readonly get: (messageId: string) => Promise<SurfaceMessageRecord | undefined>;
    /** Those that wait, oldest first. */
    readonly waiting: (surface: string) => Promise<readonly SurfaceMessageRecord[]>;
    /** Records what became of a message that waits. Any other message stays as it is. */
    readonly settle: (settlement: {
      readonly messageId: string;
      readonly result:
        | {
            readonly status: "delivered";
            readonly conversation: string;
            /** Every part it was shown as, at least one. */
            readonly platformIds: readonly string[];
          }
        | { readonly status: "failed"; readonly error: string };
      readonly at: string;
    }) => Promise<SurfaceMessageRecord | undefined>;
    /** Fails the messages that wait and ask about this request, or about any request without one. */
    readonly closeRequests: (request: {
      readonly requestId?: string;
      readonly error: string;
      readonly at: string;
    }) => Promise<void>;
    /**
     * The session that a message from the owner of a surface is for: the one that sent the message it
     * answers, else the one that last sent or received something in its conversation. A deleted
     * session is none, and so is what an owner before sent or wrote.
     */
    readonly sessionFor: (place: {
      readonly surface: string;
      readonly conversation: string;
      readonly replyTo?: string;
    }) => Promise<string | undefined>;
    /** Where an inbox item came from, when it came from a surface. */
    readonly item: (intentId: string) => Promise<SurfaceItemRecord | undefined>;
    /** The items from surfaces that started a turn which has ended, and whose answer was not queued. */
    readonly unanswered: () => Promise<readonly SurfaceItemRecord[]>;
    /**
     * The items from surfaces that no turn has taken yet, oldest first. `behindOthers` says that a
     * message from a terminal waits in the same session.
     */
    readonly waitingItems: () => Promise<
      readonly (SurfaceItemRecord & { readonly text: string; readonly behindOthers: boolean })[]
    >;
  };
  readonly outcomes: {
    readonly get: (outcomeId: string) => Promise<OutcomeRecord | undefined>;
    readonly put: (record: OutcomeRecord) => Promise<void>;
    readonly listForSession: (sessionId: string) => Promise<readonly OutcomeRecord[]>;
  };
  readonly searchConfiguration: {
    readonly get: () => Promise<SearchConfiguration>;
    readonly put: (configuration: SearchConfiguration) => Promise<DatabaseRowRef>;
  };
}

export type CanonicalSearchSource =
  | {
      readonly kind: "database_row";
      readonly table: "sessions" | "messages" | "tool_calls" | "outcomes";
      readonly rowId: string;
      readonly field: string;
    }
  | {
      readonly kind: "file_revision";
      readonly revisionId: string;
      readonly field: "bytes";
    };

export interface SearchDocument {
  readonly documentId: string;
  readonly source: CanonicalSearchSource;
  readonly sessionId?: string;
  readonly sensitivity: Sensitivity;
  readonly occurredAt: string;
  readonly body: string;
}

export interface SearchCandidate extends SearchDocument {
  /** BM25 relevance for this query. Higher is better; it is not comparable across queries. */
  readonly score: number;
  /** Where the first match starts in body. */
  readonly matchOffset: number;
}

export type SearchSessionScope =
  | { readonly kind: "exact"; readonly sessionId: string }
  | { readonly kind: "previous"; readonly currentSessionId: string };

export type SearchSourceScope = "session_or_outcome" | "message" | "tool_output";

export interface SearchIndexPort {
  readonly clear: () => Promise<void>;
  readonly rebuildDocuments: () => Promise<readonly SearchDocument[]>;
  readonly listDocuments: (options?: {
    readonly includePrivate?: boolean;
    readonly includeSecret?: boolean;
  }) => Promise<readonly SearchDocument[]>;
  readonly lexicalCandidates: (request: {
    readonly query: string;
    readonly limit: number;
    readonly sessionScope?: SearchSessionScope;
    readonly sourceScope?: SearchSourceScope;
    /** Inclusive lower bound on occurredAt, as an ISO-8601 UTC timestamp. */
    readonly occurredAfter?: string;
    /** Exclusive upper bound on occurredAt, as an ISO-8601 UTC timestamp. */
    readonly occurredBefore?: string;
    readonly includePrivate: boolean;
  }) => Promise<readonly SearchCandidate[]>;
  readonly openCanonicalSource: (source: CanonicalSearchSource) => Promise<string | undefined>;
}

export interface IntegrityReport {
  readonly databaseIntegrity: "ok" | string;
  readonly missingFiles: readonly string[];
  readonly orphanFiles: readonly string[];
}

export interface BackupReport {
  readonly backupRoot: string;
  readonly copiedFiles: number;
  readonly missingFiles: readonly string[];
  readonly manifestPath: string;
}

export interface RestoreReport {
  readonly targetRoot: string;
  readonly restoredFiles: number;
  readonly missingFiles: readonly string[];
}

export interface NoesisWorkspaceStore extends WorkspaceStore {
  readonly paths: WorkspacePaths;
  readonly operational: OperationalRepositories;
  readonly capabilities: CapabilityLifecycleStore;
  readonly search: SearchIndexPort;
  readonly recordDirectEdit: (
    workingPath: string,
    actor: ActorRef,
    reason?: string,
  ) => Promise<FileRevisionRef>;
  readonly inspectIntegrity: () => Promise<IntegrityReport>;
  readonly backup: (backupRoot: string) => Promise<BackupReport>;
  /** From now on nothing is recorded, as if the process had died. Reads and `close` still work. */
  readonly freeze: () => void;
  readonly close: () => void;
  readonly unsafeDatabasePathForTesting: string;
  readonly getArtifactMetadata: (artifactId: string) => Promise<ArtifactFileRef | undefined>;
}

export interface CapabilityLifecyclePageCursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface CapabilityLifecyclePage<Value> {
  readonly items: readonly Value[];
  readonly nextCursor?: CapabilityLifecyclePageCursor;
}

export interface CapabilityLifecycleCounts {
  readonly revisions: number;
  readonly feedback: number;
  readonly gates: number;
}

export interface CapabilityLifecycleStore {
  /** Replaces the name, description, and applicability, e.g. when a restore selects an older file. */
  readonly updateDefinition: (definition: import("@noesis/domain").CapabilityDefinition) => Promise<void>;
  /** Records judged outcomes. A revision keeps only its first judgment for each turn. */
  readonly recordOutcomes: (
    outcomes: readonly import("@noesis/domain").CapabilityOutcome[],
  ) => Promise<readonly import("@noesis/domain").CapabilityOutcome[]>;
  /** Records that a turn's model was given these revisions in full. A second time changes nothing. */
  readonly recordLoads: (loads: {
    readonly turnId: string;
    readonly capabilityRevisionIds: readonly string[];
    readonly loadedAt: string;
  }) => Promise<void>;
  /** In how many turns each Capability was loaded, over all its revisions, and when last. Without the turns of passes. */
  readonly loadCounts: () => Promise<
    ReadonlyMap<string, { readonly turns: number; readonly lastAt: string }>
  >;
  /** The revisions that were loaded into one turn. */
  readonly listTurnLoads: (
    turnId: string,
  ) => Promise<readonly { readonly capabilityId: string; readonly capabilityRevisionId: string }[]>;
  /** The Capabilities with a revision whose evidence cites this turn. */
  readonly listLearnedFromTurn: (turnId: string) => Promise<readonly string[]>;
  /** The current revisions that were published since then, oldest first. */
  readonly listPublishedSince: (
    since: string,
  ) => Promise<readonly import("@noesis/domain").CapabilityBinding[]>;
  /** The outcomes that were judged for one turn. */
  readonly listTurnOutcomes: (
    turnId: string,
  ) => Promise<readonly import("@noesis/domain").CapabilityOutcome[]>;
  /** Helped, hurt, and unclear counts for each requested revision. */
  readonly trackRecords: (
    capabilityRevisionIds: readonly string[],
  ) => Promise<ReadonlyMap<string, import("@noesis/domain").CapabilityTrackRecord>>;
  /**
   * Judged outcome counts for one Capability across all its revisions, optionally since a time,
   * and when its first judged outcome happened.
   */
  readonly outcomeCounts: (
    capabilityId: string,
    since?: string,
  ) => Promise<{
    readonly helped: number;
    readonly hurt: number;
    readonly unclear: number;
    readonly firstAt?: string;
  }>;
  /** The newest judged outcomes for one Capability, across its revisions. */
  readonly listOutcomes: (
    capabilityId: string,
    limit: number,
  ) => Promise<readonly import("@noesis/domain").CapabilityOutcome[]>;
  readonly create: (request: {
    readonly definition: import("@noesis/domain").CapabilityDefinition;
    readonly revision: import("@noesis/domain").CapabilityLifecycleRevision;
    readonly binding: Omit<import("@noesis/domain").CapabilityBinding, "revisionNumber" | "updatedAt">;
    readonly gate?: import("@noesis/domain").CapabilityGateRequest;
  }) => Promise<import("@noesis/domain").CapabilityBinding>;
  readonly getDefinition: (
    capabilityId: string,
  ) => Promise<import("@noesis/domain").CapabilityDefinition | undefined>;
  readonly listDefinitions: () => Promise<readonly import("@noesis/domain").CapabilityDefinition[]>;
  readonly getDefinitions: (
    capabilityIds: readonly string[],
  ) => Promise<readonly import("@noesis/domain").CapabilityDefinition[]>;
  readonly getRevision: (
    reference: import("@noesis/domain").CapabilityRevisionRef,
  ) => Promise<import("@noesis/domain").CapabilityLifecycleRevision | undefined>;
  readonly getRevisionById: (
    capabilityId: string,
    capabilityRevisionId: string,
  ) => Promise<import("@noesis/domain").CapabilityLifecycleRevision | undefined>;
  readonly listRevisions: (
    capabilityId: string,
    request?: { readonly limit: number },
  ) => Promise<readonly import("@noesis/domain").CapabilityLifecycleRevision[]>;
  readonly listRevisionPage: (request: {
    readonly capabilityId: string;
    readonly after?: CapabilityLifecyclePageCursor;
    readonly limit: number;
  }) => Promise<CapabilityLifecyclePage<import("@noesis/domain").CapabilityLifecycleRevision>>;
  readonly addRevision: (
    revision: import("@noesis/domain").CapabilityLifecycleRevision,
  ) => Promise<import("@noesis/domain").CapabilityLifecycleRevision>;
  readonly getBinding: (
    capabilityId: string,
  ) => Promise<import("@noesis/domain").CapabilityBinding | undefined>;
  readonly getBindings: (
    capabilityIds: readonly string[],
  ) => Promise<readonly import("@noesis/domain").CapabilityBinding[]>;
  readonly listBindings: (request?: {
    readonly project: import("@noesis/domain").ProjectRef;
    readonly sessionId: string;
    readonly limit: number;
  }) => Promise<readonly import("@noesis/domain").CapabilityBinding[]>;
  readonly listEligibleBindings: (request: {
    readonly project: import("@noesis/domain").ProjectRef;
    readonly sessionId: string;
  }) => Promise<readonly import("@noesis/domain").CapabilityBinding[]>;
  readonly updateBinding: (request: {
    readonly capabilityId: string;
    readonly expectedRevisionNumber: number;
    readonly revision?: import("@noesis/domain").CapabilityRevisionRef;
    readonly scope?: import("@noesis/domain").CapabilityScope;
    readonly activationMode?: import("@noesis/domain").CapabilityActivationMode;
    readonly state?: import("@noesis/domain").CapabilityBindingState;
  }) => Promise<
    | { readonly status: "updated"; readonly binding: import("@noesis/domain").CapabilityBinding }
    | { readonly status: "stale"; readonly binding: import("@noesis/domain").CapabilityBinding }
  >;
  readonly updateBindingWithFeedback: (request: {
    readonly capabilityId: string;
    readonly expectedRevisionNumber: number;
    readonly revision?: import("@noesis/domain").CapabilityRevisionRef;
    readonly scope?: import("@noesis/domain").CapabilityScope;
    readonly activationMode?: import("@noesis/domain").CapabilityActivationMode;
    readonly state?: import("@noesis/domain").CapabilityBindingState;
    readonly feedback: import("@noesis/domain").CapabilityFeedback;
  }) => Promise<
    | { readonly status: "updated"; readonly binding: import("@noesis/domain").CapabilityBinding }
    | { readonly status: "stale"; readonly binding: import("@noesis/domain").CapabilityBinding }
  >;
  readonly addFeedback: (
    feedback: import("@noesis/domain").CapabilityFeedback,
  ) => Promise<import("@noesis/domain").CapabilityFeedback>;
  readonly listFeedback: (
    capabilityId: string,
    request?: { readonly limit: number },
  ) => Promise<readonly import("@noesis/domain").CapabilityFeedback[]>;
  readonly listFeedbackPage: (request: {
    readonly capabilityId: string;
    readonly after?: CapabilityLifecyclePageCursor;
    readonly limit: number;
  }) => Promise<CapabilityLifecyclePage<import("@noesis/domain").CapabilityFeedback>>;
  readonly stageGatedRevision: (request: {
    readonly revision: import("@noesis/domain").CapabilityLifecycleRevision;
    readonly feedback?: import("@noesis/domain").CapabilityFeedback;
    readonly gate: import("@noesis/domain").CapabilityGateRequest;
    readonly supersedeGateRequestId?: string;
  }) => Promise<
    | {
        readonly status: "staged";
        readonly gate: import("@noesis/domain").CapabilityGateRequest;
      }
    | {
        readonly status: "stale";
        readonly binding: import("@noesis/domain").CapabilityBinding;
      }
  >;
  readonly applyRevision: (request: {
    readonly revision: import("@noesis/domain").CapabilityLifecycleRevision;
    /** Replaces the name, description, and applicability in the same transaction as the binding. */
    readonly definition?: import("@noesis/domain").CapabilityDefinition;
    readonly feedback: import("@noesis/domain").CapabilityFeedback;
    readonly expectedBindingRevision: number;
    readonly scope: import("@noesis/domain").CapabilityScope;
    readonly activationMode: import("@noesis/domain").CapabilityActivationMode;
  }) => Promise<
    | { readonly status: "updated"; readonly binding: import("@noesis/domain").CapabilityBinding }
    | { readonly status: "stale"; readonly binding: import("@noesis/domain").CapabilityBinding }
  >;
  readonly createGate: (
    request: import("@noesis/domain").CapabilityGateRequest,
  ) => Promise<import("@noesis/domain").CapabilityGateRequest>;
  readonly getGate: (
    gateRequestId: string,
  ) => Promise<import("@noesis/domain").CapabilityGateRequest | undefined>;
  readonly listPendingGates: (request?: {
    readonly project: import("@noesis/domain").ProjectRef;
    readonly sessionId: string;
    readonly limit: number;
  }) => Promise<readonly import("@noesis/domain").CapabilityGateRequest[]>;
  readonly listGates: (
    capabilityId: string,
  ) => Promise<readonly import("@noesis/domain").CapabilityGateRequest[]>;
  readonly listGatePage: (request: {
    readonly capabilityId: string;
    readonly after?: CapabilityLifecyclePageCursor;
    readonly limit: number;
  }) => Promise<CapabilityLifecyclePage<import("@noesis/domain").CapabilityGateRequest>>;
  readonly countLifecycle: (capabilityId: string) => Promise<CapabilityLifecycleCounts>;
  readonly decideGate: (request: {
    readonly gateRequestId: string;
    readonly decision: "approve" | "deny";
  }) => Promise<
    | {
        readonly status: "updated";
        readonly gate: import("@noesis/domain").CapabilityGateRequest;
        readonly binding: import("@noesis/domain").CapabilityBinding;
      }
    | {
        readonly status: "stale";
        readonly gate: import("@noesis/domain").CapabilityGateRequest;
        readonly binding: import("@noesis/domain").CapabilityBinding;
      }
  >;
  readonly settleGate: (request: {
    readonly gateRequestId: string;
    readonly status: "denied" | "superseded";
    readonly instruction?: string;
  }) => Promise<import("@noesis/domain").CapabilityGateRequest>;
}
