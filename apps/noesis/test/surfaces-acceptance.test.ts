import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectToServer } from "@noesis/client";
import type { FormElicitationRequest, ServerProcess, SurfaceFrame, SurfaceOutbound } from "@noesis/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { remotePort } from "../src/remote-port.ts";
import { listenForClients, serverSocketPath } from "../src/server.ts";
import { controlledHome } from "./support/controlled-home.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/**
 * Says each time it starts what it was given, ends the first time, and then stays. Like a launcher, it
 * starts a program of its own that does not end with it.
 */
const PROGRAM = `import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const [out] = process.argv.slice(2);
const { NOESIS_SOCKET: socket, NOESIS_SURFACE: name, NOESIS_SURFACE_SETTINGS: settings, CHAT_TOKEN: token } = process.env;
const noesis = Object.keys(process.env).filter((key) => key.startsWith("NOESIS_")).sort();
const worker = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 120_000)"], { stdio: "ignore" }).pid;
appendFileSync(out + "/starts", JSON.stringify({ pid: process.pid, worker, socket, name, settings, token, noesis }) + "\\n");
if (!existsSync(out + "/ended")) {
  writeFileSync(out + "/ended", "");
  process.exit(1);
}
setInterval(() => undefined, 1_000);
`;
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a surface brings the owner's messages in and takes answers, messages, and approvals out", async () => {
  const flag = "needs-approval";
  const { directory, root, seen, systemPrompts, code, results, start } = await controlledHome(
    cleanups,
    (action) =>
      JSON.stringify(
        action.includes(flag)
          ? { verdict: "flag", reason: "It deploys." }
          : { verdict: "allow", reason: "Ordinary work." },
      ),
  );
  const folder = join(directory, "integrations", "chat");
  const out = join(root, "out");
  await mkdir(folder, { recursive: true });
  await mkdir(out);
  await writeFile(
    join(folder, "integration.json"),
    JSON.stringify({
      name: "chat",
      description: "Talks in a chat.",
      settings: { room: { type: "string", description: "The room.", default: "lobby" } },
    }),
  );
  await writeFile(
    join(folder, "surface.json"),
    JSON.stringify({
      description: "A chat with the user.",
      command: process.execPath,
      args: ["surface.mjs", out],
      secrets: { CHAT_TOKEN: "chat-token" },
    }),
  );
  await writeFile(join(folder, "surface.mjs"), PROGRAM);
  const starts = async (): Promise<
    readonly { readonly pid: number; readonly worker: number; readonly token: string }[]
  > =>
    (await readFile(join(out, "starts"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  const socket = serverSocketPath(directory);
  let current: ServerProcess | undefined;
  const { host, ask } = await start(undefined, { server: () => current, surfaces: { checkMs: 50 } });
  const server = await listenForClients(host, socket, () => undefined);
  cleanups.push(server.close);
  current = { pid: process.pid, version: "test", startedAt: new Date().toISOString(), socket, log: "" };
  const connection = await connectToServer(socket);
  if (!connection) throw new Error("Expected a running server");
  cleanups.push(async () => connection.close());
  const { port } = connection;

  // Without its secret it does not start, and says how to set it.
  await vi.waitFor(async () =>
    expect(await port.listSurfaces()).toMatchObject([
      { name: "chat", description: "A chat with the user.", state: "stopped", owner: null },
    ]),
  );
  expect((await port.listSurfaces())[0]?.problem).toContain("noesis secrets set chat-token");
  expect(await starts()).toEqual([]);
  // The program gets the secret, its name, the socket, and the settings. It ends, and is started again.
  // Nothing else of the server's own environment reaches it.
  vi.stubEnv("NOESIS_ONLY_FOR_THE_SERVER", "1");
  vi.stubEnv("NOESIS_SECRET_CHAT_TOKEN", "hunter2");
  await vi.waitFor(async () => expect(await starts()).toHaveLength(2), { timeout: 10_000 });
  expect((await starts())[0]).toMatchObject({
    socket,
    name: "chat",
    token: "hunter2",
    settings: JSON.stringify({ room: "lobby" }),
    noesis: ["NOESIS_SOCKET", "NOESIS_SURFACE", "NOESIS_SURFACE_SETTINGS"],
  });
  await expect(readFile(join(directory, "logs", "surface-chat.log"), "utf8")).resolves.toContain(
    "ended with the exit code 1",
  );

  // Until the user says which account is theirs, nothing is taken. Afterwards only that account's is.
  const hello = { conversation: "c1", messageId: "m1", sender: "u1", text: "Hello" };
  await expect(port.receiveFromSurface("chat", hello)).resolves.toEqual({
    status: "refused",
    reason: "no-owner",
  });
  await port.setSurfaceOwner("chat", "u1");
  await expect(port.receiveFromSurface("chat", { ...hello, sender: "u2" })).resolves.toEqual({
    status: "refused",
    reason: "not-owner",
  });
  expect(await host.listTrails()).toEqual([]);
  // A new owner makes the program start anew.
  await vi.waitFor(async () => expect(await starts()).toHaveLength(3), { timeout: 10_000 });

  const frames: SurfaceFrame[] = [];
  const messages = (): readonly SurfaceOutbound[] =>
    frames.flatMap((frame) => (frame.type === "message" ? [frame.message] : []));
  const next = async (count: number): Promise<SurfaceOutbound> => {
    await vi.waitFor(() => expect(messages().length).toBeGreaterThanOrEqual(count), { timeout: 15_000 });
    const message = messages()[count - 1];
    if (!message) throw new Error("Expected a message");
    return message;
  };
  let unfollow = port.followSurface("chat", (frame) => frames.push(frame));
  await vi.waitFor(() => expect(frames[0]).toEqual({ type: "owner", owner: "u1" }));

  // The owner's message starts a turn in a new session, and its answer comes back to the same place.
  const first = await port.receiveFromSurface("chat", hello);
  if (first.status !== "accepted") throw new Error("Expected the message to be taken");
  const answer = await next(1);
  expect(answer).toMatchObject({ sessionId: first.sessionId, conversation: "c1", text: "I looked at it." });
  expect(seen).toEqual(["Hello"]);
  expect(systemPrompts[0]).toContain("on the surface `chat`");
  // The same message again has no second effect.
  await expect(port.receiveFromSurface("chat", hello)).resolves.toEqual(first);
  await port.settleSurfaceMessage(answer.messageId, {
    status: "delivered",
    conversation: "c1",
    platformIds: ["p1", "p1b"],
  });

  // What the agent sends while the surface is away waits, and goes out when the surface returns.
  unfollow();
  await vi.waitFor(async () => expect((await port.listSurfaces())[0]?.connected).toBe(false));
  const terminal = await host.startTrail({ title: "At the terminal" });
  await expect(
    ask(
      terminal.trailId,
      "Tell me there.",
      `return await tools.surfaces.send({ surface: "chat", text: "The build is red." });`,
    ),
  ).resolves.toContain('"status":"queued"');
  frames.length = 0;
  unfollow = port.followSurface("chat", (frame) => frames.push(frame));
  cleanups.push(async () => unfollow());
  const sent = await next(1);
  expect(sent).toMatchObject({ sessionId: terminal.trailId, text: "The build is red." });
  expect(sent.conversation).toBeUndefined();
  expect(frames[0]).toEqual({ type: "owner", owner: "u1" });
  await port.settleSurfaceMessage(sent.messageId, {
    status: "delivered",
    conversation: "c1",
    platformIds: ["p2"],
  });

  // What the owner writes next goes to the session that spoke last there, and an answer to any part
  // of a certain message to the session that sent it. A turn that started there asks for no secret.
  code.set("Why is it red?", `return await tools.secrets.request({ name: "gh", reason: "To look." });`);
  await expect(
    port.receiveFromSurface("chat", { ...hello, messageId: "m2", text: "Why is it red?" }),
  ).resolves.toEqual({ status: "accepted", sessionId: terminal.trailId });
  expect(await next(2)).toMatchObject({ sessionId: terminal.trailId, conversation: "c1" });
  expect(results.at(-1)).toContain("A message from a surface started this turn");
  code.set("Deploy it.", `/* ${flag} */ return 1 + 1;`);
  await expect(
    port.receiveFromSurface("chat", { ...hello, messageId: "m3", text: "Deploy it.", replyTo: "p1b" }),
  ).resolves.toEqual(first);

  // The action that waits is shown in full where the message came from, and the surface answers it.
  const approval = await next(3);
  expect(approval).toMatchObject({ sessionId: first.sessionId, conversation: "c1" });
  expect(approval.text).toContain("Tool: execute");
  expect(approval.text).toContain("Reason: It deploys.");
  expect(approval.text).toContain(flag);
  if (approval.requestId === undefined) throw new Error("Expected a request to answer");
  await expect(
    port.answerRequest(approval.requestId, { kind: "action", result: { action: "approve" } }),
  ).resolves.toEqual({ status: "accepted" });
  expect(await next(4)).toMatchObject({ sessionId: first.sessionId, conversation: "c1", text: "Done." });
  // Each of the three messages started one turn, and the repeated one none.
  expect(seen).toEqual(["Hello", "Tell me there.", "Why is it red?", "Deploy it."]);

  // A surface.json with a mistake is shown with it, and its program never starts.
  await mkdir(join(directory, "integrations", "torn"));
  await writeFile(
    join(directory, "integrations", "torn", "integration.json"),
    JSON.stringify({ name: "torn", description: "Has a mistake." }),
  );
  await writeFile(join(directory, "integrations", "torn", "surface.json"), "{");
  await vi.waitFor(async () =>
    expect((await port.listSurfaces()).find(({ name }) => name === "torn")).toMatchObject({
      state: "stopped",
      problem: expect.stringContaining("surface.json"),
    }),
  );

  // The owner changes while a turn that the owner before started waits. Its answer is not sent, and no
  // place of the owner before is used again: not for what a session sends, and not for a new message.
  code.set("Deploy again.", `/* ${flag} */ return 2 + 2;`);
  const again = await port.receiveFromSurface("chat", { ...hello, messageId: "m4", text: "Deploy again." });
  if (again.status !== "accepted") throw new Error("Expected the message to be taken");
  const waiting = await next(5);
  if (waiting.requestId === undefined) throw new Error("Expected a request to answer");
  await port.setSurfaceOwner("chat", "u2");
  await port.answerRequest(waiting.requestId, { kind: "action", result: { action: "approve" } });
  await vi.waitFor(async () =>
    expect((await host.readSession(again.sessionId)).interaction.phase).toBe("idle"),
  );
  const telling = ask(
    terminal.trailId,
    "Tell me again.",
    `return await tools.surfaces.send({ surface: "chat", text: "The build is green." });`,
  );
  const told = await next(6);
  expect(told).toMatchObject({ sessionId: terminal.trailId, text: "The build is green." });
  expect(told.conversation).toBeUndefined();
  await port.settleSurfaceMessage(told.messageId, {
    status: "delivered",
    conversation: "c2",
    platformIds: ["p9"],
  });
  await expect(telling).resolves.toContain('"status":"delivered"');
  const stranger = await port.receiveFromSurface("chat", {
    conversation: "c1",
    messageId: "m5",
    sender: "u2",
    text: "Who is there?",
    replyTo: "p1b",
  });
  if (stranger.status !== "accepted") throw new Error("Expected the message to be taken");
  expect([first.sessionId, terminal.trailId]).not.toContain(stranger.sessionId);
  expect(await next(7)).toMatchObject({ sessionId: stranger.sessionId, text: "I looked at it." });
  expect(messages()).toHaveLength(7);

  // The user decides the owner in an input at their terminal. The agent names the setting and no value.
  const forms: FormElicitationRequest[] = [];
  const refused: unknown[] = [];
  const unwatch = port.followRequests((pending) => {
    for (const request of pending)
      if (request.kind === "form" && !forms.includes(request.form)) {
        forms.push(request.form);
        const answer = { kind: "form", result: { action: "accept", values: { value: " u3 " } } } as const;
        // A device that only holds the token cannot answer it. The computer that runs Noesis can.
        void remotePort(port)
          .answerRequest(request.requestId, answer, "test-client")
          .then(async (refusal) => {
            refused.push(refusal);
            await port.answerRequest(request.requestId, answer, "test-client");
          });
      }
  }, "test-client");
  cleanups.push(async () => unwatch());
  const before = (await starts()).length;
  await expect(
    ask(
      terminal.trailId,
      "Set the chat up.",
      `return await tools.settings.request({ setting: "surfaces.owner", surface: "chat", reason: "You asked." });`,
    ),
  ).resolves.toContain('"set":true');
  expect(forms).toMatchObject([
    { source: "noesis", title: "Owner of chat", agentReason: "You asked.", onThisComputer: true },
  ]);
  expect(forms[0]?.message).toContain("The owner now is u2.");
  expect(refused).toEqual([{ status: "invalid", message: "Answer this on the computer that runs Noesis." }]);
  expect((await port.listSurfaces())[0]?.owner).toBe("u3");
  await vi.waitFor(async () => expect((await starts()).length).toBeGreaterThan(before), { timeout: 10_000 });

  // The program ends with the server, and so does what it started. Nothing of an earlier start is left.
  const { pid = 0, worker = 0 } = (await starts()).at(-1) ?? {};
  expect(isAlive(pid)).toBe(true);
  expect(isAlive(worker)).toBe(true);
  await host.shutdown();
  expect(isAlive(pid)).toBe(false);
  await vi.waitFor(async () => expect((await starts()).filter((start) => isAlive(start.worker))).toEqual([]));
}, 60_000);
