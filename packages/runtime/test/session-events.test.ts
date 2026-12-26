import type { SessionFrame, TurnInteractionEvent } from "@noesis/protocol";
import { describe, expect, test } from "vitest";
import { createSessionEventLog } from "../src/index.ts";

const sessionId = "session-1";
const turnStarted = (turnId: string): TurnInteractionEvent => ({
  type: "turn-started",
  sessionId,
  intentId: `intent:${turnId}`,
  turnId,
  text: "hello",
});
const turnSettled = (turnId: string): TurnInteractionEvent => ({
  type: "turn-settled",
  sessionId,
  intentId: `intent:${turnId}`,
  turnId,
  outcome: "completed",
});
const agent = (event: Extract<TurnInteractionEvent, { type: "agent" }>["event"]): TurnInteractionEvent => ({
  type: "agent",
  sessionId,
  turnId: "turn-1",
  event,
});
const notice = (text: string): TurnInteractionEvent => agent({ type: "notice", text });
const state = (turnId?: string): TurnInteractionEvent => {
  const idle = { sessionId, phase: "idle", queuePaused: false, pending: [] } as const;
  return {
    type: "state",
    snapshot:
      turnId === undefined
        ? idle
        : {
            ...idle,
            phase: "running",
            active: {
              intentId: `intent:${turnId}`,
              turnId,
              startedAt: "2026-03-02T08:00:00.000Z",
              text: "hello",
              mode: "turn",
            },
          },
  };
};
const collect = () => {
  const frames: SessionFrame[] = [];
  return { frames, listen: (frame: SessionFrame) => void frames.push(frame) };
};
const sequences = (frames: readonly SessionFrame[]) =>
  frames.map((frame) => (frame.type === "event" ? frame.sequence : frame.type));
/** The clock value 1 makes the first event number 1001. */
const createLog = () => createSessionEventLog({ now: () => 1 });

