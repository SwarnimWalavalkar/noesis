import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
      run: run?.runId,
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
  const begun = join(root, "begun");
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
        await fs.writeFile(${JSON.stringify(begun)}, "");
        while (!(await fs.access(${JSON.stringify(gate)}).then(() => true, () => false)))
          await new Promise((resolve) => setTimeout(resolve, 20));
        ${append("two")}
        if (!input.fixed) throw new Error("It is not fixed.");
        return null;`,
      tools: ["shell.run"],
    })}
    return await tools.programs.run({ mode: "workflow", scope: "global", name: "careful", input: {}, detached: true });`,
  );
  await until(async () => expect(await readFile(begun, "utf8")).toBe(""));
  await first.host.shutdown();
  await writeFile(gate, "");

  const second = await start();
  await until(() => expect(seen).toHaveLength(2));
  await expect(readFile(log, "utf8")).resolves.toBe("one two ");
  expect(seen[1]).toContain("stopped before it was done");
  expect(seen[1]).toContain("It is not fixed.");
  const [run] = await runs(second.host).listOpen();
  expect(run).toMatchObject({ state: "stopped", status: "paused" });
  // Another session sees it and cannot give it an input.
  const { trailId: other } = await second.host.startTrail({ title: "Other" });
  await expect(
    second.ask(
      other,
      "Resume that one.",
      `const [{ runId }] = await tools.programs.runs({ everywhere: true });
       return await tools.programs.resume({ runId, correction: { fixed: true } }).catch((error) => error.message);`,
    ),
  ).resolves.toContain("belongs to another session");
  await second.ask(
    trailId,
    "Resume it.",
    `return await tools.programs.resume({ runId: ${JSON.stringify(run?.runId)}, correction: { fixed: true } });`,
  );
  await until(async () => expect(await runs(second.host).listOpen()).toEqual([]));
  // Its output was null, so nothing more was said.
  expect(seen).toHaveLength(4);
  await expect(readFile(log, "utf8")).resolves.toBe("one two one two ");
}, 60_000);

test("a later phase keeps what its last round saw, and a failure that is only shown is shown once", async () => {
  const { start } = await home();
  const first = await start();
  const { trailId } = await first.host.startTrail({ title: "Rounds" });
  const notices: string[] = [];
  first.host.followSession(trailId, (frame) => {
    if (frame.type === "event" && frame.event.type === "agent" && frame.event.event.type === "notice")
      notices.push(frame.event.event.text);
  });
  await first.ask(
    trailId,
    "Count.",
    `${save(
      "count",
      { source: "return { count: 0 };" },
      {
        source: `if (input.count === 2) throw new Error("It saw " + input.count + ".");
          return noesis.wait({ until: Date.now(), again: true, value: { count: input.count + 1 } });`,
      },
    )}
    return await tools.programs.run({ mode: "workflow", scope: "global", name: "count", input: {}, detached: true, prompt: "" });`,
  );
  const shown = async (host: Host) =>
    (await host.debug.workspace.operational.messages.listForSession(trailId)).filter(({ content }) =>
      content.includes("It saw 2."),
    ).length;
  await until(async () => expect(await shown(first.host)).toBe(1));
  // Who looks at the session sees it at once.
  await until(() => expect(notices).toEqual(["The Program count stopped. It saw 2."]));
  await first.host.shutdown();
  const second = await start();
  expect(await shown(second.host)).toBe(1);
  // It fails again once it is resumed, which is another end.
  const [run] = await runs(second.host).listOpen();
  expect(run).toMatchObject({ state: "stopped" });
  await second.ask(
    trailId,
    "Resume it.",
    `return await tools.programs.resume({ runId: ${JSON.stringify(run?.runId)} });`,
  );
  await until(async () => expect(await shown(second.host)).toBe(2));
}, 60_000);

