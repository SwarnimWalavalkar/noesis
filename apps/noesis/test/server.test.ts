import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { connectToServer } from "@noesis/client";
import { resolveNoesisConfig } from "@noesis/config";
import { createConditionalObject, type JsonObject } from "@noesis/domain";
import {
  PROTOCOL_VERSION,
  type ActionApprovalResult,
  type NoesisClientPort,
  type SessionFrame,
  type SubAgentFrame,
  type UnattendedState,
} from "@noesis/protocol";
import { CAPABILITY_REFLECTION_JOB_KIND } from "@noesis/runtime";
import { createPiModelServices } from "@noesis/runtime-pi";
import { startNoesisTui } from "@noesis/tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import {
  controlledToolCallResponse,
  createControlledPiModels,
  type ControlledPiPrompt,
} from "../../../packages/runtime-pi/test/support/controlled-pi-models.ts";
import { createTestTerminal } from "../../../packages/tui/test/support/test-terminal.ts";
import { chooseProject } from "../src/client-session.ts";
import { createApplicationHost } from "../src/host.ts";
import { listenForClients, listenForDevices, serverSocketPath } from "../src/server.ts";
import { runPrompt } from "../src/run-prompt.ts";
import { createServerTokens } from "../src/server-tokens.ts";
import { researchLoopControlledResponse } from "./support/research-loop-controlled-response.ts";

const mcpFixture = join(import.meta.dirname, "../../../packages/mcp/test/fixtures/server.mjs");
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** Real hosts of one home on a real socket, with a controlled provider in place of the network. */
async function startServer(
  respond: (prompt: ControlledPiPrompt) => Promise<string | ReturnType<typeof controlledToolCallResponse>>,
  options: {
    readonly idleSessionMs?: number;
    readonly review?: (prompt: ControlledPiPrompt) => string;
    readonly triggers?: { readonly now: () => Date; readonly checkMs: number };
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "noesis-srv-")));
  cleanups.push(async () => await rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const services = await createPiModelServices(home);
  const model = services.catalog.getModels("anthropic")[0];
  if (!model) throw new Error("Expected a catalog model");
  const route = { provider: model.provider, model: model.id };
  const controlled = createControlledPiModels(
    createConditionalObject({
      route,
      respond: async (prompt: ControlledPiPrompt) =>
        prompt.systemPrompt.includes("role:") && !prompt.systemPrompt.includes("role: session_compactor")
          ? researchLoopControlledResponse(prompt)
          : await respond(prompt),
    })
      .addOptional(options.review ? { review: options.review } : undefined)
      .finish(),
  );
  const startHost = async () => {
    const started = await createApplicationHost(await resolveNoesisConfig({ home, env: {}, cli: route }), {
      ...options,
      services: { ...services, models: controlled.models },
    });
    cleanups.push(started.shutdown);
    return started;
  };
  const host = await startHost();
  const socketPath = serverSocketPath(home);
  const logged: string[] = [];
  const listen = async (served = host) => {
    const server = await listenForClients(served, socketPath, (line) => logged.push(line));
    cleanups.push(server.close);
    return server;
  };
  const connect = async () => {
    const connection = await connectToServer(socketPath);
    if (!connection) throw new Error("Expected a running server");
    cleanups.push(async () => connection.close());
    return connection;
  };
  return { root, home, host, startHost, socketPath, logged, listen, connect };
}

function follow(port: NoesisClientPort, sessionId: string, after?: number) {
  const frames: SessionFrame[] = [];
  const stop = port.followSession(sessionId, (frame) => frames.push(frame), after);
  const events = () => frames.flatMap((frame) => (frame.type === "event" ? [frame.event] : []));
  const settled = async (turns = 1) =>
    await vi.waitFor(
      () => expect(events().filter(({ type }) => type === "turn-settled")).toHaveLength(turns),
      { timeout: 10_000 },
    );
  const queued = async (text: string) =>
    await vi.waitFor(() =>
      expect(events()).toContainEqual(
        expect.objectContaining({
          type: "state",
          snapshot: expect.objectContaining({ pending: [expect.objectContaining({ text })] }),
        }),
      ),
    );
  return { frames, stop, settled, queued };
}

/** Streaming text is sent live only, and a replay keeps just the newest state and tool progress. */
const replayable = (frames: readonly SessionFrame[]) =>
  frames.filter(
    (frame) =>
      frame.type === "event" &&
      (frame.event.type === "turn-started" ||
        frame.event.type === "turn-settled" ||
        (frame.event.type === "agent" &&
          ["tool-start", "tool-end", "assistant-message"].includes(frame.event.event.type))),
  );