describe("session event log", () => {
  test("gives two followers the same numbered events and keeps sessions apart", () => {
    const log = createLog();
    const first = collect();
    const second = collect();
    const other = collect();
    log.follow(sessionId, first.listen);
    const stopSecond = log.follow(sessionId, second.listen);
    log.follow("session-2", other.listen);

    log.publish(turnStarted("turn-1"));
    log.publish(turnSettled("turn-1"));
    expect(sequences(first.frames)).toEqual([1001, 1002]);
    expect(second.frames).toEqual(first.frames);
    expect(other.frames).toEqual([]);

    stopSecond();
    log.publish(turnStarted("turn-2"));
    expect(sequences(first.frames)).toEqual([1001, 1002, 1003]);
    expect(sequences(second.frames)).toEqual([1001, 1002]);
  });

  test("sends only the events after a sequence number and then follows live", () => {
    const log = createLog();
    log.publish(notice("one"));
    log.publish(notice("two"));
    log.publish(notice("three"));
    const late = collect();
    log.follow(sessionId, late.listen, 1001);
    expect(sequences(late.frames)).toEqual([1002, 1003]);
    log.publish(notice("four"));
    expect(sequences(late.frames)).toEqual([1002, 1003, 1004]);
    expect(late.frames.at(-1)).toMatchObject({ event: { event: { text: "four" } } });
  });

  test("never replays text deltas and replays only the newest progress and state", () => {
    const log = createLog();
    const live = collect();
    log.follow(sessionId, live.listen);
    log.publish(state("turn-1"));
    log.publish(agent({ type: "delta", text: "he" }));
    log.publish(agent({ type: "tool-update", actionId: "a", name: "shell.run", update: 1 }));
    log.publish(agent({ type: "tool-update", actionId: "a", name: "shell.run", update: 2 }));
    log.publish(state("turn-1"));
    expect(live.frames).toHaveLength(5);

    const late = collect();
    log.follow(sessionId, late.listen, 1000);
    expect(sequences(late.frames)).toEqual([1004, 1005]);
  });

  test("resets a follower whose number is too old or from another process", () => {
    const log = createLog();
    for (let index = 0; index < 1_001; index += 1) log.publish(notice(String(index)));
    const follow = (after: number) => {
      const late = collect();
      log.follow(sessionId, late.listen, after);
      return late.frames;
    };
    expect(follow(1000)).toEqual([{ type: "reset" }]);
    expect(follow(1001)).toHaveLength(1_000);
    expect(follow(2001)).toEqual([]);
    expect(follow(9_999)).toEqual([{ type: "reset" }]);

    const restarted = createSessionEventLog({ now: () => 2 });
    const reconnected = collect();
    restarted.follow(sessionId, reconnected.listen, 1001);
    expect(reconnected.frames).toEqual([{ type: "reset" }]);
  });

  test("a view read during a turn leaves the turn out, and following it supplies the turn once", async () => {
    const log = createLog();
    const entry = (turnId: string) =>
      ({
        kind: "message",
        messageId: `${turnId}:user`,
        turnId,
        role: "user",
        text: "hello",
        createdAt: "2026-07-31T10:00:00.000Z",
      }) as const;
    const trail = {
      trailId: sessionId,
      title: "t",
      status: "running",
      provider: "p",
      model: "m",
      thinkingLevel: "off",
      runtime: "r",
      capabilityVersions: {},
      turns: [],
    } as const;
    const interaction = { sessionId, phase: "running", queuePaused: false, pending: [] } as const;
    log.publish(turnStarted("turn-0"));
    log.publish(turnSettled("turn-0"));
    log.publish(state("turn-1"));
    log.publish(turnStarted("turn-1"));
    // A turn longer than the retained history stays whole until it settles.
    for (let index = 0; index < 1_500; index += 1) log.publish(notice(String(index)));

    const view = await log.read(sessionId, async () => ({
      trail,
      transcript: [entry("turn-0"), entry("turn-1")],
      interaction,
    }));
    expect(view.sequence).toBe(1002);
    expect(view.transcript.map(({ turnId }) => turnId)).toEqual(["turn-0"]);
    const late = collect();
    log.follow(sessionId, late.listen, view.sequence);
    expect(late.frames).toHaveLength(1_502);

    let loads = 0;
    const crossed = await log.read(sessionId, async () => {
      loads += 1;
      if (loads === 1) {
        log.publish(turnSettled("turn-1"));
        log.publish(state());
      }
      return { trail, transcript: [entry("turn-0"), entry("turn-1")], interaction };
    });
    expect(loads).toBe(2);
    expect(crossed.transcript).toHaveLength(2);
  });

  test("an idle session nobody follows lets go of its events, and a running turn keeps them", () => {
    const log = createLog();
    const after = (sequence: number) => {
      const late = collect();
      log.follow(sessionId, late.listen, sequence)();
      return late.frames;
    };
    log.publish(state("turn-1"));
    log.publish(turnStarted("turn-1"));
    expect(after(1000)).toHaveLength(2);

    const stop = log.follow(sessionId, () => undefined);
    log.publish(turnSettled("turn-1"));
    log.publish(state());
    stop();
    expect(after(1000)).toEqual([{ type: "reset" }]);
    expect(after(1004)).toEqual([]);

    // The same happens when a turn ends with nobody there.
    log.publish(state("turn-2"));
    log.publish(turnSettled("turn-2"));
    log.publish(state());
    expect(after(1004)).toEqual([{ type: "reset" }]);
  });

  test("a follower that joins inside a listener gets that event once, and every follower hears the end", () => {
    const log = createLog();
    const nested = collect();
    const first = collect();
    log.follow(sessionId, (frame) => {
      first.listen(frame);
      if (frame.type === "event" && frame.sequence === 1001) log.follow(sessionId, nested.listen, 1000);
    });
    log.publish(notice("one"));
    log.publish(notice("two"));
    expect(sequences(nested.frames)).toEqual([1001, 1002]);

    const other = collect();
    log.follow("session-2", other.listen);
    log.forget(sessionId);
    log.close();
    expect(nested.frames.at(-1)).toEqual({ type: "ended", reason: "deleted" });
    expect(first.frames.at(-1)).toEqual({ type: "ended", reason: "deleted" });
    expect(other.frames).toEqual([{ type: "ended", reason: "closed" }]);
    const late = collect();
    log.follow(sessionId, late.listen);
    expect(late.frames).toEqual([{ type: "ended", reason: "closed" }]);
  });

  test("one failing follower does not stop the others", () => {
    const log = createLog();
    const healthy = collect();
    log.follow(sessionId, () => {
      throw new Error("render failed");
    });
    log.follow(sessionId, healthy.listen);
    log.publish(notice("one"));
    expect(healthy.frames).toHaveLength(1);
  });
});
