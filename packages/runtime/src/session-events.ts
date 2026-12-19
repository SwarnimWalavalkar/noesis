import type { SessionFrame, SessionView, TurnInteractionEvent } from "@noesis/protocol";

/** Settled history a briefly disconnected client can catch up on without reading the session again. */
const RETAINED_EVENTS = 1_000;

type EventFrame = Extract<SessionFrame, { readonly type: "event" }>;

interface SessionLog {
  latest: number;
  /** Every event after this number is either held or was replaced by a newer one that is. */
  floor: number;
  /** The running turn, and the last event before it began. */
  turn?: { readonly turnId: string; readonly startsAfter: number };
  /** Ordered by sequence. The key decides which older event a new one replaces. */
  readonly held: Map<string, EventFrame>;
  readonly followers: Set<(frame: SessionFrame) => void>;
}

/**
 * Numbers each session's events and sends them to every follower.
 *
 * This is delivery state, not a record. SQLite holds the session; a client that asks for events no
 * longer held here is told to read the session again.
 */
export interface SessionEventLog {
  readonly publish: (event: TurnInteractionEvent) => void;
  readonly follow: (sessionId: string, listener: (frame: SessionFrame) => void, after?: number) => () => void;
  /** Loads a session's rows together with the number their followers should continue from. */
  readonly read: (
    sessionId: string,
    load: () => Promise<Omit<SessionView, "sequence">>,
  ) => Promise<SessionView>;
  readonly forget: (sessionId: string) => void;
  readonly close: () => void;
}

/** Streaming text returns undefined: the finished message follows it, so it is never replayed. */
function heldAs(event: TurnInteractionEvent, sequence: number): string | undefined {
  if (event.type === "state") return "state";
  if (event.type !== "agent") return String(sequence);
  if (event.event.type === "delta" || event.event.type === "reasoning-delta") return undefined;
  return event.event.type === "tool-update" ? `progress:${event.event.actionId}` : String(sequence);
}

export function createSessionEventLog(options: { readonly now?: () => number } = {}): SessionEventLog {
  const now = options.now ?? Date.now;
  const logs = new Map<string, SessionLog>();
  let closed = false;

  const logFor = (sessionId: string): SessionLog => {
    const existing = logs.get(sessionId);
    if (existing) return existing;
    // Starting from the clock keeps numbers rising across restarts, so a number handed out by an
    // earlier process falls below the floor instead of matching an unrelated event.
    const start = now() * 1_000;
    const created: SessionLog = { latest: start, floor: start, held: new Map(), followers: new Set() };
    logs.set(sessionId, created);
    return created;
  };

  const send = (listener: (frame: SessionFrame) => void, frame: SessionFrame): void => {
    try {
      listener(frame);
    } catch {
      // Followers render the interaction; they never own its lifecycle.
    }
  };

  const trackTurn = (log: SessionLog, event: TurnInteractionEvent): void => {
    if (event.type === "turn-settled") delete log.turn;
    if (event.type !== "state") return;
    const turnId = event.snapshot.active?.turnId;
    if (turnId === undefined) delete log.turn;
    else if (log.turn?.turnId !== turnId) log.turn = { turnId, startsAfter: log.latest - 1 };
  };

  const trim = (log: SessionLog): void => {
    for (const [key, frame] of log.held) {
      if (log.held.size <= RETAINED_EVENTS) return;
      // A client that joins during a turn needs all of it, because its view leaves the turn out.
      if (log.turn && frame.sequence > log.turn.startsAfter) return;
      log.held.delete(key);
      log.floor = frame.sequence;
    }
  };

  const position = (log: SessionLog): number => log.turn?.startsAfter ?? log.latest;

  return Object.freeze({
    publish(event: TurnInteractionEvent) {
      if (closed) return;
      const log = logFor(event.type === "state" ? event.snapshot.sessionId : event.sessionId);
      log.latest += 1;
      const frame: EventFrame = Object.freeze({ type: "event", sequence: log.latest, event });
      trackTurn(log, event);
      const key = heldAs(event, frame.sequence);
      if (key !== undefined) {
        log.held.delete(key);
        log.held.set(key, frame);
        trim(log);
      }
      for (const follower of log.followers) send(follower, frame);
    },
    follow(sessionId: string, listener: (frame: SessionFrame) => void, after?: number) {
      if (closed) return () => undefined;
      const log = logFor(sessionId);
      if (after !== undefined && (after < log.floor || after > log.latest)) {
        send(listener, Object.freeze({ type: "reset" }));
        return () => undefined;
      }
      // A separate function per call lets the same listener follow twice and stop independently.
      const follower = (frame: SessionFrame): void => listener(frame);
      if (after !== undefined)
        for (const frame of log.held.values()) if (frame.sequence > after) send(follower, frame);
      log.followers.add(follower);
      return () => {
        log.followers.delete(follower);
      };
    },
    async read(sessionId: string, load: () => Promise<Omit<SessionView, "sequence">>) {
      for (;;) {
        const log = logFor(sessionId);
        const sequence = position(log);
        const turnId = log.turn?.turnId;
        const { trail, transcript, interaction } = await load();
        // Rows read across a turn boundary may belong to either side of it.
        if (position(log) !== sequence || log.turn?.turnId !== turnId) continue;
        return Object.freeze({
          sequence,
          trail,
          transcript: Object.freeze(
            turnId === undefined ? transcript : transcript.filter((entry) => entry.turnId !== turnId),
          ),
          interaction,
        });
      }
    },
    forget(sessionId: string) {
      logs.delete(sessionId);
    },
    close() {
      closed = true;
      logs.clear();
    },
  });
}
