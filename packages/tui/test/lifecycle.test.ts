import type { LearningActivitySummary, NoesisClientPort, RuntimeTranscriptEntry } from "@noesis/protocol";
import type { NoesisAgentRuntime } from "@noesis/agent-types";
import { describe, expect, test, vi } from "vitest";
import {
  actionIdentityForView,
  boundedInspectorText,
  INSPECTOR_PREVIEW_CHARACTERS,
  paginateInspectorText,
  startNoesisTui as startTui,
} from "../src/index.ts";
import { createInMemoryTestRuntime, type TestNoesisRuntime } from "./support/in-memory-runtime.ts";
import { withProviderSignIn } from "./support/provider-sign-in.ts";
import { createTestTerminal } from "./support/test-terminal.ts";

// Keep real cleanup and grace deadlines; only skip the cosmetic animation wait.
function startNoesisTui(...args: Parameters<typeof startTui>): Promise<void> {
  return startTui(args[0], args[1], args[2], () => Promise.resolve());
}

const containsUnsafeTextControl = (text: string): boolean =>
  [...text].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (code < 32 && code !== 9 && code !== 10) || (code >= 127 && code <= 159);
  });

const containsC1 = (text: string): boolean =>
  [...text].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code >= 128 && code <= 159;
  });

const containsUnpairedSurrogate = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
};

// SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
const consumeSteer: NoesisAgentRuntime["steer"] = async () =>
  Object.freeze({
    status: "consumed" as const,
    timelineSequence: 1,
    consumedAt: "2026-07-31T00:00:00.000Z",
  });

async function createRuntime(agent: NoesisAgentRuntime): Promise<TestNoesisRuntime> {
  return createInMemoryTestRuntime(agent);
}

