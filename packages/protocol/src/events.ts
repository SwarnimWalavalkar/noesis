import type { InteractionSnapshot, TurnInteractionEvent } from "./interaction.ts";
import type { RuntimeTranscriptEntry, TrailState } from "./sessions.ts";

/**
 * What a follower of one session receives.
 *
 * Sequence numbers rise within a session and every follower sees the same number for the same event.
 * Numbers can skip: text deltas are sent live only, and a replay sends just the newest interaction
 * state and the newest progress of each tool call.
 */
export type SessionFrame =
  | { readonly type: "event"; readonly sequence: number; readonly event: TurnInteractionEvent }
  /**
   * The events after the requested number are no longer held, for example after a server restart.
   * This is the last frame. Read the session again and follow from the sequence it returns.
   */
  | { readonly type: "reset" };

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