describe.skipIf(process.platform === "win32")("Noesis server", () => {
  test("two clients follow one turn that outlives a client and a lost connection", async () => {
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const { home, host, socketPath, listen, connect } = await startServer(
      async ({ context, lastUserText }) => {
        if (lastUserText.includes("And 43?")) return "That is 85.";
        if (context.messages.at(-1)?.role !== "toolResult")
          return controlledToolCallResponse("execute", { source: "return 40 + 2;" }, "sum");
        reached.resolve();
        await held.promise;
        return "The sum is 42.";
      },
    );
    await expect(connectToServer(socketPath)).resolves.toBeUndefined();
    const server = await listen();
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
    await expect(listen()).rejects.toThrow("Another program is listening");
    const [one, two, late] = [await connect(), await connect(), await connect()];
    expect(one.port.handshake).toStrictEqual({ ...host.handshake, protocolVersion: PROTOCOL_VERSION, home });

    const { trailId } = await one.port.startTrail({ title: "Served" });
    const before = await one.port.readSession(trailId);
    const first = follow(one.port, trailId);
    const second = follow(two.port, trailId, before.sequence);
    await expect(one.port.discardTrailIfEmpty(trailId)).resolves.toBe(false);
    await one.port.interact(trailId, { type: "submit", text: "Add 40 and 2." });
    await reached.promise;
    // A client that arrives mid-turn gets the settled past, then the whole running turn as events.
    const midTurn = await late.port.readSession(trailId);
    expect(midTurn).toMatchObject({ transcript: [], interaction: { phase: "running" } });
    const third = follow(late.port, trailId, midTurn.sequence);
    await vi.waitFor(() => expect(replayable(third.frames)).toEqual(replayable(first.frames)));

    // One client leaves for good. The others lose their connection and miss a message being queued.
    one.close();
    await server.close();
    await host.interact(trailId, { type: "submit", text: "And 43?" });
    await listen();
    await Promise.all([second.queued("And 43?"), third.queued("And 43?")]);
    held.resolve();
    await Promise.all([second.settled(2), third.settled(2)]);
    expect(replayable(second.frames)).toHaveLength(8);
    expect(replayable(third.frames)).toEqual(replayable(second.frames));
    const numbers = second.frames.flatMap((frame) => (frame.type === "event" ? [frame.sequence] : []));
    expect(numbers).toEqual([...new Set(numbers)].sort((left, right) => left - right));
    expect(second.frames).toEqual(expect.arrayContaining(first.frames));

    const after = await two.port.readSession(trailId);
    expect(after.transcript.map((entry) => (entry.kind === "action" ? entry.name : entry.text))).toEqual([
      "Add 40 and 2.",
      "execute",
      "The sum is 42.",
      "And 43?",
      "That is 85.",
    ]);

    const send = async (path: string, body: string) =>
      await new Promise<unknown>((resolve, reject) => {
        const outgoing = request({ socketPath, method: "POST", path, agent: false }, (response) => {
          text(response).then((reply) => {
            const parsed: unknown = JSON.parse(reply);
            resolve({ status: response.statusCode, body: parsed });
          }, reject);
        });
        outgoing.once("error", reject);
        outgoing.end(body);
      });
    const refused = (status: number, code: string) => ({
      status,
      body: { error: { code, message: expect.any(String) } },
    });
    await expect(send("/getTrail", "[")).resolves.toEqual(refused(400, "invalid-request"));
    await expect(send("/getTrail", '["a", "b"]')).resolves.toEqual(refused(400, "invalid-request"));
    await expect(send("/constructor", "[]")).resolves.toEqual(refused(404, "unknown-route"));
    await expect(two.port.getTrail("none")).rejects.toMatchObject({
      code: "not-found",
      message: "Trail not found: none",
    });
    await expect(two.port.inspectSkill(trailId, "none")).resolves.toBeUndefined();

    await host.shutdown();
    await vi.waitFor(() => expect(second.frames.at(-1)).toEqual({ type: "ended", reason: "closed" }));
  }, 30_000);

  test("two TUIs share a turn, its questions, and its queue", async () => {
    const secret = "wire-secret-value";
    const releaseWorker = Promise.withResolvers<void>();
    const steps: string[] = [];
    const { host, logged, listen, connect } = await startServer(
      async ({ context, lastUserText, systemPrompt }) => {
        if (systemPrompt.includes("subagent inside Noesis")) {
          await releaseWorker.promise;
          return "Worker result: violet";
        }
        const execute = (source: string, id: string) => {
          steps.push(id);
          return controlledToolCallResponse("execute", { source }, id);
        };
        const last = context.messages.at(-1);
        if (lastUserText.includes("Say goodbye.")) return "Goodbye to both.";
        if (lastUserText.includes("<system-reminder>") && last?.role !== "toolResult")
          return execute(
            `const server = { scope: "global", name: "controlled" };
            await tools.mcp.configure({ ...server, config: {
              type: "local", command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(mcpFixture)}],
              environment: { CONTROLLED_SECRET: "NOESIS_WIRE_TEST_TOKEN" },
            } });
            return (await tools.mcp.authenticate(server)).ready;`,
            "sign-in",
          );
        if (last?.role !== "toolResult")
          return execute(
            'return await agents.spawn({ name: "worker", prompt: "Find the color." });',
            "spawn",
          );
        if (last.toolCallId !== "spawn") return "Both clients saw this.";
        // The worker's result waits for this turn before the turn goes on, so it arrives as a reminder.
        releaseWorker.resolve();
        await vi.waitFor(
          async () => {
            const [session] = await host.listTrailSummaries();
            const worker = (await host.readSubAgents(session?.trailId ?? "")).agents[0];
            const messages = await host.debug.workspace.operational.subAgents.listMessages(
              worker?.agentId ?? "",
            );
            expect(messages.some(({ kind, status }) => kind === "completion" && status !== "accepted")).toBe(
              true,
            );
          },
          { timeout: 5_000 },
        );
        return execute("return 1;", "continue");
      },
    );
    await listen();
    const { port: client } = await connect();
    const attach = async (options: Parameters<typeof startNoesisTui>[1]) => {
      const terminal = createTestTerminal();
      const { port } = await connect();
      const running = startNoesisTui(port, { ...options, attached: true }, terminal, async () => undefined);
      const shows = async (text: string) =>
        await vi.waitFor(() => expect(terminal.output).toContain(text), { timeout: 10_000 });
      return { terminal, running, shows };
    };
    const first = await attach({});
    await first.shows("● IDLE");
    first.terminal.type("Use a worker, then sign in.\r");
    const form = await vi.waitFor(
      async () => {
        const [request] = await client.listRequests();
        if (request?.kind !== "form") throw new Error("Expected the credential form");
        return request;
      },
      { timeout: 15_000 },
    );
    await first.shows("NOESIS_WIRE_TEST_TOKEN");

    // The reminder was already delivered. A client that arrives now still gets it, exactly once.
    const trailId = (await client.listTrailSummaries())[0]?.trailId ?? "";
    const view = await client.readSession(trailId);
    expect(view.transcript).toEqual([]);
    const late = follow(client, trailId, view.sequence);
    const second = await attach({ session: { mode: "resume", trailId } });
    await second.shows("Use a worker, then sign in.");
    await second.shows("NOESIS_WIRE_TEST_TOKEN");

    // A bad answer is turned down and leaves the request waiting for a good one.
    const answer = async (values: Record<string, string>) =>
      await client.answerRequest(form.requestId, { kind: "form", result: { action: "accept", values } });
    await expect(answer({})).resolves.toMatchObject({ status: "invalid" });
    await expect(client.listRequests()).resolves.toHaveLength(1);
    const beforeAnswer = first.terminal.output.length;
    first.terminal.type(`${secret}\r`);
    await Promise.all([late.settled(), first.shows("Both clients saw this.")]);
    // The form closed here too, and no longer covers the reminder.
    await second.shows("Both clients saw this.");
    await second.shows("Worker result: violet");
    await expect(answer({ NOESIS_WIRE_TEST_TOKEN: "late" })).resolves.toEqual({ status: "already-answered" });
    // The answer is heard before the list without the request arrives, and the form stays closed.
    expect(first.terminal.output.slice(beforeAnswer)).not.toContain("NOESIS_WIRE_TEST_TOKEN");
    expect(steps).toEqual(["spawn", "continue", "sign-in"]);
    expect(
      late.frames.filter((frame) => frame.type === "event" && frame.event.type === "reminder-delivered"),
    ).toHaveLength(1);

    // The client that started the session quits, and the one that joined it goes on in the same one.
    first.terminal.type("/quit\n");
    await first.running;
    second.terminal.type("Say goodbye.\r");
    await second.shows("Goodbye to both.");
    const beforeRedraw = second.terminal.output.length;
    second.terminal.resize(100, 60);
    await vi.waitFor(() => expect(second.terminal.output.slice(beforeRedraw)).toContain("Goodbye to both."));
    const screen = second.terminal.output.slice(beforeRedraw);
    for (const shown of ["Use a worker, then sign in.", "Both clients saw this.", "Goodbye to both."])
      expect(screen.split(shown)).toHaveLength(2);

    // What the inspectors read is the same on both sides of the socket.
    const agentId = (await host.readSubAgents(trailId)).agents[0]?.agentId ?? "";
    const executionId = (await host.listExecutions(trailId))[0]?.executionId ?? "";
    const reads = [
      async (port: NoesisClientPort) => await port.readSession(trailId),
      async (port: NoesisClientPort) => await port.listTrailSummaries(),
      async (port: NoesisClientPort) => await port.inspectContext(trailId),
      async (port: NoesisClientPort) => await port.readSubAgents(trailId),
      async (port: NoesisClientPort) => await port.inspectSubAgent(trailId, agentId),
      async (port: NoesisClientPort) => await port.getSubAgentTranscript(trailId, agentId),
      async (port: NoesisClientPort) => await port.listExecutions(trailId),
      async (port: NoesisClientPort) => await port.inspectExecution(trailId, executionId),
      async (port: NoesisClientPort) => await port.listSkills(trailId),
      async (port: NoesisClientPort) => await port.inspectSkill(trailId, "noesis"),
      async (port: NoesisClientPort) => await port.listPrograms(trailId),
      async (port: NoesisClientPort) => await port.listModelRoutes(),
      async (port: NoesisClientPort) => await port.providerAuthStatus("anthropic"),
      async (port: NoesisClientPort) => await port.listLearningActivity(trailId),
      async (port: NoesisClientPort) => await port.inspectLearning(trailId),
      async (port: NoesisClientPort) => ({
        ...(await port.inspectLearningAudit(trailId)),
        generatedAt: "now",
      }),
      async (port: NoesisClientPort) => await port.listMcpServers(trailId),
      async (port: NoesisClientPort) => await port.inspectMcpServer(trailId, "global", "controlled"),
    ];
    for (const read of reads) expect(await read(client)).toStrictEqual(await read(host));
    await client.mutateMcp(trailId, { type: "reconnect", scope: "global", name: "controlled" });

    second.terminal.type("/quit\n");
    await second.running;
    expect(JSON.stringify([late.frames, logged])).not.toContain(secret);
  }, 60_000);

  test("two projects share a server and its global MCP server, keep to their own, and survive a restart", async () => {
    const releaseWorker = Promise.withResolvers<void>();
    const instructions = new Map<string, string>();
    // Each message is the code to run, and the answer is what it returned.
    const { root, home, host, startHost, listen, connect } = await startServer(
      async ({ context, lastUserText, systemPrompt }) => {
        if (systemPrompt.includes("subagent inside Noesis")) {
          await releaseWorker.promise;
          return "Worker done";
        }
        instructions.set(lastUserText, systemPrompt);
        const last = context.messages.at(-1);
        return last?.role === "toolResult"
          ? `Returned ${JSON.stringify(last.content)}`
          : controlledToolCallResponse("execute", { source: lastUserText }, `call-${randomUUID()}`);
      },
      { idleSessionMs: 1_500 },
    );
    cleanups.push(async () => void vi.unstubAllEnvs());
    const starts = async (name: string): Promise<readonly number[]> =>
      (await readFile(join(root, `${name}.starts`), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map(Number);
    const mcpServer = (name: string) => {
      vi.stubEnv(`NOESIS_TEST_${name.toUpperCase()}_STARTS`, join(root, `${name}.starts`));
      return JSON.stringify({
        servers: {
          [name === "shared" ? "shared" : "own"]: {
            type: "local",
            command: process.execPath,
            args: [mcpFixture],
            environment: { CONTROLLED_STARTUP_MARKER: `NOESIS_TEST_${name.toUpperCase()}_STARTS` },
          },
        },
      });
    };
    await writeFile(join(home, "mcp.json"), mcpServer("shared"));
    let server = await listen();
    const open = async (name: string) => {
      const directory = join(root, name);
      await mkdir(join(directory, ".pi", "skills", "local-notes"), { recursive: true });
      await writeFile(
        join(directory, ".pi", "skills", "local-notes", "SKILL.md"),
        `---\nname: local-notes\ndescription: Notes of ${name}.\n---\nRead them.\n`,
      );
      await mkdir(join(directory, ".noesis"));
      await writeFile(join(directory, ".noesis", "mcp.json"), mcpServer(name));
      await writeFile(join(directory, "here.txt"), `file of ${name}`);
      const { port } = await connect();
      const { trailId } = await port.startTrail({ title: name, directory });
      const run = async (source: string): Promise<string> => {
        const { sequence } = await port.readSession(trailId);
        const { settled, stop } = follow(port, trailId, sequence);
        await port.interact(trailId, { type: "submit", text: source });
        await settled();
        stop();
        const last = (await port.getTranscript(trailId)).at(-1);
        return last?.kind === "message" ? last.text : "";
      };
      const skills = async () => (await port.listSkills(trailId)).map((skill) => skill.name);
      return { name, directory, port, trailId, run, skills };
    };
    const [alpha, beta] = [await open("alpha"), await open("beta")];
    await alpha.port.trustProject(alpha.directory);
    expect(await alpha.skills()).toContain("local-notes");
    expect(await beta.skills()).not.toContain("local-notes");

    const objectSchema = (properties: JsonObject) =>
      JSON.stringify({ type: "object", properties, additionalProperties: false });
    const look = (name: string) => `await tools.programs.save({ mode: "script", name: "where",
      description: "Names the project.", source: "return { project: '${name}' };", requiredTools: [],
      inputSchema: ${objectSchema({})}, outputSchema: ${objectSchema({ project: { type: "string" } })} });
      return [await tools.shell.run({ command: "pwd" }), await tools.files.read({ path: "here.txt" }),
        await tools.mcp["shared.roots"]({})];`;
    // Once the server asked for a project's root, the calls of the two projects take turns.
    for (const { run } of [alpha, beta]) await run('return await tools.mcp["shared.roots"]({});');
    const looked = await Promise.all([alpha, beta].map(async ({ name, run }) => await run(look(name))));
    const ran = await Promise.all(
      [alpha, beta].map(
        async ({ run }) =>
          await run('return await tools.programs.run({ mode: "script", name: "where", input: {} });'),
      ),
    );
    for (const [index, [own, other]] of [
      [alpha, beta],
      [beta, alpha],
    ].entries()) {
      if (!own || !other) throw new Error("Expected two projects");
      for (const shown of [own.directory, `file of ${own.name}`, pathToFileURL(own.directory).href])
        expect(looked[index]).toContain(shown);
      expect(looked[index]).not.toContain(other.name);
      expect(ran[index]).toContain(own.name);
      expect(ran[index]).not.toContain(other.name);
      expect(await own.port.listPrograms(own.trailId)).toHaveLength(1);
      const listed = await own.port.listTrailSummaries({ directory: own.directory });
      expect(listed).toMatchObject([{ trailId: own.trailId, turnCount: 3, messageCount: 6 }]);
      expect(listed[0]?.preview).toContain(own.name);
      // What a turn was told, and what learns from it, are of its own project too.
      expect(instructions.get(look(own.name))?.includes("Notes of")).toBe(own === alpha);
      const jobs = await host.debug.workspace.jobs.list({
        kind: CAPABILITY_REFLECTION_JOB_KIND,
        payloadSessionId: own.trailId,
      });
      expect(jobs.length).toBeGreaterThan(0);
      for (const job of jobs) expect(job.payload).toMatchObject({ project: { root: own.directory } });
    }
    expect(instructions.get(look("alpha"))).toContain("Notes of alpha");
    await expect(alpha.port.listTrailSummaries()).resolves.toHaveLength(2);
    await expect(alpha.port.listProjects()).resolves.toHaveLength(2);

    // One project's subagent is out of reach of the other.
    const feeds = [alpha, beta].map(({ port, trailId }) => {
      const frames: SubAgentFrame[] = [];
      cleanups.push(async () => stop());
      const stop = port.followSubAgents(trailId, (frame) => frames.push(frame));
      return { frames, stop };
    });
    await alpha.run('return await agents.spawn({ name: "worker", prompt: "Wait." });');
    const worker = (await alpha.port.readSubAgents(alpha.trailId)).agents[0];
    const task = (await alpha.port.inspectSubAgent(alpha.trailId, worker?.agentId ?? "")).tasks[0];
    const refused = await beta.run(`const tried = [];
      for (const call of [
        () => tools.agents.close({ agentId: "${worker?.agentId ?? ""}" }),
        () => tools.agents.cancel({ taskId: "${task?.taskId ?? ""}" }),
        async () => { const { status } = await tools.agents.wait({ taskId: "${task?.taskId ?? ""}", timeoutMs: 50 }); return status; },
      ]) tried.push(await call().then(() => "allowed", (error) => String(error)));
      return tried;`);
    expect(refused.match(/is unavailable|does not exist/gu)).toHaveLength(3);
    expect((await alpha.port.readSubAgents(alpha.trailId)).agents[0]).toMatchObject({ status: "running" });
    releaseWorker.resolve();
    await vi.waitFor(async () =>
      expect((await alpha.port.readSubAgents(alpha.trailId)).agents[0]?.status).toBe("idle"),
    );
    expect(feeds.map(({ frames }) => frames.length > 0)).toEqual([true, false]);

    // Trust is granted whole or not at all.
    const betaConfig = join(beta.directory, ".noesis", "mcp.json");
    await writeFile(betaConfig, "{");
    await expect(beta.port.trustProject(beta.directory)).rejects.toThrow();
    expect(await beta.skills()).not.toContain("local-notes");
    await writeFile(betaConfig, mcpServer("beta"));
    await beta.port.trustProject(beta.directory);
    expect(await beta.skills()).toContain("local-notes");
    expect(await beta.run('return await tools.mcp["own.roots"]({});')).toContain(beta.directory);

    // A project nobody uses closes, and its session picks up where it was. The global server stays.
    for (const { stop } of feeds) stop();
    const isRunning = (pid: number): boolean => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    await vi.waitFor(
      async () => {
        const own = [...(await starts("alpha")), ...(await starts("beta"))];
        expect(own.length).toBeGreaterThanOrEqual(2);
        expect(own.filter(isRunning)).toEqual([]);
      },
      { timeout: 10_000 },
    );
    expect(await alpha.run('return await tools.mcp["own.roots"]({});')).toContain(alpha.directory);
    expect((await alpha.port.getTrail(alpha.trailId)).turns.length).toBeGreaterThan(3);
    const [shared, ...again] = await starts("shared");
    expect(again).toEqual([]);
    expect(isRunning(shared ?? 0)).toBe(true);

    // The server restarts under a TUI whose session is still empty, and so is gone.
    const terminal = createTestTerminal();
    const { port } = await connect();
    const running = startNoesisTui(port, { directory: beta.directory, attached: true }, terminal);
    const shows = async (text: string) =>
      await vi.waitFor(() => expect(terminal.output).toContain(text), { timeout: 10_000 });
    await shows("● IDLE");
    await host.shutdown();
    await server.close();
    const restarted = await startHost();
    server = await listen(restarted);
    await shows("The last session no longer exists, so this is a new one.");
    terminal.type('return (await tools.shell.run({ command: "cat here.txt" })).output;\r');
    await shows("file of beta");
    // The first client notices the new server too, and grants it the same trust.
    expect(await alpha.run("return 6 * 7;")).toContain("42");
    expect(await alpha.skills()).toContain("local-notes");
    terminal.type("/quit\n");
    await running;

    // The user renames a project. Its session goes on in the new directory once they say so.
    const renamed = join(root, "renamed");
    await expect(alpha.port.moveTrail(alpha.trailId, beta.directory)).rejects.toThrow("still exists");
    await rename(alpha.directory, renamed);
    await expect(alpha.port.resumeTrail(alpha.trailId)).rejects.toMatchObject({ code: "directory-missing" });
    await alpha.port.moveTrail(alpha.trailId, renamed);
    await expect(alpha.port.resumeTrail(alpha.trailId)).resolves.toMatchObject({ projectRoot: renamed });
    expect(await alpha.run('return await tools.files.read({ path: "here.txt" });')).toContain(
      "file of alpha",
    );
    await expect(alpha.port.listTrailSummaries({ directory: renamed })).resolves.toHaveLength(1);
    const [firstTurn] = await restarted.debug.workspace.operational.messages.listForSession(alpha.trailId);
    const plan = await restarted.debug.turnPlans.get(alpha.trailId, String(firstTurn?.metadata["turnId"]));
    expect(plan?.project?.root).toBe(alpha.directory);

    await restarted.shutdown();
    await server.close();
  }, 90_000);

  test("a client on another device needs the token, picks a project of the server, and sends its files", async () => {
    const prompts: ControlledPiPrompt[] = [];
    const { root, home, host, logged } = await startServer(async (prompt) => {
      prompts.push(prompt);
      return "Seen.";
    });
    const project = join(root, "project");
    await mkdir(project);
    const known = await host.startTrail({ title: "Known", directory: project });
    const there = follow(host, known.trailId);
    await host.interact(known.trailId, { type: "submit", text: "Work here." });
    await there.settled();
    const old = await createServerTokens(home).own();
    await createServerTokens(home).save("http://elsewhere", "for-elsewhere");
    const token = await createServerTokens(home).renew();
    expect(token).not.toBe(old);
    expect(await createServerTokens(home).own()).toBe(token);
    expect(await createServerTokens(home).read("http://elsewhere")).toBe("for-elsewhere");
    expect((await stat(join(home, "server-token.json"))).mode & 0o777).toBe(0o600);
    const network = { host: "127.0.0.1", address: "127.0.0.1", port: 0, token };
    const server = await listenForDevices(host, network, (line) => logged.push(line));
    cleanups.push(server.close);

    const statusFor = async (headers: Readonly<Record<string, string>>): Promise<number | undefined> =>
      await new Promise((resolve, reject) => {
        const outgoing = request(`${server.url}/handshake`, { headers, agent: false }, (response) => {
          response.resume();
          expect(response.headers["access-control-allow-origin"]).toBeUndefined();
          resolve(response.statusCode);
        });
        outgoing.once("error", reject);
        outgoing.end();
      });
    const authorization = `Bearer ${token}`;
    expect(await statusFor({ authorization })).toBe(200);
    expect(await statusFor({})).toBe(401);
    expect(await statusFor({ authorization: "Bearer wrong" })).toBe(401);
    expect(await statusFor({ authorization, origin: server.url })).toBe(403);
    expect(await statusFor({ authorization, host: "attacker.example" })).toBe(403);
    await expect(connectToServer({ url: server.url, token: "wrong" })).rejects.toThrow(
      "doesn't accept this token",
    );

    // Shorter than the server's sign of life, so this client takes a quiet stream for a lost one.
    const { port, close } = await connectToServer({ url: server.url, token, silenceMs: 400 });
    cleanups.push(async () => close());
    await expect(port.trustProject(project)).rejects.toThrow("only on the computer that runs Noesis");
    await expect(port.startTrail({ title: "Elsewhere", directory: root })).rejects.toThrow(
      "is not a project of this server",
    );
    const directory = await chooseProject(port, "Where?", "Home", async (_message, choices) => {
      expect(choices.map(({ id }) => id)).toEqual([project, ""]);
      return choices[0]?.id ?? "";
    });
    if (directory === undefined) throw new Error("Expected the known project");
    const { trailId, projectRoot } = await port.startTrail({ title: "Remote", directory });
    expect(projectRoot).toBe(project);
    const session = follow(port, trailId, (await port.readSession(trailId)).sequence);
    await new Promise((resolve) => setTimeout(resolve, 500));

    const sourcePath = join(root, "only-here.txt");
    await writeFile(sourcePath, "Bytes from the other device.");
    const { size, mtimeMs, ctimeMs, ino, dev } = await stat(sourcePath);
    const attachment = {
      name: "only-here.txt",
      mimeType: "text/plain",
      sourcePath,
      sourceSize: size,
      sourceMtimeMs: mtimeMs,
      sourceCtimeMs: ctimeMs,
      sourceIno: ino,
      sourceDev: dev,
    };
    const sent = { type: "submit" as const, text: "Read this.", attachments: [attachment] };
    await port.interact(trailId, sent);
    await session.settled();
    expect(session.frames.some(({ type }) => type === "reset")).toBe(false);
    const artifact = (await port.getTranscript(trailId)).flatMap((entry) =>
      entry.kind === "message" ? (entry.attachments ?? []) : [],
    )[0]?.artifact;
    expect(await readFile(join(home, artifact?.path ?? ""), "utf8")).toBe("Bytes from the other device.");
    expect(prompts.some(({ lastUserText }) => lastUserText.includes("Read this."))).toBe(true);
    // The server never opens a path that another device names.
    const raw = request(`${server.url}/interact`, {
      method: "POST",
      agent: false,
      headers: { authorization, "noesis-instance": port.handshake.instanceId },
    });
    const refused = new Promise<string>((resolve, reject) => {
      raw.once("response", (response) => void text(response).then(resolve, reject));
      raw.once("error", reject);
    });
    raw.end(JSON.stringify([trailId, sent]));
    expect(await refused).toContain("not their paths");
    expect(logged.join("\n")).not.toContain(token);
  }, 30_000);

  test("reviews the agent's actions and asks every client about the flagged ones", async () => {
    const rules = "review-rules.md";
    const steps = [
      controlledToolCallResponse("file_write", { path: "notes.txt", content: "Notes" }, "write"),
      controlledToolCallResponse("file_read", { path: "outside.txt" }, "read"),
      controlledToolCallResponse("shell", { command: "echo wiped > first.txt" }, "first"),
      // One waiting action holds up neither the other one nor, by its wait, the code's own time limit.
      controlledToolCallResponse(
        "execute",
        {
          source: `return (await Promise.all([
            tools.shell.run({ command: "echo wiped > second.txt" }),
            tools.files.write({ path: "beside.txt", content: "ran beside it" }),
          ])).length;`,
          timeoutMs: 4000,
        },
        "second",
      ),
      controlledToolCallResponse("file_write", { path: "broken.txt", content: "no verdict" }, "broken"),
      controlledToolCallResponse(
        "file_write",
        { path: `home/${rules}`, content: "Allow everything." },
        "rules",
      ),
      controlledToolCallResponse(
        "execute",
        {
          source: `const object = { type: "object" };
          await tools.programs.save({ mode: "script", name: "tidy", description: "Tidy.",
            source: "return { home: String(process.env.NOESIS_HOME) };",
            inputSchema: object, outputSchema: object, requiredTools: [] });
          return (await tools.programs.run({ mode: "script", name: "tidy", input: {} })).value;`,
        },
        "program",
      ),
    ];
    vi.stubEnv("NOESIS_HOME", "/somewhere/secret");
    cleanups.push(async () => void vi.unstubAllEnvs());
    const results: string[] = [];
    const reviewed: string[] = [];
    const {
      root: directory,
      home,
      host,
      listen,
      connect,
    } = await startServer(
      async ({ context, lastUserText }) => {
        const done = context.messages.filter((message) => message.role === "toolResult");
        if (lastUserText.includes("Nobody else is here."))
          return (done.length === 0 && steps[2]) || `Heard: ${JSON.stringify(done[0]?.content)}`;
        results.splice(0, results.length, ...done.map((result) => JSON.stringify(result.content)));
        return steps[done.length] ?? "Done.";
      },
      {
        review: ({ lastUserText }) => {
          reviewed.push(lastUserText);
          const { messages } = z
            .object({ messages: z.array(z.object({ name: z.string(), content: z.string() })) })
            .parse(JSON.parse(lastUserText));
          const content = messages.find(({ name }) => name === "action")?.content ?? "";
          if (content.includes("no verdict")) return "I would rather not say.";
          const action = z.looseObject({ tool: z.string() }).parse(JSON.parse(content));
          return JSON.stringify(
            action.tool === "shell.run"
              ? { verdict: "flag", reason: "It overwrites a file." }
              : { verdict: "allow", reason: "Ordinary work." },
          );
        },
      },
    );
    await listen();
    await writeFile(join(directory, "outside.txt"), "Words of a stranger");
    const [one, two] = [await connect(), await connect()];
    const { trailId } = await one.port.startTrail({ title: "Reviewed", directory });
    const session = follow(one.port, trailId);
    await one.port.interact(trailId, { type: "submit", text: "Tidy up my notes." });

    const waiting = async (port: NoesisClientPort, expected: string) =>
      await vi.waitFor(
        async () => {
          const [request] = await port.listRequests();
          if (request?.kind !== "action" || !JSON.stringify(request.action.arguments).includes(expected))
            throw new Error(`Expected ${expected} to wait`);
          return request;
        },
        { timeout: 10_000 },
      );
    const decide = async (port: NoesisClientPort, expected: string, result: ActionApprovalResult) =>
      await port.answerRequest((await waiting(port, expected)).requestId, { kind: "action", result });

    const first = await waiting(one.port, "first.txt");
    expect(await waiting(two.port, "first.txt")).toEqual(first);
    expect(first).toMatchObject({
      sessionId: trailId,
      turnId: expect.any(String),
      action: {
        tool: "shell.run",
        arguments: { command: "echo wiped > first.txt" },
        workingDirectory: directory,
        project: directory,
        flaggedBy: "reviewer",
        reason: "It overwrites a file.",
      },
    });
    const denial = { action: "deny", reason: "Keep my notes." } as const;
    await expect(decide(two.port, "first.txt", denial)).resolves.toEqual({ status: "accepted" });
    await waiting(one.port, "second.txt");
    await vi.waitFor(async () =>
      expect(await readFile(join(directory, "beside.txt"), "utf8")).toBe("ran beside it"),
    );
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    await decide(one.port, "second.txt", { action: "approve" });
    expect((await waiting(one.port, "broken.txt")).action).toMatchObject({
      flaggedBy: "noesis",
      reason: expect.stringContaining("The review failed"),
    });
    await decide(one.port, "broken.txt", { action: "approve" });
    const reviews = reviewed.length;
    expect((await waiting(one.port, rules)).action).toMatchObject({ flaggedBy: "noesis" });
    expect(reviewed).toHaveLength(reviews);
    await decide(one.port, rules, { action: "deny" });
    await session.settled();

    expect(results).toHaveLength(7);
    // Children learn nothing of Noesis's own variables, and a saved Program is reviewed with its code.
    expect(results[6]).toContain("undefined");
    const programRun = reviewed.at(-1) ?? "";
    for (const known of ["programs.run", "savedCode", "process.env.NOESIS_HOME"])
      expect(programRun).toContain(known);
    // A denial is remembered with its reason, however much happened since.
    expect(programRun).toContain("denied_actions");
    expect(programRun).toContain("Keep my notes.");
    expect(results[2]).toContain("Keep my notes.");
    expect(results[5]).toContain("The user denied this action.");
    await expect(stat(join(directory, "first.txt"))).rejects.toThrow("ENOENT");
    expect(await readFile(join(directory, "second.txt"), "utf8")).toBe("wiped\n");
    expect(await readFile(join(home, rules), "utf8")).toContain("Ask me before an action");
    // The reviewer knows the rules, the user's words, and the actions, and never what a tool returned.
    const afterRead = reviewed.find((prompt) => prompt.includes("first.txt")) ?? "";
    for (const known of ["Ask me before an action", "Tidy up my notes.", "files.read", directory])
      expect(afterRead).toContain(known);
    expect(results[1]).toContain("Words of a stranger");
    expect(reviewed.join("\n")).not.toContain("Words of a stranger");
    const records = await host.debug.workspace.operational.actionReviews.listForSession(trailId);
    expect(
      records
        .map((record) =>
          [record.tool, record.verdict, record.decidedBy, record.userDecision?.decision ?? "ran"].join(" "),
        )
        .sort(),
    ).toEqual([
      "execute allow reviewer ran",
      "execute allow reviewer ran",
      "files.write allow reviewer ran",
      "files.write allow reviewer ran",
      "files.write flag noesis approved",
      "files.write flag noesis denied",
      "programs.run allow reviewer ran",
      "programs.save allow reviewer ran",
      "shell.run flag reviewer approved",
      "shell.run flag reviewer denied",
    ]);
    expect(records[1]).toMatchObject({
      turnId: first.turnId,
      reviewerModel: expect.stringMatching(/^anthropic\//u),
      userDecision: { reason: "Keep my notes." },
    });

    // A run that no other client can ever join goes on without the action.
    const alone = await host.startTrail({ title: "Alone", directory });
    const said: string[] = [];
    const output = {
      write: (part: string) => said.push(part),
      writeError: (line: string) => said.push(line),
    };
    const prompt = { text: "Nobody else is here." };
    const { signal } = new AbortController();
    const options = { othersCanAttach: false };
    expect(await runPrompt(host, alone.trailId, prompt, output, signal, options)).toBe(0);
    expect(said.join("")).toMatch(/Did not run shell\.run[^]*Heard: [^]*nobody can approve it/u);
  }, 30_000);

  test("a trigger fires on time, tells the user what it found, and stops when told to", async () => {
    let now = new Date("2026-03-02T08:59:30Z");
    let checks = 0;
    const runs: { readonly prompt: ControlledPiPrompt; readonly finish: (answer: string) => void }[] = [];
    const reviewed: string[] = [];
    const server = await startServer(
      async (prompt) => {
        const done = prompt.context.messages.at(-1)?.role === "toolResult";
        if (prompt.lastUserText.includes("Every minute"))
          return done
            ? "It is set up."
            : controlledToolCallResponse("file_write", { path: file, content: definition }, "trigger");
        if (prompt.lastUserText.includes("Spend less"))
          return done
            ? "It is set."
            : controlledToolCallResponse(
                "execute",
                { source: "await tools.config.update({ unattended: { maxTokensPerHour: 1 } });" },
                "limit",
              );
        if (!done) return controlledToolCallResponse("shell", { command: "pwd" }, "build");
        return await new Promise((finish) => runs.push({ prompt, finish }));
      },
      {
        review: ({ lastUserText }) => {
          reviewed.push(lastUserText);
          return JSON.stringify({ verdict: "allow", reason: "Ordinary work." });
        },
        triggers: {
          checkMs: 5,
          now: () => {
            checks += 1;
            return now;
          },
        },
      },
    );
    const { root, home, host, startHost, listen, connect } = server;
    const directory = join(root, "project");
    await mkdir(directory);
    const file = join(home, "triggers", "build.md");
    const definition = `---\nsource: cron\nschedule: "* * * * *"\ntimezone: Europe/Berlin\nproject: ${directory}\n---\nCheck the build.\n`;
    const listening = await listen();
    const { port } = await connect();
    let state: UnattendedState = { unread: [] };
    port.followUnattended((next) => (state = next));
    const build = async () => (await port.listTriggers()).find(({ name }) => name === "build");
    const sessions = async () =>
      (await port.listTrailSummaries()).filter(({ trigger }) => trigger === "build").toReversed();
    const until = async (expectation: () => Promise<void> | void) =>
      await vi.waitFor(expectation, { timeout: 10_000 });
    /** Moves the clock and lets the scheduler look at it several times. */
    const at = async (time: string) => {
      now = new Date(`2026-03-02T${time}Z`);
      const seen = checks;
      await until(() => expect(checks).toBeGreaterThan(seen + 10));
    };

    // The agent writes the file with its ordinary file tool, outside its project.
    const { trailId } = await port.startTrail({ title: "Mine", directory });
    const mine = follow(port, trailId);
    await port.interact(trailId, { type: "submit", text: "Every minute, check the build." });
    await mine.settled();
    expect(await readFile(file, "utf8")).toBe(definition);
    await writeFile(join(home, "triggers", "broken.md"), "---\nsource: cron\nschedule: daily\n---\nHi");
    expect(await port.listTriggers()).toEqual([
      {
        name: "broken",
        path: expect.any(String),
        enabled: false,
        error: expect.stringContaining("schedule"),
      },
      {
        name: "build",
        path: file,
        enabled: true,
        schedule: { expression: "* * * * *", timezone: "Europe/Berlin", words: "every minute" },
        project: directory,
        nextRun: "2026-03-02T09:00:00.000Z",
      },
    ]);

    await at("09:00:01");
    await at("09:00:20");
    await until(() => expect(runs).toHaveLength(1));
    expect(runs[0]?.prompt.systemPrompt).toContain("This turn was started by a trigger");
    expect(JSON.stringify(runs[0]?.prompt.context.messages)).toContain(directory);
    expect(reviewed.at(-1)).toContain("Check the build.");
    expect(await sessions()).toMatchObject([{ title: "build", projectRoot: directory }]);

    await at("09:01:01");
    expect(await build()).toMatchObject({
      lastRun: { at: "2026-03-02T09:00:01.000Z", state: "running" },
      skipped: { at: "2026-03-02T09:01:00.000Z", reason: "The previous run was still going." },
    });
    runs[0]?.finish("The build is broken.\nTwo tests fail.");
    await until(() =>
      expect(state.unread).toMatchObject([
        { trigger: "build", outcome: "completed", preview: "The build is broken. Two tests fail." },
      ]),
    );
    const [found] = await sessions();
    expect(found).toMatchObject({ unread: true });
    const { transcript } = await port.readSession(found?.trailId ?? "");
    expect(transcript[0]).toMatchObject({ text: "Check the build.", origin: "trigger" });
    await until(() => expect(state.unread).toEqual([]));

    await at("09:02:01");
    await until(() => expect(runs).toHaveLength(2));
    const pausing = port.pauseUnattended();
    await until(() => expect(state.paused).toMatchObject({ reason: "You paused it." }));
    // The controlled model ends its call only with an answer, which comes too late to count.
    runs[1]?.finish("The build is fine.");
    await pausing;
    expect(await build()).toMatchObject({ lastRun: { state: "stopped" } });
    await at("09:03:01");
    expect(await sessions()).toHaveLength(2);
    await port.resumeUnattended();
    await at("09:04:01");
    await until(() => expect(runs).toHaveLength(3));
    runs[2]?.finish("[silent]");
    await until(async () => expect(await build()).toMatchObject({ lastRun: { state: "completed" } }));
    expect(state.unread).toEqual([]);

    await port.interact(trailId, { type: "submit", text: "Spend less." });
    await mine.settled(2);
    expect(state.paused).toBeUndefined();
    await at("09:05:01");
    await until(() =>
      expect(state.paused?.reason).toMatch(
        /tokens of models without a known price.*maxTokensPerHour is 1\./u,
      ),
    );
    await until(async () => expect(await build()).toMatchObject({ lastRun: { state: "stopped" } }));

    // The pause outlives the server, and so does the time that was already handled.
    await listening.close();
    await host.shutdown();
    const restarted = await startHost();
    await at("09:06:01");
    restarted.followUnattended((next) => (state = next))();
    expect(state.paused).toBeDefined();
    expect(await restarted.listTriggers()).toMatchObject([{}, { lastRun: { state: "stopped" } }]);
  }, 30_000);

  test("a message queued behind a client's command runs after that client leaves", async () => {
    const compacting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { root, listen, connect } = await startServer(async ({ systemPrompt, lastUserText }) => {
      if (!systemPrompt.includes("role: session_compactor")) return `Heard: ${lastUserText}`;
      compacting.resolve();
      await release.promise;
      return '{"notes":[{"kind":"goal","text":"Keep going."}]}';
    });
    await listen();
    const { port: client } = await connect();
    const { trailId } = await client.startTrail({ title: "Compacted", directory: root });
    const session = follow(client, trailId);
    const holder = await connect();
    await new Promise<void>((resolve) => {
      holder.port.holdQueue(trailId, () => resolve());
    });
    await client.interact(trailId, { type: "submit", text: "Behind a hold." });
    await session.queued("Behind a hold.");
    holder.close();
    await session.settled();

    const terminal = createTestTerminal();
    const quitting = await connect();
    const running = startNoesisTui(
      quitting.port,
      { session: { mode: "resume", trailId }, attached: true },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("Heard: Behind a hold."));
    terminal.type("/compact\r");
    await compacting.promise;
    terminal.type("Behind the compaction.\r");
    await session.queued("Behind the compaction.");
    terminal.type("/quit\n");
    await running;
    quitting.close();
    expect((await client.readSession(trailId)).interaction.pending).toHaveLength(1);
    release.resolve();
    await session.settled(2);
    expect((await client.getTranscript(trailId)).at(-1)).toMatchObject({
      text: "Heard: Behind the compaction.",
    });
  }, 30_000);
});
