import type { AgentThinkingLevel } from "@noesis/agent-types";
import type { ContextSnapshot } from "@noesis/context";
import type { ComposerAttachment, JsonValue, TrailStatus } from "@noesis/domain";

export interface RuntimeTranscriptMessage {
  readonly kind: "message";
  readonly attachments?: readonly ComposerAttachment[];
  readonly messageId: string;
  readonly turnId?: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAt: string;
  /** A runtime-delivered collaboration reminder recorded in the user role for the model. */
  readonly origin?: "collaboration";
}

export interface RuntimeTranscriptReasoning {
  readonly kind: "reasoning";
  readonly reasoningId: string;
  readonly turnId?: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface RuntimeTranscriptAction {
  readonly kind: "action";
  readonly actionId: string;
  /** Monotonic session-local order assigned when the action is first persisted. */
  readonly sequence?: number;
  readonly turnId?: string;
  readonly parentActionId?: string;
  readonly executionId?: string;
  readonly name: string;
  readonly status: "running" | "completed" | "failed" | "denied" | "ambiguous" | "cancelled" | "interrupted";
  readonly input?: JsonValue;
  readonly update?: JsonValue;
  readonly output?: JsonValue;
  readonly startedAt: string;
  readonly completedAt?: string;
}

export type RuntimeTranscriptEntry =
  | RuntimeTranscriptMessage
  | RuntimeTranscriptReasoning
  | RuntimeTranscriptAction;

export interface TrailState {
  readonly trailId: string;
  readonly parentTrailId?: string;
  /** The directory the session works in. Without one it works in the home's own workspace. */
  readonly projectRoot?: string;
  readonly title: string;
  readonly status: TrailStatus;
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: AgentThinkingLevel;
  readonly runtime: string;
  readonly contextSnapshotId?: string;
  readonly context?: ContextSnapshot;
  readonly capabilityVersions: Readonly<Record<string, number>>;
  readonly turns: readonly { readonly input: string; readonly output: string }[];
  /** Set once the title was generated or chosen, rather than left at its default. */
  readonly titled?: boolean;
}

export interface TrailSummary {
  readonly trailId: string;
  readonly parentTrailId?: string;
  readonly projectRoot?: string;
  readonly title: string;
  readonly status: TrailStatus;
  readonly provider: string;
  readonly model: string;
  readonly runtime: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly turnCount: number;
  readonly messageCount: number;
  readonly preview: string;
  readonly titled?: boolean;
}

export interface TrailRecency {
  readonly trailId: string;
  readonly updatedAt: string;
}

/** Newest activity first, with a stable trail-ID tie-break. */
export function compareTrailRecency(left: TrailRecency, right: TrailRecency): number {
  return right.updatedAt.localeCompare(left.updatedAt) || left.trailId.localeCompare(right.trailId);
}

export interface ListTrailsInput {
  /** Only the sessions of the project in this directory on the runtime's machine. */
  readonly directory?: string;
  /** At most this many, up to SESSION_PICKER_LIMIT. */
  readonly limit?: number;
}

/** Maximum number of recent sessions returned for interactive selection. */
export const SESSION_PICKER_LIMIT = 100;

export interface StartTrailInput {
  readonly title: string;
  /**
   * The project to work in: an absolute directory on the runtime's machine. The session keeps it for
   * as long as the directory exists. Without one it works in the home's own workspace.
   */
  readonly directory?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly thinkingLevel?: AgentThinkingLevel;
}

export interface RuntimeAgentDefaults {
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: AgentThinkingLevel;
}
