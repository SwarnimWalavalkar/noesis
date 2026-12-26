import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNoesisConfig } from "@noesis/config";
import { PROTOCOL_VERSION, type NoesisClientPort, type SessionFrame } from "@noesis/protocol";
import { createPiModelServices } from "@noesis/runtime-pi";
import { afterEach, expect, test, vi } from "vitest";
import {
  controlledToolCallResponse,
  createControlledPiModels,
} from "../../../packages/runtime-pi/test/support/controlled-pi-models.ts";
import { createApplicationHost } from "../src/host.ts";
import { researchLoopControlledResponse } from "./support/research-loop-controlled-response.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** The real host over the real catalog, with a controlled provider in place of the network. */
async function createHost(respond?: () => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "noesis-host-"));
  roots.push(root);
  const services = await createPiModelServices(join(root, "home"));
  const model = services.catalog.getModels("anthropic")[0];
  if (!model) throw new Error("Expected a catalog model");
  const route = { provider: model.provider, model: model.id };
  const controlled = createControlledPiModels({
    route,
    respond: async (prompt) => {
      if (prompt.systemPrompt.includes("role:")) return researchLoopControlledResponse(prompt);
      if (prompt.context.messages.at(-1)?.role === "toolResult") {
        await respond?.();
        return "The sum is 42.";
      }
      return controlledToolCallResponse("execute", { source: "return 40 + 2;" }, "sum");
    },
  });
  const config = await resolveNoesisConfig({ home: join(root, "home"), env: {}, cli: route });
  return await createApplicationHost(config, {
    directory: root,
    recoverInterruptedOperations: true,
    workspaceTrusted: false,
    enableMcp: true,
    openUrl: async () => {
      throw new Error("Unexpected browser");
    },
    services: { ...services, models: controlled.models },
  });
}

function follow(port: NoesisClientPort, sessionId: string, after?: number) {
  const frames: SessionFrame[] = [];
  port.followSession(sessionId, (frame) => frames.push(frame), after);
  const settled = async () =>
    await vi.waitFor(
      () =>
        expect(frames).toContainEqual(
          expect.objectContaining({
            event: expect.objectContaining({ type: "turn-settled", outcome: "completed" }),
          }),
        ),
      { timeout: 10_000 },
    );
  return { frames, settled };
}

const replayable = (frames: readonly SessionFrame[]) =>
  frames.filter(
    (frame) =>
      frame.type === "event" &&
      (frame.event.type === "turn-started" ||
        frame.event.type === "turn-settled" ||
        (frame.event.type === "agent" &&
          ["tool-start", "tool-end", "assistant-message"].includes(frame.event.event.type))),
  );

test("a host runs a turn with no TUI and two clients see the same numbered events", async () => {
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const host = await createHost(async () => {
    reached.resolve();
    await held.promise;
  });
  try {
    expect(host.handshake).toEqual({ protocolVersion: PROTOCOL_VERSION });
    const { trailId } = await host.startTrail({ title: "Host" });
    const before = await host.readSession(trailId);
    expect(before.transcript).toEqual([]);
    const first = follow(host, trailId);
    const second = follow(host, trailId);
    await host.interact(trailId, { type: "submit", text: "Add 40 and 2." });
    await reached.promise;

    // A client that arrives mid-turn gets the settled past, then the whole running turn as events.
    const midTurn = await host.readSession(trailId);
    expect(midTurn.transcript).toEqual([]);
    expect(midTurn.interaction).toMatchObject({ phase: "running" });
    const late = follow(host, trailId, midTurn.sequence);
    held.resolve();
    await Promise.all([first.settled(), second.settled(), late.settled()]);

    expect(second.frames).toEqual(first.frames);
    expect(replayable(first.frames).length).toBeGreaterThanOrEqual(5);
    expect(replayable(late.frames)).toEqual(replayable(first.frames));
    const numbers = first.frames.flatMap((frame) => (frame.type === "event" ? [frame.sequence] : []));
    expect(numbers).toEqual([...new Set(numbers)].sort((left, right) => left - right));

    const after = await host.readSession(trailId);
    expect(after.sequence).toBeGreaterThan(midTurn.sequence);
    expect(after.transcript.map((entry) => (entry.kind === "action" ? entry.name : entry.text))).toEqual(
      expect.arrayContaining(["Add 40 and 2.", "execute", "The sum is 42."]),
    );
    const fromBefore = follow(host, trailId, before.sequence);
    expect(replayable(fromBefore.frames)).toEqual(replayable(first.frames));
  } finally {
    held.resolve();
    await host.shutdown();
  }
}, 30_000);
