import { mkdtemp, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { connectToServer } from "@noesis/client";
import { resolveNoesisConfig } from "@noesis/config";
import { PROTOCOL_VERSION, type NoesisClientPort, type SessionFrame } from "@noesis/protocol";
import { createPiModelServices } from "@noesis/runtime-pi";
import { startNoesisTui } from "@noesis/tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  controlledToolCallResponse,
  createControlledPiModels,
  type ControlledPiPrompt,
} from "../../../packages/runtime-pi/test/support/controlled-pi-models.ts";
import { createTestTerminal } from "../../../packages/tui/test/support/test-terminal.ts";
import { createApplicationHost } from "../src/host.ts";
import { listenForClients, serverSocketPath } from "../src/server.ts";
import { researchLoopControlledResponse } from "./support/research-loop-controlled-response.ts";

const mcpFixture = join(import.meta.dirname, "../../../packages/mcp/test/fixtures/server.mjs");
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** The real host on a real socket, with a controlled provider in place of the network. */
async function startServer(
  respond: (prompt: ControlledPiPrompt) => Promise<string | ReturnType<typeof controlledToolCallResponse>>,
) {
  const root = await mkdtemp(join(tmpdir(), "noesis-srv-"));
  cleanups.push(async () => await rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const services = await createPiModelServices(home);
  const model = services.catalog.getModels("anthropic")[0];
  if (!model) throw new Error("Expected a catalog model");
  const route = { provider: model.provider, model: model.id };
  const controlled = createControlledPiModels({
    route,
    respond: async (prompt) =>
      prompt.systemPrompt.includes("role:") ? researchLoopControlledResponse(prompt) : await respond(prompt),
  });
  const host = await createApplicationHost(await resolveNoesisConfig({ home, env: {}, cli: route }), {
    directory: root,
    recoverInterruptedOperations: true,
    workspaceTrusted: false,
    enableMcp: true,
    services: { ...services, models: controlled.models },
  });
  cleanups.push(host.shutdown);
  const socketPath = serverSocketPath(home);
  const logged: string[] = [];
  const listen = async () => {
    const server = await listenForClients(host, socketPath, (line) => logged.push(line));
    cleanups.push(server.close);
    return server;
  };
  const connect = async () => {
    const connection = await connectToServer(socketPath);
    if (!connection) throw new Error("Expected a running server");
    cleanups.push(async () => connection.close());
    return connection;
  };
  return { home, host, socketPath, logged, listen, connect };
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
      code: "failed",
      message: "Trail not found: none",
    });
    await expect(two.port.inspectSkill("none")).resolves.toBeUndefined();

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
            const worker = (await host.readSubAgents()).agents[0];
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
    const agentId = (await host.readSubAgents()).agents[0]?.agentId ?? "";
    const executionId = (await host.listExecutions(trailId))[0]?.executionId ?? "";
    const reads = [
      async (port: NoesisClientPort) => await port.readSession(trailId),
      async (port: NoesisClientPort) => await port.listTrailSummaries(),
      async (port: NoesisClientPort) => await port.inspectContext(trailId),
      async (port: NoesisClientPort) => await port.readSubAgents(),
      async (port: NoesisClientPort) => await port.inspectSubAgent(agentId),
      async (port: NoesisClientPort) => await port.getSubAgentTranscript(agentId),
      async (port: NoesisClientPort) => await port.listExecutions(trailId),
      async (port: NoesisClientPort) => await port.inspectExecution(trailId, executionId),
      async (port: NoesisClientPort) => await port.listSkills(),
      async (port: NoesisClientPort) => await port.inspectSkill("noesis"),
      async (port: NoesisClientPort) => await port.listPrograms(),
      async (port: NoesisClientPort) => await port.listModelRoutes(),
      async (port: NoesisClientPort) => await port.providerAuthStatus("anthropic"),
      async (port: NoesisClientPort) => await port.listLearningActivity(trailId),
      async (port: NoesisClientPort) => await port.inspectLearning(trailId),
      async (port: NoesisClientPort) => ({
        ...(await port.inspectLearningAudit(trailId)),
        generatedAt: "now",
      }),
      async (port: NoesisClientPort) => await port.listMcpServers(),
      async (port: NoesisClientPort) => await port.inspectMcpServer("global", "controlled"),
    ];
    for (const read of reads) expect(await read(client)).toStrictEqual(await read(host));
    await client.mutateMcp({ type: "reconnect", scope: "global", name: "controlled" });

    second.terminal.type("/quit\n");
    await second.running;
    expect(JSON.stringify([late.frames, logged])).not.toContain(secret);
  }, 60_000);
});
