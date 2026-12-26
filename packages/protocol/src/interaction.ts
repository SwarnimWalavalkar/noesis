import type { AgentRuntimeEvent, AgentThinkingLevel } from "@noesis/agent-types";
import type { ComposerAttachment, ComposerDraftAttachment } from "@noesis/domain";

/** What started a turn, when no person did: updates from other agents, or a trigger's schedule. */
export type TurnOrigin = "collaboration" | "trigger";

export type InteractionCommand =
  | {
      readonly type: "submit";
      /** Names the message, so that sending it again has no second effect. The runtime names the others. */
      readonly intentId?: string;
      readonly text: string;
      readonly attachments?: readonly ComposerDraftAttachment[];
    }
  | {
      readonly type: "enqueue";
      /** Names the message, so that sending it again has no second effect. The runtime names the others. */
      readonly intentId?: string;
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
      /** Takes this one message out of the queue, wherever it waits there. */
      readonly type: "take-back";
      readonly intentId: string;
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
  /** When the turn began, by the runtime's clock. */
  readonly startedAt: string;
  readonly text: string;
  readonly attachments?: readonly ComposerAttachment[];
  readonly mode: "turn" | "steer";
  /** Present when no person started the turn. */
  readonly origin?: TurnOrigin;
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
      readonly origin?: TurnOrigin;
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
  /** Updates from other agents are recorded in the conversation. Without a turn, they started none. */
  | {
      readonly type: "reminder-delivered";
      readonly sessionId: string;
      readonly turnId?: string;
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
