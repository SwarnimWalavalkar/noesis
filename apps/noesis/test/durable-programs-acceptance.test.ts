import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createSecrets } from "../src/secrets.ts";
import { controlledHome, type ControlledHost as Host } from "./support/controlled-home.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const anything = {};
const save = (name: string, ...phases: readonly { readonly source: string; readonly tools?: string[] }[]) =>
  `await tools.programs.save({ mode: "workflow", scope: "global", name: "${name}", description: "Test.",
    inputSchema: {}, outputSchema: {}, phases: ${JSON.stringify(
      phases.map(({ source, tools = [] }, index) => ({
        name: `phase-${String(index)}`,
        description: "Test.",
        source,
        inputSchema: anything,
        outputSchema: anything,
        requiredTools: tools,
      })),
    )} });`;

const home = async () => await controlledHome(cleanups);
const runs = (host: Host) => host.debug.workspace.operational.detachedRuns;
const until = async (assertion: () => Promise<void> | void) =>
  await vi.waitFor(assertion, { timeout: 15_000 });

test("a Program waits for signals across restarts and calls the model only when it has something to say", async () => {
  const { directory, seen, start } = await home();
  await createSecrets(directory).save("hook", "s3cret");
  const first = await start();
  const { trailId } = await first.host.startTrail({ title: "Watch" });
  await first.ask(
    trailId,
    "Watch the build.",
    `${save("watch", {
      source: `const seen = input.seen ?? 0;
        if (run.wake && run.wake.value.state !== "green") return { broke: run.wake.value.state, seen };
        return noesis.wait({ signal: "ci", again: true, value: { seen: run.wake ? seen + 1 : 0 } });`,
    })}
    return await tools.programs.run({ mode: "workflow", scope: "global", name: "watch", input: {}, detached: true });`,
  );
  await until(async () => expect(await runs(first.host).listOpen()).toMatchObject([{ state: "waiting" }]));
  const [run] = await runs(first.host).listOpen();
  await mkdir(join(directory, "triggers"), { recursive: true });
  await writeFile(
    join(directory, "triggers", "ci.md"),
    `---\nsource: webhook\nscheme: github\nsecret: hook\nrun: ${run?.runId ?? ""}\n---\n`,
  );
  const deliver = async (host: Host, deliveryId: string, state: string) =>
    await host.webhooks.receive({
      trigger: "ci",
      deliveryId,
      fileName: "event.json",
      body: Buffer.from(JSON.stringify({ state })),
    });
  // Both may come before the first of them was taken.
  await expect(deliver(first.host, "1", "green")).resolves.toBe("accepted");
  await expect(deliver(first.host, "2", "green")).resolves.toBe("accepted");
  await expect(deliver(first.host, "1", "green")).resolves.toBe("repeated");
  await until(async () => {
    const phases = await first.host.debug.workspace.operational.workflows.listPhases(run?.runId ?? "");
    expect(phases).toMatchObject([{ status: "completed", output: { seen: 2 }, attempt: 3 }]);
  });
  await first.host.shutdown();
  expect(seen).toEqual(["Watch the build."]);

  const second = await start();
  await expect(deliver(second.host, "2", "green")).resolves.toBe("repeated");
  await expect(deliver(second.host, "3", "red")).resolves.toBe("accepted");
  await until(() => expect(seen).toHaveLength(2));
  expect(seen[1]).toContain("The Program watch");
  expect(seen[1]).toContain("<program-result>");
  expect(seen[1]).toMatch(/"broke": "red",\s+"seen": 2/u);
  await until(async () => expect(await runs(second.host).listOpen()).toEqual([]));
  await expect(second.host.webhooks.find("ci")).resolves.toBeUndefined();
}, 60_000);

test("a phase that a restart cut off repeats no effect, and one that failed goes on when it is resumed", async () => {
  const { root, seen, start } = await home();
  const log = join(root, "log");
  const gate = join(root, "gate");
  const append = (word: string) =>
    `await tools.shell.run({ command: ${JSON.stringify(`printf '${word} ' >> ${log}`)} });`;
  const first = await start();
  const { trailId } = await first.host.startTrail({ title: "Cut" });
  await first.ask(
    trailId,
    "Start it.",
    `${save("careful", {
      source: `const fs = await import("node:fs/promises");
        ${append("one")}
        while (!(await fs.access(${JSON.stringify(gate)}).then(() => true, () => false)))
          await new Promise((resolve) => setTimeout(resolve, 20));
        ${append("two")}
        if (!input.fixed) throw new Error("It is not fixed.");
        return null;`,
      tools: ["shell.run"],
    })}
    return await tools.programs.run({ mode: "workflow", scope: "global", name: "careful", input: {}, detached: true });`,
  );
  await until(async () => expect(await readFile(log, "utf8")).toBe("one "));
  await first.host.shutdown();
  await writeFile(gate, "");

  const second = await start();
  await until(() => expect(seen).toHaveLength(2));
  await expect(readFile(log, "utf8")).resolves.toBe("one two ");
  expect(seen[1]).toContain("stopped before it was done");
  expect(seen[1]).toContain("It is not fixed.");
  const [run] = await runs(second.host).listOpen();
  expect(run).toMatchObject({ state: "stopped", status: "paused" });
  await second.ask(
    trailId,
    "Resume it.",
    `return await tools.programs.resume({ runId: ${JSON.stringify(run?.runId)}, correction: { fixed: true } });`,
  );
  await until(async () => expect(await runs(second.host).listOpen()).toEqual([]));
  // Its output was null, so nothing more was said.
  expect(seen).toHaveLength(3);
  await expect(readFile(log, "utf8")).resolves.toBe("one two one two ");
}, 60_000);

test("a trigger runs a Program in place of the model, which hears only what that has to say", async () => {
  const { directory, seen, start } = await home();
  const { host, ask } = await start();
  const { trailId } = await host.startTrail({ title: "Setup" });
  await ask(
    trailId,
    "Save it.",
    `${save("check", { source: "return input.event.count > input.limit ? { count: input.event.count } : null;" })} return 1;`,
  );
  await createSecrets(directory).save("hook", "s3cret");
  await mkdir(join(directory, "triggers"), { recursive: true });
  const trigger = async (name: string, prompt: string) =>
    await writeFile(
      join(directory, "triggers", `${name}.md`),
      `---\nsource: webhook\nscheme: github\nsecret: hook\nprogram: check\ninput: {"limit": 3}\n---\n${prompt}\n`,
    );
  await trigger("loud", "Say why the count is high.");
  await trigger("shown", "");
  const deliver = async (name: string, count: number) =>
    await host.webhooks.receive({
      trigger: name,
      deliveryId: `${name}-${String(count)}`,
      fileName: "event.json",
      body: Buffer.from(JSON.stringify({ count })),
    });
  const states = async (name: string) =>
    (await host.listTriggerRuns(name)).map(({ state, text }) => [state, text]);
  await deliver("loud", 2);
  await until(async () => expect(await states("loud")).toEqual([["completed", "Nothing to report."]]));
  await deliver("shown", 5);
  await until(async () => expect((await states("shown"))[0]?.[1]).toContain('"count": 5'));
  expect(seen).toHaveLength(1);
  await deliver("loud", 7);
  await until(() => expect(seen).toHaveLength(2));
  expect(seen[1]).toMatch(/^Say why the count is high\.\n\n<program-result>/u);
  expect(seen[1]).toContain('"count": 7');
}, 60_000);
