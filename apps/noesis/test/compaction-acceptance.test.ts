import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { initializeNoesisConfig, resolveNoesisConfig } from "@noesis/config";
import { createPiAgentRuntime, createPiAgentRoleRunner } from "@noesis/runtime-pi";
import { createApplicationRuntimeComposition } from "../src/runtime-composition.ts";
import {
  CONTROLLED_PI_MODEL,
  CONTROLLED_PI_PROVIDER,
  controlledToolCallResponse,
  createControlledPiModels,
} from "../../../packages/runtime-pi/test/support/controlled-pi-models.ts";

test.each([undefined, true, false])(
  "uses canonical notebook compaction with autoCompact=%s across restart",
  async (autoCompact) => {
    const home = await mkdtemp(join(tmpdir(), "noesis-compaction-acceptance-"));
    await initializeNoesisConfig(home, {
      schemaVersion: 1,
      agent: { provider: CONTROLLED_PI_PROVIDER, model: CONTROLLED_PI_MODEL },
      context: autoCompact === undefined ? { tokenBudget: 50_000 } : { tokenBudget: 50_000, autoCompact },
    });
    const compactorInputs: string[] = [];
    const foregroundInputs: string[] = [];
    const largeInput = "user-history-".repeat(5_000);
    const largeAnswer = "assistant-history-".repeat(6_000);
    const controlled = createControlledPiModels({
      respond: (request) => {
        if (request.systemPrompt.includes("role: session_compactor")) {
          compactorInputs.push(request.lastUserText);
          return JSON.stringify({
            notes: [{ kind: "fact", text: `Continuity marker ${compactorInputs.length}.` }],
          });
        }
        if (request.systemPrompt.startsWith("Noesis protected role:"))
          return '{"observation":{"kind":"other","reason":"No learning."},"decision":"no_change","reason":"No change."}';
        foregroundInputs.push(JSON.stringify(request.context.messages));
        return request.lastUserText === largeInput ? largeAnswer : "Continued using the notebook.";
      },
    });
    const openRuntime = async () =>
      await createApplicationRuntimeComposition({
        config: await resolveNoesisConfig({ home, env: {} }),
        resolveModelContext: () => ({ contextWindow: 200_000, maxOutputTokens: 1_000 }),
        createAgent: (codeExecution) => createPiAgentRuntime(home, controlled.models, { codeExecution }),
        createRoleRunner: (configurations) =>
          createPiAgentRoleRunner(home, controlled.models, configurations),
      });
    let runtime = await openRuntime();
    try {
      const trail = await runtime.startTrail({ title: "Notebook acceptance" });
      const first = await runtime.debug.runTurn(trail.trailId, largeInput);
      expect(first.output).toBe(largeAnswer);
      expect(compactorInputs).toHaveLength(0);
      const originalTranscript = await runtime.getTranscript(trail.trailId);

      if (autoCompact === false) {
        await expect(runtime.debug.runTurn(trail.trailId, "Continue.")).rejects.toThrow(
          "automatic compaction is disabled. Run /compact",
        );
        expect(compactorInputs).toHaveLength(0);
        expect(foregroundInputs).toHaveLength(1);
        expect(
          await runtime.debug.workspace.operational.contextCheckpoints.getActive(trail.trailId),
        ).toBeUndefined();
        expect(await runtime.getTranscript(trail.trailId)).toEqual(originalTranscript);
        await runtime.compact(trail.trailId);
      }

      const second = await runtime.debug.runTurn(trail.trailId, "Continue.");
      expect(compactorInputs).toHaveLength(1);
      const firstCheckpoint = second.frozenTurnPlan?.contextCheckpoint;
      expect(firstCheckpoint?.notes?.[0]?.summaryKind).toBe("note_delta");
      expect(firstCheckpoint?.summary).toContain("Continuity marker 1.");
      expect(foregroundInputs.at(-1)).toContain("SESSION CONTINUITY NOTEBOOK");
      expect(foregroundInputs.at(-1)).not.toContain(largeInput);
      expect(compactorInputs[0]).toContain(largeInput);
      expect(compactorInputs[0]).toContain(largeAnswer);

      await runtime.compact(trail.trailId);
      expect(compactorInputs).toHaveLength(2);
      expect(compactorInputs[1]).not.toContain("Continuity marker 1.");
      expect(compactorInputs[1]).not.toContain(largeInput);
      const lineage = await runtime.debug.workspace.operational.contextCheckpoints.lineage(
        (await runtime.debug.workspace.operational.contextCheckpoints.getActive(trail.trailId))
          ?.checkpointId ?? "",
      );
      expect(lineage).toHaveLength(2);
      expect(lineage[0]?.summary).toContain("Continuity marker 1.");
      const fullTranscript = await runtime.getTranscript(trail.trailId);
      expect(fullTranscript).toEqual(expect.arrayContaining([...originalTranscript]));
      await runtime.shutdown();

      runtime = await openRuntime();
      await runtime.resumeTrail(trail.trailId);
      expect(await runtime.getTranscript(trail.trailId)).toEqual(fullTranscript);
      const preview = await runtime.inspectContext?.(trail.trailId);
      expect(preview?.source).toBe("preview");
      const notebook = preview?.components.find((part) => part.label === "Session notebook");
      expect(notebook?.content).toContain("Continuity marker 1.");
      expect(notebook?.content).toContain("Continuity marker 2.");
      expect(compactorInputs).toHaveLength(2);
      const resumed = await runtime.debug.runTurn(trail.trailId, "Continue after restart.");
      expect(resumed.frozenTurnPlan?.contextCheckpoint?.summary).toBe(notebook?.content);
      expect(resumed.frozenTurnPlan?.contextCheckpoint?.notes).toHaveLength(2);
      expect(foregroundInputs.at(-1)).toContain("Continuity marker 1.");
      expect(foregroundInputs.at(-1)).toContain("Continuity marker 2.");
      expect(compactorInputs).toHaveLength(2);
    } finally {
      await runtime.shutdown();
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

test("a later turn gets earlier calls as they were, and after compaction only what was called", async () => {
  const home = await mkdtemp(join(tmpdir(), "noesis-past-calls-acceptance-"));
  await initializeNoesisConfig(home, {
    schemaVersion: 1,
    agent: { provider: CONTROLLED_PI_PROVIDER, model: CONTROLLED_PI_MODEL },
  });
  const steps = [
    ["execute", { source: "return { channels: 'general '.repeat(40) };" }],
    ["shell", { command: "node -e \"setTimeout(() => console.log('x'.repeat(40000)), 1000)\"" }],
    ["execute", { source: "throw new Error('channel not found');" }],
  ] as const;
  type Messages = Parameters<
    NonNullable<NonNullable<Parameters<typeof createControlledPiModels>[0]>["respond"]>
  >[0]["context"]["messages"];
  const requests: Messages[] = [];
  let steered: Promise<unknown> | undefined;
  const controlled = createControlledPiModels({
    respond: async ({ context, systemPrompt }) => {
      if (systemPrompt.includes("role: session_compactor"))
        return JSON.stringify({ notes: [{ kind: "fact", text: "Slack was explored." }] });
      if (systemPrompt.startsWith("Noesis protected role:"))
        return '{"observation":{"kind":"other","reason":"No learning."},"decision":"no_change","reason":"No change."}';
      requests.push([...context.messages]);
      const step = steps[requests.length - 1];
      // Sent while the shell command runs, because a call that waits is skipped for it.
      if (requests.length === 2)
        steered = new Promise((resolve) => setTimeout(resolve, 500)).then(() =>
          runtime.interact(trailId, { type: "steer", text: "Only the public ones." }),
        );
      return step ? controlledToolCallResponse(step[0], step[1], `call-${requests.length}`) : "Done.";
    },
  });
  const runtime = await createApplicationRuntimeComposition({
    config: await resolveNoesisConfig({ home, env: {} }),
    resolveModelContext: () => ({ contextWindow: 200_000, maxOutputTokens: 1_000 }),
    createAgent: (codeExecution) => createPiAgentRuntime(home, controlled.models, { codeExecution }),
    createRoleRunner: (configurations) => createPiAgentRoleRunner(home, controlled.models, configurations),
  });
  const callsOf = (messages: Messages = []) =>
    messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((part) => (part.type === "toolCall" ? [[part.name, part.arguments]] : []))
        : [],
    );
  const resultsOf = (messages: Messages = []) =>
    messages.flatMap((message) =>
      message.role === "toolResult"
        ? message.content.map((part) => [part.type === "text" ? part.text : "", message.isError])
        : [],
    );
  const { trailId } = await runtime.startTrail({ title: "Past calls" });
  try {
    await runtime.interact(trailId, { type: "submit", text: "Look at the channels." });
    await vi.waitFor(
      async () => expect(await runtime.getTrail(trailId)).toMatchObject({ status: "idle", turns: [{}] }),
      10_000,
    );
    await steered;
    const seen = resultsOf(requests.at(-1));
    expect(seen).toHaveLength(3);
    expect(seen[1]?.[0]).toContain("fullOutputPath");

    await runtime.debug.runTurn(trailId, "And now?");
    const later = requests.at(-1);
    expect(later?.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "toolResult",
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "user",
    ]);
    expect(callsOf(later)).toEqual(steps);
    expect(resultsOf(later)).toEqual(seen);

    const fork = await runtime.forkTrail((await runtime.forkTrail(trailId)).trailId);
    await runtime.debug.runTurn(fork.trailId, "The same, elsewhere.");
    expect(resultsOf(requests.at(-1))).toEqual(seen);
    expect(requests.at(-1)?.map(({ role }) => role)).toEqual([
      ...(later ?? []).map(({ role }) => role),
      "assistant",
      "user",
    ]);

    // A result whose full text could not be kept does not name a file for it.
    const saved = String(seen[1]?.[0]).match(/"fullOutputPath":"([^"]+)"/u)?.[1] ?? "";
    await rename(saved, `${saved}.gone`);
    await runtime.debug.runTurn(fork.trailId, "Again.");
    expect(resultsOf(requests.at(-1))[1]?.[0]).toContain('"recoveryAvailable":false');

    await runtime.compact(trailId);
    await runtime.debug.runTurn(trailId, "And after compaction?");
    expect(
      requests
        .at(-1)
        ?.slice(0, 2)
        .map(({ role }) => role),
    ).toEqual(["user", "assistant"]);
    expect(callsOf(requests.at(-1))).toEqual(steps);
    expect(resultsOf(requests.at(-1))).toEqual([
      [expect.stringMatching(/^completed, \d+ bytes\. The result is no longer in context\.$/u), false],
      [expect.stringMatching(/^completed, \d+ KB\./u), false],
      ["channel not found", true],
    ]);
  } finally {
    await runtime.shutdown();
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
