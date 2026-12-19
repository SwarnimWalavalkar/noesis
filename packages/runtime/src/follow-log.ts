import type { FollowFrame } from "@noesis/protocol";

/** Settled history a briefly disconnected client can catch up on without reading again. */
const RETAINED_EVENTS = 1_000;

type EventFrame<Event> = Extract<FollowFrame<Event>, { readonly type: "event" }>;
type Listener<Event> = (frame: FollowFrame<Event>) => void;

/** One numbered stream of events and the clients following it. */
export interface FollowLog<Event> {
  readonly latest: () => number;
  readonly followed: () => boolean;
  readonly publish: (event: Event) => void;
  readonly follow: (listener: Listener<Event>, after?: number) => () => void;
  /** Lets go of every held event. A follower that is behind is told to read again. */
  readonly release: () => void;
  readonly end: (reason: "deleted" | "closed") => void;
}

export interface FollowLogOptions<Event> {
  readonly now: () => number;
  /**
   * The key an event is held under. A newer event with the same key replaces it. Returns undefined
   * for an event that is sent live and never replayed.
   */
  readonly heldAs: (event: Event, sequence: number) => string | undefined;
  /** Events after this number are held however many there are. */
  readonly keepAfter?: () => number | undefined;
  readonly onUnfollowed?: () => void;
}

export function sendFrame<Frame>(listener: (frame: Frame) => void, frame: Frame): void {
  try {
    listener(frame);
  } catch {
    // Followers render the runtime's work; they never own its lifecycle.
  }
}

export function createFollowLog<Event>(options: FollowLogOptions<Event>): FollowLog<Event> {
  // Starting from the clock keeps numbers rising across restarts, so a number handed out by an
  // earlier process falls below the floor instead of matching an unrelated event.
  let latest = options.now() * 1_000;
  /** Every event after this number is either held or was replaced by a newer one that is. */
  let floor = latest;
  let ended: "deleted" | "closed" | undefined;
  /** Ordered by sequence. */
  const held = new Map<string, EventFrame<Event>>();
  const followers = new Set<Listener<Event>>();

  const trim = (): void => {
    const keepAfter = options.keepAfter?.();
    for (const [key, { sequence }] of held) {
      if (held.size <= RETAINED_EVENTS) return;
      if (keepAfter !== undefined && sequence > keepAfter) return;
      held.delete(key);
      floor = sequence;
    }
  };

  return Object.freeze({
    latest: () => latest,
    followed: () => followers.size > 0,
    publish(event: Event) {
      if (ended) return;
      latest += 1;
      const frame: EventFrame<Event> = Object.freeze({ type: "event", sequence: latest, event });
      const key = options.heldAs(event, latest);
      if (key !== undefined) {
        held.delete(key);
        held.set(key, frame);
        trim();
      }
      // A follower that joins while this event is being sent already got it from the held events.
      for (const follower of Array.from(followers)) if (followers.has(follower)) sendFrame(follower, frame);
    },
    follow(listener: Listener<Event>, after?: number) {
      if (ended) {
        sendFrame(listener, Object.freeze({ type: "ended", reason: ended }));
        return () => undefined;
      }
      if (after !== undefined && (after < floor || after > latest)) {
        sendFrame(listener, Object.freeze({ type: "reset" }));
        return () => undefined;
      }
      // A separate function per call lets the same listener follow twice and stop independently.
      const follower: Listener<Event> = (frame) => listener(frame);
      if (after !== undefined)
        for (const frame of held.values()) if (frame.sequence > after) sendFrame(follower, frame);
      followers.add(follower);
      return () => {
        if (followers.delete(follower) && followers.size === 0) options.onUnfollowed?.();
      };
    },
    release() {
      held.clear();
      floor = latest;
    },
    end(reason: "deleted" | "closed") {
      if (ended) return;
      ended = reason;
      held.clear();
      const remaining = Array.from(followers);
      followers.clear();
      for (const follower of remaining) sendFrame(follower, Object.freeze({ type: "ended", reason }));
    },
  });
}
