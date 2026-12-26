import type { SubAgentRuntimeEvent, SubAgentSummary } from "@noesis/agent-types";
import type { InteractionSnapshot, TurnInteractionEvent } from "./interaction.ts";
import type { RuntimeTranscriptEntry, TrailState } from "./sessions.ts";

/**
 * What a follower of a numbered event stream receives.
 *
 * Sequence numbers rise within a stream and every follower sees the same number for the same event.
 * Numbers can skip: streaming text is sent live only, and a replay sends just the newest interaction
 * state and the newest progress of each tool call.
 */
export type FollowFrame<Event> =
  | { readonly type: "event"; readonly sequence: number; readonly event: Event }
  /**
   * The events after the requested number are no longer held, for example after a server restart.
   * This is the last frame. Read again and follow from the sequence that returns.
   */
  | { readonly type: "reset" }
  /** Nothing more will come, because the session was deleted or the runtime closed. Last frame. */
  | { readonly type: "ended"; readonly reason: "deleted" | "closed" };

export type SessionFrame = FollowFrame<TurnInteractionEvent>;
export type SubAgentFrame = FollowFrame<SubAgentRuntimeEvent>;

/**
 * One session as of `sequence`. Following after that number brings a client to the current state.
 *
 * While a turn runs, `sequence` is the point just before it began and the transcript leaves that
 * turn out, so each part of the turn arrives exactly once, as events.
 */
export interface SessionView {
  readonly sequence: number;
  readonly trail: TrailState;
  readonly transcript: readonly RuntimeTranscriptEntry[];
  readonly interaction: InteractionSnapshot;
}

/** The project's subagents as of `sequence`. An event after it may repeat a change already seen here. */
export interface SubAgentView {
  readonly sequence: number;
  readonly agents: readonly SubAgentSummary[];
}
