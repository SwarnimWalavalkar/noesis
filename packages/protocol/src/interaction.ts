import type { AgentRuntimeEvent, AgentThinkingLevel } from "@noesis/agent-types";
import type { ComposerAttachment, ComposerDraftAttachment } from "@noesis/domain";

export type InteractionCommand =
  | {
      readonly type: "submit";
      readonly text: string;
      readonly attachments?: readonly ComposerDraftAttachment[];
    }
  | {
      readonly type: "enqueue";
      readonly text: string;
      readonly attachments?: readonly ComposerDraftAttachment[];
    }
  | {
      readonly type: "reroute-pending";
      readonly sourceSessionId: string;
      readonly intentIds: readonly string[];
    }
  | {
      readonly type: "steer";
      readonly text?: string;
      readonly attachments?: readonly ComposerDraftAttachment[];
    }
  | {
      readonly type: "restore-newest";
    }
  | {
      readonly type: "resume-queue";
    }
  | {
      readonly type: "pause-queue";
    }
  | {
      readonly type: "interrupt";
      readonly turnId: string;
    };

export interface InteractionPendingIntent {
  readonly intentId: string;
  readonly text: string;
  readonly attachments?: readonly ComposerAttachment[];
  readonly mode: "turn" | "steer";
  readonly status: "pending" | "held" | "dispatching";
  readonly createdAt: string;
}

export interface InteractionActiveTurn {
  readonly intentId: string;
  readonly turnId: string;
  readonly text: string;
  readonly attachments?: readonly ComposerAttachment[];
  readonly mode: "turn" | "steer";
  /** Present when the turn was woken by collaboration reminders rather than a user intent. */
  readonly origin?: "collaboration";
}

export interface InteractionSnapshot {
  readonly sessionId: string;
  readonly phase: "idle" | "running" | "interrupting";
  /** Nothing in the queue starts. */
  readonly queuePaused: boolean;
  /** Set when only a running operation holds the queue, so it goes on by itself. */
  readonly queueHeld?: boolean;
  readonly active?: InteractionActiveTurn;
  readonly pending: readonly InteractionPendingIntent[];
}

export type TurnInteractionEvent =
  | {
      readonly type: "state";
      readonly snapshot: InteractionSnapshot;
    }
  | {
      readonly type: "turn-started";
      readonly sessionId: string;
      readonly intentId: string;
      readonly turnId: string;
      readonly text: string;
      readonly attachments?: readonly ComposerAttachment[];
      readonly origin?: "collaboration";
    }
  | {
      readonly type: "agent";
      readonly sessionId: string;
      readonly turnId: string;
      readonly event: AgentRuntimeEvent;
    }
  | {
      readonly type: "steer-delivered";
      readonly sessionId: string;
      readonly intentId: string;
      readonly turnId: string;
      readonly text: string;
      readonly attachments?: readonly ComposerAttachment[];
      readonly deliveredAt: string;
    }
  /** Updates from other agents reached the running turn and are recorded in its conversation. */
  | {
      readonly type: "reminder-delivered";
      readonly sessionId: string;
      readonly turnId: string;
      readonly text: string;
    }
  | {
      readonly type: "turn-settled";
      readonly sessionId: string;
      readonly intentId: string;
      readonly turnId: string;
      readonly outcome: "completed" | "aborted" | "failed";
      readonly error?: string;
    }
  | {
      readonly type: "interaction-failed";
      readonly sessionId: string;
      readonly error: string;
    };

export interface InteractionDispatchOptions {
  readonly thinkingLevel?: AgentThinkingLevel;
}

export interface InteractionDispatchResult {
  readonly effect:
    | "queued"
    | "rerouted"
    | "steered"
    | "unresolved"
    | "restored"
    | "resumed"
    | "interrupted"
    | "idle";
  readonly snapshot: InteractionSnapshot;
  readonly intentId?: string;
  readonly restoredText?: string;
  readonly restoredAttachments?: readonly ComposerAttachment[];
}

export type QueueHoldFrame =
  /**
   * From here on no queued message starts a turn. `alreadyPaused` says the queue was paused with
   * messages in it before, so whoever paused it decides when it goes on.
   */
  | { readonly type: "held"; readonly alreadyPaused: boolean }
  /** The hold was refused or its connection was lost. Last frame. */
  | { readonly type: "released"; readonly reason: string };