test("a phase that a restart cut off does not go on with other tools than it began with", async () => {
  const { directory, root, seen, start } = await home();
  const log = join(root, "log");
  const gate = join(root, "gate");
  const begun = join(root, "begun");
  const first = await start();
  const { trailId } = await first.host.startTrail({ title: "Update" });
  await first.ask(
    trailId,
    "Start it.",
    `${save("updated", {
      source: `await tools.shell.run({ command: ${JSON.stringify(`printf 'one ' >> ${log}`)} });
        if (input.fixed) return null;
        const fs = await import("node:fs/promises");
        await fs.writeFile(${JSON.stringify(begun)}, "");
        while (!(await fs.access(${JSON.stringify(gate)}).then(() => true, () => false)))
          await new Promise((resolve) => setTimeout(resolve, 20));
        return null;`,
      tools: ["shell.run"],
    })}
    return await tools.programs.run({ mode: "workflow", scope: "global", name: "updated", input: {}, detached: true });`,
  );
  await until(async () => expect(await readFile(begun, "utf8")).toBe(""));
  await first.host.shutdown();
  await writeFile(gate, "");
  // Stands in for an update of Noesis that changed a tool.
  const database = new DatabaseSync(join(directory, "database", "noesis.sqlite"));
  database
    .prepare("UPDATE codemode_executions SET catalog_digest = ? WHERE turn_id IS NULL")
    .run("0".repeat(64));
  database.close();

  let ahead = 0;
  const second = await start(() => new Date(Date.now() + ahead));
  // It looks for the same tools for ten minutes, because an MCP server may only be away.
  await until(() => {
    ahead += 61_000;
    expect(seen).toHaveLength(2);
  });
  expect(seen[1]).toContain("The tools of Noesis changed");
  await expect(readFile(log, "utf8")).resolves.toBe("one ");
  const [run] = await runs(second.host).listOpen();
  await second.ask(
    trailId,
    "Resume it.",
    `return await tools.programs.resume({ runId: ${JSON.stringify(run?.runId)}, correction: { fixed: true } });`,
  );
  await until(async () => expect(await runs(second.host).listOpen()).toEqual([]));
  await expect(readFile(log, "utf8")).resolves.toBe("one one ");
}, 60_000);

test("a command that a restart cut in the middle is not run again and ends its run", async () => {
  const { root, seen, start } = await home();
  const log = join(root, "log");
  const first = await start();
  const { trailId } = await first.host.startTrail({ title: "Middle" });
  await first.ask(
    trailId,
    "Start it.",
    `${save("middle", {
      source: `return (await tools.shell.run({ command: ${JSON.stringify(`printf 'one ' >> ${log}; sleep 2`)} })).stdout;`,
      tools: ["shell.run"],
    })}
    return await tools.programs.run({ mode: "workflow", scope: "global", name: "middle", input: {}, detached: true });`,
  );
  await until(async () => expect(await readFile(log, "utf8")).toBe("one "));
  await first.host.shutdown();
  await start();
  await until(() => expect(seen).toHaveLength(2));
  expect(seen[1]).toContain("It cannot be resumed.");
  expect(seen[1]).toContain("This call was interrupted after it had started");
  await expect(readFile(log, "utf8")).resolves.toBe("one ");
}, 60_000);

test("a turn can cancel a run that ended while the turn goes on", async () => {
  const { start } = await home();
  const { host, ask } = await start();
  const { trailId } = await host.startTrail({ title: "Cancel" });
  await expect(
    ask(
      trailId,
      "Start and cancel.",
      `${save("quick", { source: "return 1;" })}
      const { runId } = await tools.programs.run({ mode: "workflow", scope: "global", name: "quick", input: {}, detached: true, prompt: "" });
      while ((await tools.programs.runs({})).find((run) => run.runId === runId).status !== "completed")
        await new Promise((resolve) => setTimeout(resolve, 20));
      return await tools.programs.cancel({ runId });`,
    ),
  ).resolves.toContain('"over"');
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
  // One with a time instead of an event needs no prompt either.
  await ask(trailId, "Save another.", `${save("hello", { source: "return 'Hello.';" })} return 1;`);
  await writeFile(
    join(directory, "triggers", "timed.md"),
    `---\nsource: once\nat: ${new Date().toISOString().slice(0, 19)}Z\nprogram: hello\n---\n`,
  );
  await until(async () => expect(await states("timed")).toEqual([["completed", "Hello."]]));
  expect(seen).toHaveLength(3);
}, 60_000);
