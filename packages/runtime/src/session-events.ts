import type { SessionFrame, SessionView, TurnInteractionEvent } from "@noesis/protocol";
import { createFollowLog, type FollowLog, sendFrame } from "./follow-log.ts";

interface SessionLog {
  readonly events: FollowLog<TurnInteractionEvent>;
  /** The running turn, and the last event before it began. */
  turn?: { readonly turnId: string; readonly startsAfter: number };
}

/**
 * Numbers each session's events and sends them to every follower.
 *
 * This is delivery state, not a record. SQLite holds the session; a client that asks for events no
 * longer held here is told to read the session again. An idle session nobody follows holds none.
 */
export interface SessionEventLog {
  readonly publish: (event: TurnInteractionEvent) => void;
  readonly follow: (sessionId: string, listener: (frame: SessionFrame) => void, after?: number) => () => void;
  /** Whether any client is following the session now. */
  readonly followed: (sessionId: string) => boolean;
  /** Loads a session's rows together with the number their followers should continue from. */
  readonly read: (
    sessionId: string,
    load: () => Promise<Omit<SessionView, "sequence">>,
  ) => Promise<SessionView>;
  /** Tells followers the session was deleted. */
  readonly forget: (sessionId: string) => void;
  /** Tells every follower, and everyone who follows later, that the runtime closed. */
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

  const releaseWhenIdle = (log: SessionLog): void => {
    if (!log.turn && !log.events.followed()) log.events.release();
  };

  const logFor = (sessionId: string): SessionLog => {
    const existing = logs.get(sessionId);
    if (existing) return existing;
    const created: SessionLog = {
      events: createFollowLog<TurnInteractionEvent>({
        now,
        heldAs,
        // A client that joins during a turn needs all of it, because its view leaves the turn out.
        keepAfter: () => created.turn?.startsAfter,
        onUnfollowed: () => releaseWhenIdle(created),
      }),
    };
    logs.set(sessionId, created);
    return created;
  };

  const trackTurn = (log: SessionLog, event: TurnInteractionEvent): void => {
    if (event.type === "turn-settled") delete log.turn;
    if (event.type !== "state") return;
    const turnId = event.snapshot.active?.turnId;
    if (turnId === undefined) delete log.turn;
    else if (log.turn?.turnId !== turnId) log.turn = { turnId, startsAfter: log.events.latest() };
  };

  const position = (log: SessionLog): number => log.turn?.startsAfter ?? log.events.latest();

  return Object.freeze({
    publish(event: TurnInteractionEvent) {
      if (closed) return;
      const log = logFor(event.type === "state" ? event.snapshot.sessionId : event.sessionId);
      trackTurn(log, event);
      log.events.publish(event);
      if (event.type === "state") releaseWhenIdle(log);
    },
    follow(sessionId: string, listener: (frame: SessionFrame) => void, after?: number) {
      if (closed) {
        sendFrame(listener, Object.freeze({ type: "ended", reason: "closed" }));
        return () => undefined;
      }
      return logFor(sessionId).events.follow(listener, after);
    },
    followed: (sessionId: string) => logs.get(sessionId)?.events.followed() ?? false,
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
      const log = logs.get(sessionId);
      logs.delete(sessionId);
      log?.events.end("deleted");
    },
    close() {
      if (closed) return;
      closed = true;
      const open = Array.from(logs.values());
      logs.clear();
      for (const log of open) log.events.end("closed");
    },
  });
}