describe("Noesis TUI lifecycle", () => {
  test("bounds and sanitizes inspector text", () => {
    const inspected = boundedInspectorText(`unsafe\u001b[2J${"x".repeat(30_000)}`);

    expect(inspected).not.toContain("\u001b[2J");
    expect(inspected).toContain("inspector preview truncated");
    expect(inspected.length).toBeLessThan(25_000);
  });

  test("does not split a surrogate pair at the inspector preview boundary", () => {
    const inspected = boundedInspectorText(
      `${"x".repeat(INSPECTOR_PREVIEW_CHARACTERS - 1)}😀outside-preview`,
    );

    expect(containsUnpairedSurrogate(inspected)).toBe(false);
    expect(inspected).not.toContain("😀");
    expect(inspected).toContain("inspector preview truncated");
  });

  test("does not split a surrogate pair at the inspector heading boundary", () => {
    const [page] = paginateInspectorText(`${"h".repeat(119)}😀outside-heading`, "body");

    expect(page).toBeDefined();
    expect(containsUnpairedSurrogate(page ?? "")).toBe(false);
    expect(page).toBe(`${"h".repeat(119)}\n\nbody`);
  });

  test("keeps runtime action identities byte-identical to hydrated transcript identities", () => {
    const persistedActionId = "turn_42:execute_7";
    const persistedParentActionId = "turn_42:execute_1";
    expect(
      actionIdentityForView({
        type: "tool-start",
        actionId: persistedActionId,
        parentActionId: persistedParentActionId,
        name: "shell.run",
        input: { command: "pwd" },
      }),
    ).toEqual({
      actionId: persistedActionId,
      parentActionId: persistedParentActionId,
    });
  });

  test("keeps requested inspector results when a prompt runs before they resolve", async () => {
    const base = await createRuntime({
      name: "inspector-race-scripted",
      async run(request) {
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    let releaseInspector: (() => void) | undefined;
    const inspectorGate = new Promise<void>((resolve) => {
      releaseInspector = resolve;
    });
    let inspectorStarted = false;
    const runtime = Object.freeze({
      ...base,
      inspectProgram: async () => {
        inspectorStarted = true;
        await inspectorGate;
        return {
          name: "stale-script",
          description: "STALE_INSPECTOR_RESULT",
          revision: 1,
          requiredTools: Object.freeze([]),
          mode: "script" as const,
          scope: "project" as const,
          definitionDigest: "a".repeat(64),
          phaseNames: Object.freeze([]),
          workingPath: "programs/projects/project-test/script/stale/program.mjs",
          source: "return null;",
          inputSchema: "{}",
          outputSchema: "{}",
        };
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("/program script stale\r");
    await vi.waitFor(() => expect(inspectorStarted).toBe(true));
    terminal.type("new prompt\r");
    await vi.waitFor(() => expect(terminal.output).toContain("reply:new prompt"));
    releaseInspector?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));

    await vi.waitFor(() => expect(terminal.output).toContain("STALE_INSPECTOR_RESULT"));
    terminal.type("/quit\n");
    await running;
  });

  test("drops stale inspector failures after switching trails", async () => {
    const base = await createRuntime({
      name: "inspector-rejection-race-scripted",
      async run(request) {
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    let rejectInspector: ((error: Error) => void) | undefined;
    let inspectorStarted = false;
    const runtime = Object.freeze({
      ...base,
      inspectProgram: async () =>
        await new Promise<never>((_resolve, reject) => {
          inspectorStarted = true;
          rejectInspector = reject;
        }),
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    const originalTrailId = runtime.listTrails()[0]?.trailId;
    if (!originalTrailId) throw new Error("Expected the initial trail");

    terminal.type("/program script stale\r");
    await vi.waitFor(() => expect(inspectorStarted).toBe(true));
    terminal.type("/fork\r");
    await vi.waitFor(() => {
      const currentTrailId = runtime
        .listTrails()
        .find((trail) => trail.parentTrailId === originalTrailId)?.trailId;
      expect(currentTrailId).toBeDefined();
      expect(currentTrailId).not.toBe(originalTrailId);
    });
    rejectInspector?.(new Error("STALE_INSPECTOR_REJECTION"));
    await new Promise<void>((resolve) => setTimeout(resolve, 30));

    expect(terminal.output).not.toContain("STALE_INSPECTOR_REJECTION");
    expect(terminal.output).toContain("● IDLE");
    terminal.type("/quit\n");
    await running;
  });

  test("authenticates a new provider in a masked modal before switching sessions", async () => {
    const modelPrompts: string[] = [];
    const base = await createRuntime({
      name: "provider-auth-route-scripted",
      async run(request) {
        modelPrompts.push(request.prompt);
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const secret = "sk-route-secret-never-render";
    let storedSecret: string | undefined;
    const runtime = Object.freeze({
      ...withProviderSignIn(base, async (provider, callbacks) => {
        storedSecret = await callbacks.prompt({
          type: "secret",
          message: "Paste your OpenRouter API key",
        });
        return { provider, configured: true, source: "stored-api-key" as const };
      }),
      listModelRoutes: async () =>
        Object.freeze([
          Object.freeze({
            provider: "openrouter",
            providerName: "OpenRouter",
            model: "openai/gpt-test",
            name: "Test model",
            thinkingLevels: Object.freeze(["off"] as const),
            default: true,
            allowsCustomModelIds: false,
          }),
        ]),
      refreshModelRoutes: async () =>
        Object.freeze([
          Object.freeze({
            provider: "openrouter",
            providerName: "OpenRouter",
            model: "openai/gpt-test",
            name: "Test model",
            thinkingLevels: Object.freeze(["off"] as const),
            default: true,
            allowsCustomModelIds: false,
          }),
        ]),
      providerAuthStatus: async (provider: string) => ({
        provider,
        configured: false,
        source: "none" as const,
      }),
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    if (!runtime.listTrails()[0]) throw new Error("Expected the initial trail");

    terminal.type("/provider openrouter\r");
    await vi.waitFor(() => expect(terminal.output).toContain("AUTHENTICATE · OpenRouter"));
    terminal.send(`\u001b[200~${secret}\u001b[201~`);
    await vi.waitFor(() => expect(terminal.output).toContain("•".repeat(secret.length)));
    terminal.type("\r");
    await vi.waitFor(() => expect(terminal.output).toContain("openrouter/openai/gpt-test"));

    expect(storedSecret).toBe(secret);
    expect(terminal.output).not.toContain(secret);
    expect(modelPrompts).toEqual([]);
    expect(runtime.listTrails()).toHaveLength(1);
    await expect(runtime.getTranscript(runtime.listTrails()[0]?.trailId ?? "missing")).resolves.toEqual([]);

    terminal.type("/quit\n");
    await running;
  });

  test("routes prompts submitted during a fork into the resulting session queue", async () => {
    const prompts: string[] = [];
    const base = await createRuntime({
      name: "fork-render-scripted",
      async run(request) {
        prompts.push(request.prompt);
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    let releaseFork: (() => void) | undefined;
    const forkGate = new Promise<void>((resolve) => {
      releaseFork = resolve;
    });
    let forkStarted = false;
    let failedReads = 0;
    const runtime = Object.freeze({
      ...base,
      forkTrail: async (trailId: string) => {
        forkStarted = true;
        await forkGate;
        const forked = await base.forkTrail(trailId);
        return Object.freeze({ ...forked, model: "forked" });
      },
      // One failed read must not leave the new session unfollowed.
      readSession: async (trailId: string) => {
        const view = await base.readSession(trailId);
        if (view.trail.parentTrailId === undefined || failedReads > 0) return view;
        failedReads += 1;
        throw new Error("The connection dropped.");
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("/fork\r");
    await vi.waitFor(() => expect(forkStarted).toBe(true));
    const sourceTrailId = base.listTrails()[0]?.trailId;
    if (!sourceTrailId) throw new Error("Expected a source trail");
    terminal.type("continue in the fork\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1 · paused"));
    await expect(base.inspectInteraction(sourceTrailId)).resolves.toMatchObject({
      queuePaused: true,
      pending: [expect.objectContaining({ text: "continue in the fork" })],
    });
    releaseFork?.();
    await vi.waitFor(() => expect(terminal.output).toContain("test-provider/forked"));
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts).toEqual(["continue in the fork"]);
    await vi.waitFor(() => expect(terminal.output).toContain("reply:continue in the fork"));
    expect(failedReads).toBe(1);
    const destination = base
      .listTrails()
      .find((trail) => trail.turns.some((turn) => turn.input === "continue in the fork"));
    expect(destination?.trailId).toBeDefined();
    expect(destination?.trailId).not.toBe(sourceTrailId);

    terminal.type("/quit\n");
    await running;
  });

  test("keeps the durable destination queue visible while post-selection hydration is blocked", async () => {
    const prompts: { trailId: string; prompt: string }[] = [];
    const base = await createRuntime({
      name: "fork-hydration-failure-scripted",
      async run(request) {
        prompts.push({ trailId: request.trailId, prompt: request.prompt });
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const forkGate = Promise.withResolvers<void>();
    const hydrationGate = Promise.withResolvers<void>();
    let forkStarted = false;
    let destinationReads = 0;
    const runtime = Object.freeze({
      ...base,
      forkTrail: async (trailId: string) => {
        forkStarted = true;
        await forkGate.promise;
        const forked = await base.forkTrail(trailId);
        return Object.freeze({ ...forked, model: "selected-fork" });
      },
      readSession: async (trailId: string) => {
        const view = await base.readSession(trailId);
        if (view.trail.parentTrailId !== undefined) {
          destinationReads += 1;
          await hydrationGate.promise;
        }
        return view;
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    const sourceTrailId = base.listTrails()[0]?.trailId;
    if (!sourceTrailId) throw new Error("Expected a source trail");

    terminal.type("/fork\r");
    await vi.waitFor(() => expect(forkStarted).toBe(true));
    terminal.type("queued before selection\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1 · paused"));
    forkGate.resolve();
    await vi.waitFor(() => expect(terminal.output).toContain("test-provider/selected-fork"));
    await vi.waitFor(() => expect(destinationReads).toBe(1));
    terminal.type("queued after selection\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 2 · paused"));
    const destination = base.listTrails().find((trail) => trail.parentTrailId === sourceTrailId);
    if (!destination) throw new Error("Expected a selected fork");
    await expect(base.inspectInteraction(destination.trailId)).resolves.toMatchObject({
      queuePaused: true,
      pending: [
        expect.objectContaining({ text: "queued before selection" }),
        expect.objectContaining({ text: "queued after selection" }),
      ],
    });
    hydrationGate.resolve();
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts).toEqual([
      { trailId: destination.trailId, prompt: "queued before selection" },
      { trailId: destination.trailId, prompt: "queued after selection" },
    ]);

    terminal.type("/quit\n");
    await running;
  });

  test("renders a newly selected model when the trail-switching command settles", async () => {
    const base = await createRuntime({
      name: "model-render-scripted",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    let releaseModel: (() => void) | undefined;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    let starts = 0;
    let modelStarted = false;
    const runtime = Object.freeze({
      ...base,
      startTrail: async (input: Parameters<typeof base.startTrail>[0]) => {
        starts += 1;
        if (starts > 1) {
          modelStarted = true;
          await modelGate;
        }
        return await base.startTrail(input);
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("/model visible/v1\r");
    await vi.waitFor(() => expect(modelStarted).toBe(true));
    releaseModel?.();
    await vi.waitFor(() => expect(terminal.output).toContain("visible/v1"));

    terminal.type("/quit\n");
    await running;
  });

  test("shows an empty skill library as a note", async () => {
    const agent: NoesisAgentRuntime = {
      name: "inspector-support-scripted",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    };
    const emptyTerminal = createTestTerminal();
    const emptyRun = startNoesisTui(await createRuntime(agent), {}, emptyTerminal);
    await vi.waitFor(() => expect(emptyTerminal.output).toContain("● IDLE"));
    emptyTerminal.type("/skills\r");
    await vi.waitFor(() => expect(emptyTerminal.output).toContain("No skills installed"));
    emptyTerminal.type("/quit\n");
    await emptyRun;
  });

  test("starts with built-in autocomplete when skill discovery fails", async () => {
    const base = await createRuntime({
      name: "skill-discovery-failure-scripted",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    let discoveryAttempts = 0;
    const runtime = Object.freeze({
      ...base,
      listSkills: async () => {
        discoveryAttempts += 1;
        throw new Error("broken skill package");
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);

    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    expect(discoveryAttempts).toBe(1);
    expect(terminal.output).not.toContain("broken skill package");
    terminal.type("/help\r");
    await vi.waitFor(() => expect(terminal.output).toContain("add an ID or LEVEL"));
    terminal.type("/quit\n");
    await running;
  });

  test("starts without waiting for non-settling optional skill discovery", async () => {
    const base = await createRuntime({
      name: "skill-discovery-pending-scripted",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    let discoveryAttempts = 0;
    const runtime = Object.freeze({
      ...base,
      listSkills: () => {
        discoveryAttempts += 1;
        return new Promise<never>(() => undefined);
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);

    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    expect(discoveryAttempts).toBe(1);
    terminal.type("/help\r");
    await vi.waitFor(() => expect(terminal.output).toContain("add an ID or LEVEL"));
    terminal.type("/quit\n");
    await running;
  });

  test("queues prompts behind an exclusive command and drains them in FIFO order", async () => {
    let releaseCompact: (() => void) | undefined;
    const compactGate = new Promise<void>((resolve) => {
      releaseCompact = resolve;
    });
    let compactStarted = false;
    let compactFocus: string | undefined;
    const prompts: string[] = [];
    const base = await createRuntime({
      name: "command-serialization-scripted",
      async run(request) {
        prompts.push(request.prompt);
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const runtime = Object.freeze({
      ...base,
      compact: async (_trailId: string, focus?: string) => {
        compactStarted = true;
        compactFocus = focus;
        await compactGate;
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("/compact preserve the debugging decisions\r");
    terminal.type("first queued prompt\r");
    terminal.type("second queued prompt\r");
    await vi.waitFor(() => expect(compactStarted).toBe(true));
    expect(compactFocus).toBe("preserve the debugging decisions");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 2 · paused"));
    await vi.waitFor(() => expect(terminal.output).toContain("waiting for compaction"));
    expect(terminal.output).not.toContain("/queue resume");
    expect(terminal.output).not.toContain("Message queued.");
    const trailId = runtime.listTrails()[0]?.trailId;
    if (!trailId) throw new Error("Expected an active trail");
    await vi.waitFor(async () =>
      expect((await runtime.inspectInteraction(trailId)).pending.map((intent) => intent.text)).toEqual([
        "first queued prompt",
        "second queued prompt",
      ]),
    );
    terminal.type("/fork\r");
    await vi.waitFor(() => expect(terminal.output).toContain("Another command is running."));
    expect(prompts).toEqual([]);

    releaseCompact?.();
    await vi.waitFor(() => expect(prompts).toEqual(["first queued prompt", "second queued prompt"]));
    await vi.waitFor(() => expect(terminal.output).toContain("reply:second queued prompt"));

    terminal.type("/quit\n");
    await running;
  });

  test("preserves an explicitly paused durable queue across compaction", async () => {
    const compactGate = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const base = await createRuntime({
      name: "paused-command-queue-scripted",
      async run(request) {
        prompts.push(request.prompt);
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const trail = await base.startTrail({ title: "paused queue" });
    await base.interact(trail.trailId, { type: "enqueue", text: "already paused" });
    const runtime = Object.freeze({
      ...base,
      compact: async () => compactGate.promise,
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(
      runtime,
      { session: { mode: "resume", trailId: trail.trailId } },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1 · paused"));

    terminal.type("/compact\r");
    terminal.type("queued during compact\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 2 · paused"));
    compactGate.resolve();
    await vi.waitFor(() => expect(terminal.output).toContain("Context compacted"));
    await vi.waitFor(async () =>
      expect((await runtime.inspectInteraction(trail.trailId)).pending).toHaveLength(2),
    );
    expect(prompts).toEqual([]);

    terminal.type("/queue resume\r");
    await vi.waitFor(() => expect(prompts).toEqual(["already paused", "queued during compact"]));
    terminal.type("/quit\n");
    await running;
  });

  test("recognizes a coalesced /quit plus LF chunk", async () => {
    const runtime = await createRuntime({
      name: "coalesced-quit-scripted",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.send("/quit\n");

    await running;
    expect(terminal.stops).toBe(1);
  });

  test("never recognizes /quit plus LF while bracketed paste owns the input", async () => {
    const runtime = await createRuntime({
      name: "pasted-quit-scripted",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.send("\u001b[200~");
    terminal.send("/quit\n");
    terminal.send("\u001b[201~");
    terminal.send("\u0007");
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    expect(terminal.stops).toBe(0);
    expect(terminal.starts).toBe(1);
    terminal.send("\u0003");
    await running;
  });

  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  test.each([
    ["/quit", "/quit\r"],
    ["Ctrl+C", "\u0003"],
  ] as const)("keeps closing visible while an active compact settles after %s", async (_exit, exitInput) => {
    let releaseCompact: (() => void) | undefined;
    const compactGate = new Promise<void>((resolve) => {
      releaseCompact = resolve;
    });
    let compactStarted = false;
    let compactFinished = false;
    const base = await createRuntime({
      name: "command-shutdown-scripted",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const runtime = Object.freeze({
      ...base,
      compact: async () => {
        compactStarted = true;
        await compactGate;
        compactFinished = true;
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    let shutdownCompleted = false;
    void running.then(() => {
      shutdownCompleted = true;
    });
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("/compact\r");
    await vi.waitFor(() => expect(compactStarted).toBe(true));
    terminal.type("survive shutdown\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1 · paused"));
    const trailId = runtime.listTrails()[0]?.trailId;
    if (!trailId) throw new Error("Expected an active trail");
    terminal.type(exitInput);
    await vi.waitFor(() => expect(terminal.output).toContain("CLOSING"));
    expect(terminal.stops).toBe(0);
    expect(shutdownCompleted).toBe(false);
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(shutdownCompleted).toBe(false);

    releaseCompact?.();
    await running;
    expect(compactFinished).toBe(true);
    expect(terminal.output).not.toContain("Context compacted");
    expect(terminal.stops).toBe(1);
    await expect(runtime.inspectInteraction(trailId)).resolves.toMatchObject({
      queuePaused: true,
      pending: [expect.objectContaining({ text: "survive shutdown" })],
    });
  });

  test("echoes a prompt before durable admission finishes and renders it only once", async () => {
    let releaseAdmission: (() => void) | undefined;
    const admissionGate = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    let turnStarted = false;
    const base = await createRuntime({
      name: "delayed-admission-scripted",
      async run(request) {
        turnStarted = true;
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const delayedInteract: NoesisClientPort["interact"] = async (trailId, command, options) => {
      if (command.type === "submit") await admissionGate;
      return await base.interact(trailId, command, options);
    };
    const runtime = Object.freeze({ ...base, interact: delayedInteract });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    const beforeSubmit = terminal.output.length;
    terminal.type("show this immediately\r");
    await vi.waitFor(() => expect(terminal.output.slice(beforeSubmit)).toContain("│ show this immediately"));
    expect(turnStarted).toBe(false);

    releaseAdmission?.();
    await vi.waitFor(() => expect(terminal.output).toContain("reply:show this immediately"));
    const transcript = await runtime.getTranscript(runtime.listTrails()[0]?.trailId ?? "missing");
    expect(transcript.filter((entry) => entry.kind === "message" && entry.role === "user")).toHaveLength(1);
    terminal.type("/quit\n");
    await running;
  });

  test("queues prompts submitted during a turn and drains them in FIFO order", async () => {
    let releaseTurn: (() => void) | undefined;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const prompts: string[] = [];
    const runtime = await createRuntime({
      name: "prompt-serialization-scripted",
      async run(request) {
        prompts.push(request.prompt);
        await turnGate;
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("first prompt\r");
    terminal.type("second prompt\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1"));
    expect(terminal.output).toContain("second prompt");
    expect(prompts).toEqual(["first prompt"]);

    releaseTurn?.();
    await vi.waitFor(() => expect(terminal.output).toContain("reply:first prompt"));
    await vi.waitFor(() => expect(prompts).toEqual(["first prompt", "second prompt"]));
    await vi.waitFor(() => expect(terminal.output).toContain("reply:second prompt"));
    terminal.type("/quit\n");
    await running;
  });

  test("promotes the newest queued prompt to a steer and accepts explicit steering text", async () => {
    let releaseTurn: (() => void) | undefined;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    const steer = vi.fn(async () => ({
      status: "consumed" as const,
      timelineSequence: 1,
      consumedAt: "2026-07-31T00:00:00.000Z",
    }));
    const runtime = await createRuntime({
      name: "steering-scripted",
      async run(request) {
        await turnGate;
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer,
      async abort() {
        releaseTurn?.();
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("first\r");
    await vi.waitFor(() => expect(terminal.output).toMatch(/[⠉⠃⠆⡄⣀⢠⠰⠘] WORKING/u));
    terminal.type("promote me\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1"));
    terminal.type("/steer\r");
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith(expect.any(String), "promote me"));
    terminal.type("/steer redirect now\r");
    await vi.waitFor(() => expect(steer).toHaveBeenCalledWith(expect.any(String), "redirect now"));

    releaseTurn?.();
    terminal.type("/quit\n");
    await running;
  });

  test("restores the newest queued prompt into the current draft with Alt+Up", async () => {
    let releaseTurn: (() => void) | undefined;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const prompts: string[] = [];
    const runtime = await createRuntime({
      name: "restore-queued-scripted",
      async run(request) {
        prompts.push(request.prompt);
        await turnGate;
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {
        releaseTurn?.();
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("first\r");
    terminal.type("queued message\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1"));
    terminal.type("draft prefix");
    terminal.send("\u001bp");
    const trail = runtime.listTrails()[0];
    if (!trail) throw new Error("Expected active trail");
    await vi.waitFor(async () =>
      expect((await runtime.inspectInteraction(trail.trailId)).pending).toHaveLength(0),
    );
    terminal.send("\r");
    releaseTurn?.();
    await vi.waitFor(() => expect(prompts).toContain("draft prefix\nqueued message"));

    terminal.type("/quit\n");
    await running;
  });

  test("blocks session-mutating slash commands while a turn is active", async () => {
    let releaseTurn: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const base = await createRuntime({
      name: "active-command-guard-scripted",
      async run(request) {
        await gate;
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {
        releaseTurn?.();
      },
    });
    const compact = vi.fn(base.compact);
    const runtime = Object.freeze({ ...base, compact });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("first\r");
    await vi.waitFor(() => expect(terminal.output).toMatch(/[⠉⠃⠆⡄⣀⢠⠰⠘] WORKING/u));
    terminal.type("/compact\r");
    await vi.waitFor(() => expect(terminal.output).toContain("before changing sessions"));
    expect(compact).not.toHaveBeenCalled();

    releaseTurn?.();
    terminal.type("/quit\n");
    await running;
  });

  test("preserves leading and trailing whitespace in ordinary prompts", async () => {
    const prompts: string[] = [];
    const runtime = await createRuntime({
      name: "prompt-whitespace-scripted",
      async run(request) {
        prompts.push(request.prompt);
        return {
          text: "preserved",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("  indented value  \r");
    await vi.waitFor(() => expect(prompts).toEqual(["  indented value  "]));
    const trail = runtime.listTrails()[0];
    if (!trail) throw new Error("Expected prompt whitespace trail");
    await vi.waitFor(async () =>
      expect((await runtime.getTrail(trail.trailId)).turns[0]?.input).toBe("  indented value  "),
    );

    terminal.type("/quit\n");
    await running;
  });

  test("keeps ambient learning inspection available in both live and resumed sessions", async () => {
    const makeRuntime = async (jobId: string) => {
      const base = await createRuntime({
        name: `learning-${jobId}`,
        async run(request) {
          return {
            text: request.prompt,
            provider: request.provider,
            model: request.model,
            outcome: "completed",
            stopReason: "stop",
          };
        },
        steer: consumeSteer,
        async abort() {},
      });
      const requestedSessions: string[] = [];
      return Object.freeze({
        runtime: Object.freeze({
          ...base,
          inspectLearningAudit: async (sessionId: string) => {
            requestedSessions.push(sessionId);
            return Object.freeze({
              projectId: "project-test",
              sessionId,
              generatedAt: "2026-08-01T00:00:00.000Z",
              reflection: { mode: "per-turn" as const, newTurns: 0 },
              primitives: Object.freeze([
                Object.freeze({
                  id: `capability:${jobId}`,
                  kind: "capability" as const,
                  group: "capabilities" as const,
                  status: "active",
                  tone: "active" as const,
                  title: jobId,
                  summary: "Learned from the completed turn",
                  evidence: Object.freeze([]),
                  evidencePreviews: Object.freeze([]),
                  consideredEvidenceCount: 0,
                  consideredEvidencePreviews: Object.freeze([]),
                  relations: Object.freeze([]),
                  detailSections: Object.freeze([]),
                  rawJson: "{}",
                }),
              ]),
            });
          },
        }),
        requestedSessions,
      });
    };

    const live = await makeRuntime("job-live-learning");
    const liveTerminal = createTestTerminal();
    const liveSession = startNoesisTui(live.runtime, {}, liveTerminal);
    await vi.waitFor(() => expect(liveTerminal.output).toContain("● IDLE"));
    liveTerminal.type("/learning\r");
    await vi.waitFor(() => expect(liveTerminal.output).toContain("job-live-learning"));
    liveTerminal.send("\u001b");
    liveTerminal.type("/quit\n");
    await liveSession;
    expect(live.requestedSessions).toHaveLength(1);

    const resumed = await makeRuntime("job-resumed-learning");
    const selected = await resumed.runtime.startTrail({ title: "learning history" });
    const resumedTerminal = createTestTerminal();
    const resumedSession = startNoesisTui(
      resumed.runtime,
      { session: { mode: "resume", trailId: selected.trailId } },
      resumedTerminal,
    );
    await vi.waitFor(() => expect(resumedTerminal.output).toContain("● IDLE"));
    resumedTerminal.type("/learning\r");
    await vi.waitFor(() => expect(resumedTerminal.output).toContain("job-resumed-learning"));
    resumedTerminal.send("\u001b");
    resumedTerminal.type("/quit\n");
    await resumedSession;
    expect(resumed.requestedSessions).toEqual([selected.trailId]);
  });

  test("shows a completed learning change once after its foreground turn", async () => {
    const base = await createRuntime({
      name: "learning-change-notice",
      async run(request) {
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    const runtime = Object.freeze({
      ...base,
      listLearningActivity: async (sessionId: string) =>
        Object.freeze([
          Object.freeze({
            jobId: "job-learning-change",
            stage: "reflection" as const,
            status: "activated" as const,
            summary: "Verify observable state before claiming success",
            updatedAt: "2026-08-01T00:00:00.000Z",
            turnId: `${sessionId}:interaction:2`,
            projectId: "project_noesis",
          }),
        ]),
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("verify this\r");
    await vi.waitFor(() =>
      expect(terminal.output).toContain(
        "Capability active · Verify observable state before claiming success",
      ),
    );

    terminal.type("/quit\n");
    await running;
  });

  test("shows one late learning notice while a subsequent turn is already running", async () => {
    let runCount = 0;
    let secondTurnStarted = false;
    let releaseSecondTurn: (() => void) | undefined;
    const secondTurnGate = new Promise<void>((resolve) => {
      releaseSecondTurn = resolve;
    });
    const base = await createRuntime({
      name: "late-learning-change-notice",
      async run(request) {
        runCount += 1;
        if (runCount === 2) {
          secondTurnStarted = true;
          await secondTurnGate;
        }
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    let resolveLateActivity: ((activity: LearningActivitySummary | undefined) => void) | undefined;
    const lateActivity = new Promise<LearningActivitySummary | undefined>((resolve) => {
      resolveLateActivity = resolve;
    });
    let learningReads = 0;
    const waitedJobIds: string[] = [];
    const runtime = Object.freeze({
      ...base,
      listLearningActivity: async (sessionId: string) => {
        learningReads += 1;
        if (learningReads > 1) return Object.freeze([]);
        // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
        return Object.freeze([
          Object.freeze({
            jobId: "job-late-adjustment",
            stage: "reflection" as const,
            status: "running" as const,
            summary: "Running reflection on the previous turn",
            updatedAt: "2026-08-01T00:00:00.000Z",
            turnId: "previous-turn",
            // This turn's message released the previous turn's reflection.
            reactionTurnId: `${sessionId}:interaction:2`,
          }),
        ]);
      },
      waitForLearningActivity: async (_sessionId: string, jobId: string) => {
        waitedJobIds.push(jobId);
        return await lateActivity;
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("first turn\r");
    await vi.waitFor(() => expect(waitedJobIds).toEqual(["job-late-adjustment"]));
    expect(terminal.output).not.toContain("learning · reviewing...");
    terminal.type("second turn\r");
    await vi.waitFor(() => expect(secondTurnStarted).toBe(true));
    resolveLateActivity?.(
      Object.freeze({
        jobId: "job-late-adjustment",
        stage: "reflection",
        status: "activated",
        summary: "Verify observable state before claiming success",
        updatedAt: "2026-08-01T00:00:01.000Z",
        turnId: "first-turn",
      }),
    );
    await vi.waitFor(() =>
      expect(terminal.output).toContain(
        "✦ Capability active · Verify observable state before claiming success",
      ),
    );
    expect(waitedJobIds).toEqual(["job-late-adjustment"]);

    releaseSecondTurn?.();
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    terminal.type("/quit\n");
    await running;
  });

  test("restores durable tool calls as expandable transcript rows", async () => {
    const base = await createRuntime({
      name: "resume-actions-scripted",
      async run(request) {
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const selected = await base.startTrail({ title: "selected" });
    const transcript: readonly RuntimeTranscriptEntry[] = [
      {
        kind: "message",
        messageId: "message-user",
        turnId: "turn-1",
        role: "user",
        text: "where am I?",
        createdAt: "2026-07-31T10:00:00.000Z",
      },
      {
        kind: "action",
        actionId: "execute-1",
        turnId: "turn-1",
        executionId: "execution-1",
        name: "execute",
        status: "completed",
        input: { source: "return await tools.shell.run({ command: 'pwd' });" },
        output: { calls: 1 },
        startedAt: "2026-07-31T10:00:01.000Z",
        completedAt: "2026-07-31T10:00:02.000Z",
      },
      {
        kind: "action",
        actionId: "shell-1",
        turnId: "turn-1",
        parentActionId: "execute-1",
        name: "shell.run",
        status: "completed",
        input: { command: "pwd" },
        output: { stdout: "/workspace", exitCode: 0 },
        startedAt: "2026-07-31T10:00:01.250Z",
        completedAt: "2026-07-31T10:00:01.750Z",
      },
      {
        kind: "message",
        messageId: "message-assistant",
        turnId: "turn-1",
        role: "assistant",
        text: "You are in /workspace.",
        createdAt: "2026-07-31T10:00:03.000Z",
      },
    ];
    const runtime = Object.freeze({
      ...base,
      readSession: async (trailId: string) => ({ ...(await base.readSession(trailId)), transcript }),
    });
    const terminal = createTestTerminal();

    const running = startNoesisTui(
      runtime,
      { session: { mode: "resume", trailId: selected.trailId } },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("shell.run"));
    expect(terminal.output).toContain("You are in /workspace.");

    terminal.type("\u000f");
    terminal.type(" ");
    await vi.waitFor(() => expect(terminal.output).toContain('"command": "pwd"'));
    expect(terminal.output).toContain('"stdout": "/workspace"');

    terminal.type("\u001b");
    terminal.type("/quit\n");
    await running;
  });

  test("renders lifecycle and usage updates from real runtime events", async () => {
    let releaseTool: (() => void) | undefined;
    const toolBlocked = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const runtime = await createRuntime({
      name: "telemetry-scripted",
      async run(request, emit) {
        emit({
          type: "model",
          provider: request.provider,
          model: request.model,
          contextWindow: 4_000,
        });
        emit({ type: "status", status: "started" });
        emit({
          type: "tool-start",
          actionId: "inspect-1",
          name: "inspect",
          input: {},
        });
        await toolBlocked;
        emit({
          type: "tool-end",
          actionId: "inspect-1",
          name: "inspect",
          isError: false,
          result: { ok: true },
        });
        emit({ type: "delta", text: "grounded answer" });
        // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
        const contextUsage = {
          usedTokens: 1_000,
          contextWindow: 4_000,
          accuracy: "reported" as const,
        };
        emit({ type: "usage", ...contextUsage });
        emit({ type: "status", status: "completed" });
        return {
          text: "grounded answer",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
          contextUsage,
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("use the snapshot\r");
    await vi.waitFor(() => expect(terminal.output).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] TOOL/u));
    await vi.waitFor(() => expect(terminal.output).toContain("● inspect"));
    expect(terminal.output).not.toContain("ACTIONS");
    expect(terminal.output).toContain("inspect");
    releaseTool?.();
    await vi.waitFor(() => expect(terminal.output).toContain("ctx 25%"));
    await vi.waitFor(() => expect(terminal.output).toContain("grounded answer"));
    await vi.waitFor(() => expect(terminal.output).toMatch(/\b1 turn(?!s)/u));
    expect(terminal.output.lastIndexOf("✓ inspect")).toBeLessThan(
      terminal.output.lastIndexOf("grounded answer"),
    );

    terminal.type("/quit\n");
    await running;
  });

  test("collapses codemode detail until the selected row is expanded", async () => {
    const source = Array.from({ length: 20 }, (_, index) => `source line ${String(index + 1)}`).join("\n");
    const runtime = await createRuntime({
      name: "actions-scripted",
      async run(request, emit) {
        emit({ type: "status", status: "started" });
        emit({
          type: "tool-start",
          actionId: "execute-long",
          name: "execute",
          input: { source },
        });
        emit({
          type: "tool-end",
          actionId: "execute-long",
          name: "execute",
          isError: false,
          result: { calls: 2 },
        });
        emit({ type: "status", status: "completed" });
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("run it\r");
    await vi.waitFor(() => expect(terminal.output).toContain("✓ execute"));
    expect(terminal.output).not.toContain("source line 20");

    // Ctrl+O selects the most recent action, then space expands just that row.
    terminal.send("\u000f");
    await vi.waitFor(() => expect(terminal.output).toContain("▸"));
    terminal.send(" ");
    await vi.waitFor(() => expect(terminal.output).toContain("source line 5"));

    terminal.send("\u001b");
    terminal.type("/quit\n");
    await running;
  });

  test("never erases terminal scrollback while the transcript grows and shrinks", async () => {
    const source = Array.from({ length: 40 }, (_, index) => `source line ${String(index + 1)}`).join("\n");
    const runtime = await createRuntime({
      name: "scrollback-scripted",
      async run(request, emit) {
        emit({ type: "status", status: "started" });
        emit({
          type: "tool-start",
          actionId: "execute-1",
          name: "execute",
          input: { source },
        });
        emit({
          type: "tool-start",
          actionId: "execute-1:call:1",
          parentActionId: "execute-1",
          name: "files.read",
          input: { path: "state.ts" },
        });
        emit({
          type: "tool-end",
          actionId: "execute-1:call:1",
          parentActionId: "execute-1",
          name: "files.read",
          isError: false,
          result: {
            path: "state.ts",
            content: "x".repeat(4_000),
            totalLines: 287,
          },
        });
        emit({
          type: "tool-end",
          actionId: "execute-1",
          name: "execute",
          isError: false,
          result: { calls: 1 },
        });
        emit({ type: "status", status: "completed" });
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("run it\r");
    await vi.waitFor(() => expect(terminal.output).toContain("287 lines"));
    // Ctrl+O selects the newest action, the nested read; step up to its parent execute.
    terminal.send("\u000f");
    terminal.send("\u001b[A");
    terminal.send(" ");
    await vi.waitFor(() => expect(terminal.output).toContain("source line 5"));
    // Collapsing shrinks the rendered content; that must not clear what has scrolled away.
    const beforeCollapse = terminal.output.length;
    terminal.send(" ");
    await vi.waitFor(() => expect(terminal.output.length).toBeGreaterThan(beforeCollapse));
    expect(terminal.output.slice(beforeCollapse)).not.toContain("source line 5");
    terminal.send("\u001b");

    expect(terminal.output).not.toContain("\u001b[3J");

    terminal.type("/quit\n");
    await running;
  });

  test("opens and closes the run inspector from the transcript", async () => {
    const runtime = await createRuntime({
      name: "inspector-scripted",
      async run(request, emit) {
        emit({ type: "status", status: "started" });
        emit({
          type: "tool-start",
          actionId: "execute-1",
          name: "execute",
          input: {
            source: "return await tools.shell.run({ command: 'pwd' });",
          },
        });
        emit({
          type: "tool-end",
          actionId: "execute-1",
          name: "execute",
          isError: false,
          result: { calls: 0 },
        });
        emit({ type: "status", status: "completed" });
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("run it\r");
    await vi.waitFor(() => expect(terminal.output).toContain("✓ execute"));
    terminal.send("\u000f");
    terminal.send("\r");
    await vi.waitFor(() => expect(terminal.output).toContain("esc close"));
    expect(terminal.output).toContain("tools.shell.run");

    // Even fragmented bracketed paste belongs to inspection and must not mutate the hidden draft.
    terminal.send("\u001b[20");
    terminal.send("0~hidden inspector paste");
    terminal.send("\u001b[201~");

    terminal.send("\u001b");
    await vi.waitFor(() => expect(terminal.output).toContain("↑/↓ scroll"));

    terminal.send("\u001b");
    terminal.type("/quit\n");
    await running;
  });

  test("handles Kitty press and release events once during transcript inspection", async () => {
    const runtime = await createRuntime({
      name: "kitty-inspector-scripted",
      async run(request, emit) {
        emit({ type: "status", status: "started" });
        for (const [index, label] of ["oldest", "middle", "newest"].entries()) {
          emit({
            type: "tool-start",
            actionId: `execute-${String(index + 1)}`,
            name: "execute",
            input: { source: `return ${JSON.stringify(label)};` },
          });
          emit({
            type: "tool-end",
            actionId: `execute-${String(index + 1)}`,
            name: "execute",
            isError: false,
            result: { calls: 0 },
          });
        }
        emit({ type: "status", status: "completed" });
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("run it\r");
    await vi.waitFor(() => expect(terminal.output).toContain("✓ execute"));

    // Press and release must act as one Ctrl+O, leaving inspection active on the newest action.
    terminal.send("\u001b[111;5:1u");
    terminal.send("\u001b[111;5:3u");
    // Press and release must move exactly once, from newest to middle rather than oldest.
    terminal.send("\u001b[1;1:1A");
    terminal.send("\u001b[1;1:3A");
    const beforeInspector = terminal.output.length;
    terminal.send("\r");
    await vi.waitFor(() => expect(terminal.output.slice(beforeInspector)).toContain('return "middle";'));
    expect(terminal.output.slice(beforeInspector)).not.toContain('return "oldest";');

    terminal.send("\u001b[27;1:1u");
    terminal.send("\u001b[27;1:3u");
    await vi.waitFor(() =>
      expect(terminal.output.lastIndexOf("↑/↓ move")).toBeGreaterThan(
        terminal.output.lastIndexOf("esc close"),
      ),
    );

    terminal.send("\u001b");
    terminal.type("/quit\n");
    await running;
  });

  test("opens a running agent from the strip as a read-only transcript and returns to the draft", async () => {
    const base = await createRuntime({
      name: "subagent-view-scripted",
      async run(request) {
        return {
          text: "ok",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const summary = (agentId: string, name: string) =>
      Object.freeze({
        agentId,
        childSessionId: `session-${agentId}`,
        projectId: "project-test",
        originSessionId: "session-foreground",
        name,
        status: "running" as const,
        route: Object.freeze({ provider: "child-provider", model: "child-model" }),
        thinkingLevel: "high" as const,
        activeTaskId: `task-${agentId}`,
        latestTaskId: `task-${agentId}`,
        latestTaskStatus: "running" as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    const agents = [summary("agent-a", "lifecycle"), summary("agent-b", "runtime")];
    const prompts = new Map([
      ["agent-a", "Map the capability lifecycle."],
      ["agent-b", "Inspect the capability runtime."],
    ]);
    let listener: Parameters<NoesisClientPort["followSubAgents"]>[1] | undefined;
    const runtime: NoesisClientPort = Object.freeze({
      ...base,
      readSubAgents: async () => ({ sequence: 0, agents }),
      inspectSubAgent: async (_sessionId: string, agentId: string) => {
        const found = agents.find((agent) => agent.agentId === agentId);
        if (!found) throw new Error(`Subagent not found: ${agentId}`);
        return Object.freeze({
          ...found,
          systemPrompt: "You are a focused subagent.",
          tools: Object.freeze([]),
          tasks: Object.freeze([]),
          recentMessages: Object.freeze([]),
        });
      },
      getSubAgentTranscript: async (
        _sessionId: string,
        agentId: string,
      ): Promise<readonly RuntimeTranscriptEntry[]> => [
        {
          kind: "message",
          messageId: `task-message-${agentId}`,
          role: "user",
          text: prompts.get(agentId) ?? "",
          createdAt: "2026-08-31T00:00:00.000Z",
        },
      ],
      followSubAgents: (_sessionId: string, next: Parameters<NoesisClientPort["followSubAgents"]>[1]) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("2 agents running"));
    terminal.type("unsent draft");

    terminal.send("\u000f");
    await vi.waitFor(() => expect(terminal.output).toContain("AGENTS"));
    expect(terminal.output).toContain("NAVIGATE");
    const beforeOpen = terminal.output.length;
    terminal.send("\r");
    await vi.waitFor(() =>
      expect(terminal.output.slice(beforeOpen)).toContain("Map the capability lifecycle."),
    );
    expect(terminal.output.slice(beforeOpen)).toContain("↳ SUBAGENT");
    expect(terminal.output.slice(beforeOpen)).toContain("read-only");

    listener?.({
      type: "event",
      sequence: 1,
      event: {
        type: "live",
        agentId: "agent-a",
        taskId: "task-agent-a",
        event: { type: "delta", text: "Live lifecycle finding." },
      },
    });
    await vi.waitFor(() => expect(terminal.output).toContain("Live lifecycle finding."));

    const beforeCycle = terminal.output.length;
    terminal.send("\u001b[C");
    await vi.waitFor(() =>
      expect(terminal.output.slice(beforeCycle)).toContain("Inspect the capability runtime."),
    );

    const beforeBack = terminal.output.length;
    terminal.send("\u001b");
    await vi.waitFor(() => expect(terminal.output.slice(beforeBack)).toContain("enter open"));
    terminal.send("\u001b");
    await vi.waitFor(() => expect(terminal.output.lastIndexOf("› message")).toBeGreaterThan(beforeBack));
    expect(terminal.output.slice(beforeBack)).toContain("unsent draft");

    terminal.send("\u0003");
    await running;
  });

  test("returns from a nested agent to the parent card it was opened from", async () => {
    const base = await createRuntime({
      name: "nested-agent-scripted",
      async run(request) {
        return {
          text: "ok",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const now = new Date().toISOString();
    const summary = (agentId: string, name: string) =>
      Object.freeze({
        agentId,
        childSessionId: `session-${agentId}`,
        projectId: "project-test",
        originSessionId: "session-foreground",
        name,
        status: "running" as const,
        route: Object.freeze({ provider: "child-provider", model: "child-model" }),
        thinkingLevel: "high" as const,
        activeTaskId: `task-${agentId}`,
        latestTaskId: `task-${agentId}`,
        latestTaskStatus: "running" as const,
        createdAt: now,
        updatedAt: now,
      });
    const agents = [
      summary("agent-parent", "outer-scout"),
      { ...summary("agent-child", "inner-scout"), parentAgentId: "agent-parent" },
    ];
    const transcripts = new Map<string, readonly RuntimeTranscriptEntry[]>([
      [
        "agent-parent",
        [
          {
            kind: "message",
            messageId: "parent-task",
            role: "user",
            text: "Delegate one inner check.",
            createdAt: now,
          },
          {
            kind: "action",
            actionId: "spawn-inner",
            name: "agents.spawn",
            status: "completed",
            input: { name: "inner-scout" },
            output: {
              agentId: "agent-child",
              taskId: "task-agent-child",
              name: "inner-scout",
              status: "accepted",
            },
            startedAt: now,
            completedAt: now,
          },
        ],
      ],
      [
        "agent-child",
        [
          {
            kind: "message",
            messageId: "child-task",
            role: "user",
            text: "Check the inner detail.",
            createdAt: now,
          },
        ],
      ],
    ]);
    const runtime: NoesisClientPort = Object.freeze({
      ...base,
      readSubAgents: async () => ({ sequence: 0, agents }),
      inspectSubAgent: async (_sessionId: string, agentId: string) => {
        const found = agents.find((agent) => agent.agentId === agentId);
        if (!found) throw new Error(`Subagent not found: ${agentId}`);
        return Object.freeze({
          ...found,
          systemPrompt: "You are a focused subagent.",
          tools: Object.freeze([]),
          tasks: Object.freeze([]),
          recentMessages: Object.freeze([]),
        });
      },
      getSubAgentTranscript: async (_sessionId: string, agentId: string) => transcripts.get(agentId) ?? [],
      followSubAgents: () => () => undefined,
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("2 agents running"));

    terminal.send("\u000f");
    terminal.send("\r");
    await vi.waitFor(() => expect(terminal.output).toContain("Delegate one inner check."));
    terminal.send("\u001b[A");
    await vi.waitFor(() => expect(terminal.output).toMatch(/▸ ?● inner-scout/u));
    const beforeNested = terminal.output.length;
    terminal.send("\r");
    await vi.waitFor(() => expect(terminal.output.slice(beforeNested)).toContain("Check the inner detail."));
    const beforeBack = terminal.output.length;
    terminal.send("\u001b");
    await vi.waitFor(() => expect(terminal.output.slice(beforeBack)).toContain("Delegate one inner check."));
    // The parent's selection on the card survives the round trip through the nested agent.
    await vi.waitFor(() => expect(terminal.output.slice(beforeBack)).toMatch(/▸ ?● inner-scout/u));

    terminal.send("\u0003");
    await running;
  });

  test("keeps a tall run inspector footer and final rows reachable after resize", async () => {
    const source = Array.from({ length: 80 }, (_, index) => `source line ${String(index + 1)}`).join("\n");
    const runtime = await createRuntime({
      name: "tall-inspector-scripted",
      async run(request, emit) {
        emit({ type: "status", status: "started" });
        emit({
          type: "tool-start",
          actionId: "execute-1",
          name: "execute",
          input: { source },
        });
        emit({
          type: "tool-end",
          actionId: "execute-1",
          name: "execute",
          isError: false,
          result: { calls: 0 },
        });
        emit({ type: "status", status: "completed" });
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    terminal.resize(100, 50);
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("run it\r");
    await vi.waitFor(() => expect(terminal.output).toContain("✓ execute"));
    terminal.send("\u000f");
    terminal.send("\r");
    await vi.waitFor(() => expect(terminal.output).toContain("pgup/pgdn scroll"));

    for (let index = 0; index < 12; index += 1) terminal.send("\u001b[6~");
    await vi.waitFor(() => expect(terminal.output).toContain('"calls": 0'));

    const resizedAt = terminal.output.length;
    terminal.resize(100, 40);
    await vi.waitFor(() => expect(terminal.output.slice(resizedAt)).toContain("pgup/pgdn scroll"));
    for (let page = 0; page < 8; page += 1) terminal.send("\u001b[6~");
    await vi.waitFor(() => expect(terminal.output.slice(resizedAt)).toContain('"calls": 0'));

    terminal.send("\u001b");
    terminal.send("\u001b");
    terminal.type("/quit\n");
    await running;
  });

  test("reconciles tool-loop streaming to authoritative output and ignores late turn events", async () => {
    let emitLate: (() => void) | undefined;
    const runtime = await createRuntime({
      name: "tool-loop-late-scripted",
      async run(request, emit) {
        emit({ type: "status", status: "started" });
        emit({ type: "delta", text: "intermediate reasoning" });
        emit({
          type: "tool-start",
          actionId: "inspect-1",
          name: "inspect",
          input: {},
        });
        emit({
          type: "tool-end",
          actionId: "inspect-1",
          name: "inspect",
          isError: false,
          result: { ok: true },
        });
        emit({ type: "delta", text: "\n\nprovisional answer" });
        emit({ type: "status", status: "completed" });
        emitLate = () => emit({ type: "delta", text: "DETACHED-LATE-DELTA" });
        return {
          text: "authoritative final answer",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("use a tool\r");
    await vi.waitFor(() => expect(terminal.output).toContain("authoritative final answer"));
    await vi.waitFor(() => expect(terminal.output).toMatch(/\b1 turn(?!s)/u));
    emitLate?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));

    expect(terminal.output).not.toContain("DETACHED-LATE-DELTA");
    const trail = runtime.listTrails()[0];
    if (!trail) throw new Error("Expected the completed tool-loop trail");
    expect((await runtime.getTrail(trail.trailId)).turns.at(-1)?.output).toBe("authoritative final answer");
    terminal.type("/quit\n");
    await running;
  });

  test.each([
    { order: "text, thinking, tool", deltas: ["SPOKEN-ONCE", undefined] },
    { order: "text, thinking, text", deltas: ["SPOKEN-ONCE", undefined, " and the rest"] },
    { order: "no deltas, as for a client that joins late", deltas: [] },
  ])("shows a message once while its turn runs: $order", async ({ deltas }) => {
    const turnGate = Promise.withResolvers<void>();
    const text = deltas.join("") || "SPOKEN-ONCE";
    const boundary = { timelineSequence: 1, createdAt: "2026-07-31T00:00:00.000Z" };
    const runtime = await createRuntime({
      name: "message-shapes-scripted",
      async run(request, emit) {
        for (const delta of deltas)
          emit(
            delta === undefined ? { type: "reasoning-delta", text: "hm" } : { type: "delta", text: delta },
          );
        emit({ type: "reasoning-message", text: "hm", ...boundary });
        emit({ type: "assistant-message", text, ...boundary });
        emit({ type: "tool-start", actionId: "inspect-1", name: "inspect", input: {} });
        await turnGate.promise;
        return {
          text,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    terminal.type("speak\r");
    await vi.waitFor(() => expect(terminal.output).toContain("inspect"));
    // A resize draws the whole screen again, so this output is exactly what is on it.
    const before = terminal.output.length;
    terminal.resize(100, 40);
    await vi.waitFor(() => expect(terminal.output.slice(before)).toContain("SPOKEN-ONCE"));
    expect(terminal.output.slice(before).split("SPOKEN-ONCE")).toHaveLength(2);
    turnGate.resolve();
    terminal.type("/quit\n");
    await running;
  });

  test("sanitizes bracketed C0, C1, ESC, and DEL paste before rendering or runtime submission", async () => {
    let submitted = "";
    const runtime = await createRuntime({
      name: "paste-safe-scripted",
      async run(request) {
        submitted = request.prompt;
        return {
          text: "safe response",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.send(
      "\u001b[200~Unicode 界面\tline\n\u001b[2J\u0007\u009b31m\u009dtitle\u009c\u007f end\u001b[201~",
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 125));
    terminal.send("\r");
    await vi.waitFor(() => expect(submitted).toContain("Unicode 界面"));

    expect(submitted).toContain("Unicode 界面    line\n");
    expect(submitted).toContain("\n");
    expect(containsUnsafeTextControl(submitted)).toBe(false);
    expect(containsC1(terminal.output)).toBe(false);
    terminal.type("/quit\n");
    await running;
  });

  test("records provider error outcomes as failed and keeps the TUI in ERROR", async () => {
    const runtime = await createRuntime({
      name: "provider-error-scripted",
      async run(request, emit) {
        const error = "Provider rejected the request: invalid offline fixture";
        emit({ type: "status", status: "started" });
        emit({ type: "status", status: "failed", error });
        return {
          text: "",
          provider: request.provider,
          model: request.model,
          outcome: "failed",
          stopReason: "error",
          error,
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("fail this turn\r");

    await vi.waitFor(() => expect(terminal.output).toContain("● ERROR"));
    expect(terminal.output).toContain("Provider rejected the request: invalid offline fixture");
    await vi.waitFor(() => expect(runtime.failedTurnCount).toBe(1));
    const failedTrail = runtime.listTrails()[0];
    expect(failedTrail).toBeDefined();
    if (!failedTrail) throw new Error("Failed trail fixture was not recorded");
    expect((await runtime.getTrail(failedTrail.trailId)).status).toBe("failed");

    terminal.type("/quit\n");
    await running;
  });

  test("surfaces unexpected agent errors and permits a later turn", async () => {
    const unexpected = new Error("unexpected adapter failure");
    let runs = 0;
    const runtime = await createRuntime({
      name: "throwing-scripted",
      async run(request) {
        runs += 1;
        if (runs === 1) throw unexpected;
        return {
          text: "recovered",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const trail = await runtime.startTrail({ title: "unexpected failure" });

    await expect(runtime.runTurn(trail.trailId, "first")).rejects.toBe(unexpected);
    expect((await runtime.getTrail(trail.trailId)).status).toBe("idle");
    await expect(runtime.runTurn(trail.trailId, "second")).resolves.toMatchObject({
      outcome: "completed",
      output: "recovered",
    });
    expect((await runtime.getTrail(trail.trailId)).turns).toEqual([{ input: "second", output: "recovered" }]);
  });

  test("interrupts gracefully, preserves queued work, and resumes only on request", async () => {
    let releaseBlocked: (() => void) | undefined;
    let runs = 0;
    const abort = vi.fn(async () => {
      releaseBlocked?.();
    });
    const runtime = await createRuntime({
      name: "abortable-scripted",
      async run(request, emit) {
        runs += 1;
        emit({ type: "status", status: "started" });
        if (runs === 1) {
          emit({ type: "delta", text: "partial" });
          await new Promise<void>((resolve) => {
            releaseBlocked = resolve;
          });
          emit({ type: "status", status: "aborted" });
          return {
            text: "partial",
            provider: request.provider,
            model: request.model,
            outcome: "aborted",
            stopReason: "aborted",
          };
        }
        emit({ type: "delta", text: "usable again" });
        emit({ type: "status", status: "completed" });
        return {
          text: "usable again",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      abort,
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("block this turn\r");
    await vi.waitFor(() => expect(terminal.output).toMatch(/[⠉⠃⠆⡄⣀⢠⠰⠘] STREAMING/u));
    terminal.type("another turn\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1"));
    expect(runs).toBe(1);

    // SafeEditor settles a legacy Escape after a short ambiguity window. An ordinary key that
    // arrives during that window must still break the consecutive-Escape gesture.
    terminal.send("\u001b");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    terminal.send("a");
    terminal.send("\u001b");
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    expect(abort).not.toHaveBeenCalled();
    terminal.send("\u007f");

    // The first Escape only arms the interrupt; the second, consecutive one commits it.
    terminal.send("\u001b");
    await vi.waitFor(() => expect(terminal.output).toContain("Press esc again to interrupt"));
    expect(abort).not.toHaveBeenCalled();
    terminal.send("\u001b");
    await vi.waitFor(() => expect(terminal.output).toMatch(/[◐◓◑◒] ABORTING/u));
    await vi.waitFor(() => expect(terminal.output).toContain("Turn interrupted."));
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    expect(abort).toHaveBeenCalledOnce();
    expect(terminal.stops).toBe(0);
    expect(runs).toBe(1);
    expect(terminal.output).toContain("paused");

    terminal.type("/queue resume\r");
    await vi.waitFor(() => expect(runs).toBe(3));
    await vi.waitFor(() => expect(runtime.listTrails()[0]?.turns).toHaveLength(2));

    terminal.type("/quit\n");
    await running;
    expect(terminal.stops).toBe(1);
  });

  test("does not treat a fragmented bracketed-paste opener as active-turn Escape", async () => {
    let releaseBlocked: (() => void) | undefined;
    const abort = vi.fn(async () => {
      releaseBlocked?.();
    });
    const runtime = await createRuntime({
      name: "fragmented-paste-active-turn-scripted",
      async run(request, emit) {
        emit({ type: "delta", text: "still running" });
        await new Promise<void>((resolve) => {
          releaseBlocked = resolve;
        });
        return {
          text: "",
          provider: request.provider,
          model: request.model,
          outcome: "aborted",
          stopReason: "aborted",
        };
      },
      steer: consumeSteer,
      abort,
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    terminal.type("block this turn\r");
    await vi.waitFor(() => expect(terminal.output).toContain("still running"));

    terminal.send("\u001b");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    terminal.send("[20");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    terminal.send("0~pasted\u0003\r\u001b[201~");
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    expect(abort).not.toHaveBeenCalled();
    expect(terminal.stops).toBe(0);
    expect(terminal.output).toMatch(/[⠉⠃⠆⡄⣀⢠⠰⠘] STREAMING/u);

    terminal.send("\u0003");
    await running;
    expect(abort).toHaveBeenCalledOnce();
    expect(terminal.stops).toBe(1);
  });

  test("does not let delayed Escape feedback abort the successor to the visible turn", async () => {
    let releaseFirst: (() => void) | undefined;
    let releaseSecond: (() => void) | undefined;
    let secondInterrupted = false;
    let runs = 0;
    const abort = vi.fn(async () => {
      secondInterrupted = true;
      releaseSecond?.();
    });
    const runtime = await createRuntime({
      name: "stale-interrupt-scripted",
      async run(request, emit) {
        runs += 1;
        const currentRun = runs;
        if (currentRun === 1) emit({ type: "delta", text: "running 1" });
        await new Promise<void>((resolve) => {
          if (currentRun === 1) releaseFirst = resolve;
          else releaseSecond = resolve;
        });
        if (currentRun === 2 && secondInterrupted)
          return {
            text: "finished 2",
            provider: request.provider,
            model: request.model,
            outcome: "aborted",
            stopReason: "aborted",
          };
        return {
          text: `finished ${String(currentRun)}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      abort,
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("first\r");
    await vi.waitFor(() => expect(terminal.output).toContain("running 1"));
    terminal.type("second\r");
    await vi.waitFor(() => expect(terminal.output).toContain("QUEUED · 1"));
    terminal.send("\u001b");
    releaseFirst?.();
    await vi.waitFor(() => expect(runs).toBe(2));
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    expect(abort).not.toHaveBeenCalled();
    expect(terminal.output).toMatch(/[⠉⠃⠆⡄⣀⢠⠰⠘] WORKING/u);

    // Two fresh Escapes interrupt the successor: the stale arm from the first turn does not count.
    terminal.send("\u001b");
    terminal.send("\u001b");
    await vi.waitFor(() => expect(abort).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(terminal.output).toContain("Turn interrupted."));
    terminal.type("/quit\n");
    await running;
  });

  test("keeps command help discoverable without a permanent command wall", async () => {
    const runtime = await createRuntime({
      name: "help-scripted",
      async run(request) {
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("? help · ctrl+o navigate"));
    expect(terminal.output).not.toContain("/learn · /evaluate");

    terminal.type("?\r");
    await vi.waitFor(() =>
      expect(terminal.output).toContain("learning runs in the background after each turn"),
    );
    expect(terminal.output).not.toContain("/learn · /evaluate");
    expect(terminal.output).toContain("add an ID or LEVEL");

    terminal.type("/quit\n");
    await running;
  });

  test("continue resumes the most recently active session without creating or leaking trails", async () => {
    const runtime = await createRuntime({
      name: "continue-scripted",
      async run(request) {
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const selected = await runtime.startTrail({
      title: "selected",
      provider: "preserved-provider",
      model: "preserved-model",
    });
    const other = await runtime.startTrail({
      title: "other",
      provider: "other-provider",
      model: "other-model",
    });
    await runtime.runTurn(other.trailId, "other-history");
    await runtime.runTurn(selected.trailId, "selected-latest-history");
    const startsBefore = runtime.listTrails().length;
    const terminal = createTestTerminal();

    const running = startNoesisTui(runtime, { session: { mode: "continue" } }, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("selected-latest-history"));
    expect(terminal.output).toContain("preserved-provid");
    expect(terminal.output).not.toContain("other-history");
    terminal.type("/quit\n");
    await running;

    expect(runtime.listTrails()).toHaveLength(startsBefore);
    expect(runtime.resumedTrailIds.at(-1)).toBe(selected.trailId);
  });

  test("opens the saved-session picker from /resume and hydrates the selected session", async () => {
    const runtime = await createRuntime({
      name: "slash-resume-scripted",
      async run(request) {
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const older = await runtime.startTrail({ title: "older" });
    await runtime.runTurn(older.trailId, "older-history");
    const newer = await runtime.startTrail({ title: "newer" });
    await runtime.runTurn(newer.trailId, "newer-history");
    const terminal = createTestTerminal();
    const running = startNoesisTui(
      runtime,
      { session: { mode: "resume", trailId: newer.trailId } },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("newer-history"));

    terminal.type("/resume\r");
    await vi.waitFor(() => expect(terminal.output).toContain("resume a session"));
    terminal.send("\u001b[B");
    terminal.send("\r");
    await vi.waitFor(() => expect(terminal.output).toContain("older-history"));

    expect(runtime.resumedTrailIds.at(-1)).toBe(older.trailId);
    terminal.type("/quit\n");
    await running;
  });

  test("confirms session deletion in /resume without allowing the current session to be deleted", async () => {
    const runtime = await createRuntime({
      name: "slash-delete-session-scripted",
      async run(request) {
        return {
          text: `reply:${request.prompt}`,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const older = await runtime.startTrail({ title: "older" });
    await runtime.runTurn(older.trailId, "older-history");
    const current = await runtime.startTrail({ title: "current" });
    await runtime.runTurn(current.trailId, "current-history");
    const terminal = createTestTerminal();
    const running = startNoesisTui(
      runtime,
      { session: { mode: "resume", trailId: current.trailId } },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("current-history"));

    terminal.type("/resume\r");
    await vi.waitFor(() => expect(terminal.output).toContain("d delete"));
    terminal.send("d");
    await vi.waitFor(() => expect(terminal.output).toContain("Can't delete the current session"));
    terminal.send("\u001b[B");
    terminal.send("d");
    await vi.waitFor(() => expect(terminal.output).toContain("Delete this session?"));
    terminal.send("\r");
    expect((await runtime.listTrailSummaries()).map((summary) => summary.trailId)).toEqual(
      expect.arrayContaining([current.trailId, older.trailId]),
    );
    expect(terminal.output).toContain("d again to delete · esc keep");
    terminal.send("d");
    await vi.waitFor(() => expect(terminal.output).toContain("Session deleted."));

    expect((await runtime.listTrailSummaries()).map((summary) => summary.trailId)).toEqual([current.trailId]);
    await expect(runtime.getTrail(older.trailId)).rejects.toThrow(`Trail not found: ${older.trailId}`);
    terminal.send("\u001b");
    terminal.type("/quit\n");
    await running;
  });

  test("invalid direct session IDs fail actionably without starting the terminal", async () => {
    const runtime = await createRuntime({
      name: "missing-scripted",
      async run(request) {
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();

    await expect(
      startNoesisTui(runtime, { session: { mode: "resume", trailId: "trail_missing" } }, terminal),
    ).rejects.toThrow(/not found.*--resume/);
    expect(terminal.starts).toBe(0);
  });

  test("an empty resume picker fails with a safe, actionable message", async () => {
    const runtime = await createRuntime({
      name: "empty-scripted",
      async run(request) {
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();

    await expect(startNoesisTui(runtime, { session: { mode: "pick" } }, terminal)).rejects.toThrow(
      /No saved sessions.*Run noesis to start one/,
    );
    expect(terminal.starts).toBe(0);
  });

  test("continue on an empty home fails actionably without starting or creating a trail", async () => {
    const runtime = await createRuntime({
      name: "empty-continue-scripted",
      async run(request) {
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();

    await expect(startNoesisTui(runtime, { session: { mode: "continue" } }, terminal)).rejects.toThrow(
      /No saved sessions.*Run noesis to start one/,
    );
    expect(terminal.starts).toBe(0);
    expect(runtime.listTrails()).toEqual([]);
  });

  test("shows closing while shutdown cleanup is still in progress", async () => {
    const runtime = await createRuntime({
      name: "closing-scripted",
      async run(request) {
        return {
          text: "done",
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      steer: consumeSteer,
      async abort() {},
    });
    const terminal = createTestTerminal();
    const originalDrain = terminal.drainInput.bind(terminal);
    let releaseDrain: (() => void) | undefined;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    Object.defineProperty(terminal, "drainInput", {
      value: async (timeoutMs?: number) => {
        await drainGate;
        await originalDrain(timeoutMs);
      },
    });
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    terminal.type("/quit\n");
    terminal.type("\u0003");
    await vi.waitFor(() => expect(terminal.output).toMatch(/[⣿⣷⣶⣦⣤⣄⣀] CLOSING/u));
    expect(terminal.output).toContain("closing session…");
    expect(terminal.stops).toBe(0);

    releaseDrain?.();
    await running;
    expect(terminal.stops).toBe(1);
    expect(terminal.drains).toBe(1);
  });

  test.each([false, true])(
    "keeps closing animated through application cleanup (rejects: %s)",
    async (rejects) => {
      const runtime = await createRuntime({
        name: "application-cleanup-scripted",
        async run(request) {
          return {
            text: "done",
            provider: request.provider,
            model: request.model,
            outcome: "completed",
            stopReason: "stop",
          };
        },
        steer: consumeSteer,
        async abort() {},
      });
      const terminal = createTestTerminal();
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const onShutdown = vi.fn(async () => {
        await gate;
        if (rejects) throw new Error("application cleanup failed");
      });
      const running = startNoesisTui(runtime, { onShutdown }, terminal);
      // BOUNDARY: Promise rejection values are unknown until asserted below.
      const outcome = running.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
      terminal.type("\u0003");
      await vi.waitFor(() => expect(onShutdown).toHaveBeenCalledOnce());
      const before = terminal.output.length;
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      expect(terminal.output.length).toBeGreaterThan(before);
      expect(terminal.stops).toBe(0);
      release?.();
      if (rejects) expect(await outcome).toMatchObject({ message: "application cleanup failed" });
      else expect(await outcome).toBeUndefined();
      expect(terminal.stops).toBe(1);
    },
  );

  test.each([false, true])(
    "runs application cleanup after trail discard fails (additional failures: %s)",
    async (additionalFailures) => {
      const base = await createRuntime({
        name: "cleanup-failure-scripted",
        async run() {
          throw new Error("No foreground turn expected");
        },
        steer: consumeSteer,
        async abort() {},
      });
      const trail = await base.startTrail({ title: "Empty cleanup test" });
      const discardFailure = new Error("trail discard failed");
      const applicationFailure = new Error("application cleanup failed");
      const drainFailure = new Error("terminal drain failed");
      const runtime = {
        ...base,
        discardTrailIfEmpty: vi.fn(async () => {
          throw discardFailure;
        }),
      };
      const terminal = createTestTerminal();
      if (additionalFailures)
        Object.defineProperty(terminal, "drainInput", {
          value: async () => {
            throw drainFailure;
          },
        });
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const onShutdown = vi.fn(async () => {
        await gate;
        if (additionalFailures) throw applicationFailure;
      });
      const running = startNoesisTui(
        runtime,
        {
          session: { mode: "resume", trailId: trail.trailId },
          onShutdown,
        },
        terminal,
      );
      // BOUNDARY: Promise rejection values are unknown until asserted below.
      const outcome = running.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
      terminal.type("\u0003");
      await vi.waitFor(() => expect(onShutdown).toHaveBeenCalledOnce());
      expect(runtime.discardTrailIfEmpty).toHaveBeenCalledWith(trail.trailId);
      const before = terminal.output.length;
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      expect(terminal.output.length).toBeGreaterThan(before);
      expect(terminal.stops).toBe(0);
      release?.();
      if (additionalFailures)
        expect(await outcome).toMatchObject({
          errors: [discardFailure, applicationFailure, drainFailure],
        });
      else expect(await outcome).toBe(discardFailure);
      expect(terminal.stops).toBe(1);
    },
  );

  test("Ctrl+C aborts an active turn before startNoesisTui returns", async () => {
    let finishTurn: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const abort = vi.fn(async () => {
      finishTurn?.();
    });
    let emitLate: (() => void) | undefined;
    const runtime = await createRuntime({
      name: "blocking-scripted",
      async run(request, emit) {
        emitLate = () => emit({ type: "delta", text: "SHUTDOWN-LATE-DELTA" });
        markStarted?.();
        await new Promise<void>((resolve) => {
          finishTurn = resolve;
        });
        return {
          text: "",
          provider: request.provider,
          model: request.model,
          outcome: "aborted",
          stopReason: "aborted",
        };
      },
      steer: consumeSteer,
      abort,
    });
    const terminal = createTestTerminal();
    const running = startTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.starts).toBe(1));
    terminal.type("hello\r");
    await started;

    terminal.type("\u0003");

    await vi.waitFor(() => expect(abort).toHaveBeenCalledOnce());
    // Cancellation begins with shutdown; the closing animation must not give the active turn an
    // extra execution window before its abort is requested.
    expect(terminal.stops).toBe(0);

    await expect(running).resolves.toBeUndefined();
    expect(terminal.stops).toBe(1);
    emitLate?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(terminal.output).not.toContain("SHUTDOWN-LATE-DELTA");
  });

  test("detaches after the shutdown grace period when an aborted turn never settles", async () => {
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const abort = vi.fn(async () => undefined);
    const runtime = await createRuntime({
      name: "stuck-scripted",
      async run() {
        markStarted?.();
        return await new Promise<never>(() => undefined);
      },
      steer: consumeSteer,
      abort,
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(runtime, {}, terminal);
    await vi.waitFor(() => expect(terminal.starts).toBe(1));
    terminal.type("hello\r");
    await started;

    terminal.type("\u0003");

    await expect(
      new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("TUI shutdown exceeded one second")), 1_000);
        running.then(
          () => {
            clearTimeout(timeout);
            resolve();
          },
          (cause: unknown) => {
            clearTimeout(timeout);
            reject(cause);
          },
        );
      }),
    ).resolves.toBeUndefined();
    expect(abort).toHaveBeenCalledOnce();
    expect(terminal.stops).toBe(1);
  });
});
