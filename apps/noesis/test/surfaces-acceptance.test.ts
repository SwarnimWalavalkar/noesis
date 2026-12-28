import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectToServer } from "@noesis/client";
import type { ServerProcess, SurfaceFrame, SurfaceOutbound } from "@noesis/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { listenForClients, serverSocketPath } from "../src/server.ts";
import { controlledHome } from "./support/controlled-home.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** Says each time it starts what it was given, ends the first time, and then stays. */
const PROGRAM = `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const [out] = process.argv.slice(2);
const { NOESIS_SOCKET: socket, NOESIS_SURFACE: name, NOESIS_SURFACE_SETTINGS: settings, CHAT_TOKEN: token } = process.env;
appendFileSync(out + "/starts", JSON.stringify({ pid: process.pid, socket, name, settings, token }) + "\\n");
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
  const { directory, root, seen, systemPrompts, code, start } = await controlledHome(cleanups, (action) =>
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
  const starts = async (): Promise<readonly { readonly pid: number; readonly token: string }[]> =>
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
  vi.stubEnv("NOESIS_SECRET_CHAT_TOKEN", "hunter2");
  await vi.waitFor(async () => expect(await starts()).toHaveLength(2), { timeout: 10_000 });
  expect((await starts())[0]).toMatchObject({
    socket,
    name: "chat",
    token: "hunter2",
    settings: JSON.stringify({ room: "lobby" }),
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
    platformId: "p1",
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
    platformId: "p2",
  });

  // What the owner writes next goes to the session that spoke last there, and an answer to a certain
  // message to the session that sent it.
  await expect(
    port.receiveFromSurface("chat", { ...hello, messageId: "m2", text: "Why is it red?" }),
  ).resolves.toEqual({ status: "accepted", sessionId: terminal.trailId });
  expect(await next(2)).toMatchObject({ sessionId: terminal.trailId, conversation: "c1" });
  code.set("Deploy it.", `/* ${flag} */ return 1 + 1;`);
  await expect(
    port.receiveFromSurface("chat", { ...hello, messageId: "m3", text: "Deploy it.", replyTo: "p1" }),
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

  // The program ends with the server.
  const pid = (await starts()).at(-1)?.pid ?? 0;
  expect(isAlive(pid)).toBe(true);
  await host.shutdown();
  expect(isAlive(pid)).toBe(false);
}, 60_000);
