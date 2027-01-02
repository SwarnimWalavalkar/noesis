import { createServer, type Server } from "node:http";
import type {
  RequestAnswer,
  SurfaceFrame,
  SurfaceInbound,
  SurfaceOutbound,
  SurfaceSettlement,
} from "@noesis/protocol";
import {
  asList,
  asText,
  field,
  readJson,
  serveSurface,
  type Json,
  type JsonObject,
  type SurfacePort,
} from "@noesis/surface-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiscord, type GatewayEvents, type OpenGateway } from "../src/discord.ts";

const TOKEN = "bot-token.secret";
const OWNER = "111";
const STRANGER = "222";
const DIRECT = "900";
const GATEWAY = "wss://gateway.test";
const RESUME_GATEWAY = "wss://resume.test";
const QUERY = "?v=10&encoding=json";

interface ApiCall {
  readonly method: string;
  readonly path: string;
  readonly body: Json | undefined;
  readonly authorization: string | undefined;
  readonly userAgent: string | undefined;
}

/** An HTTP API on a local port that records every call. */
async function startApi() {
  const calls: ApiCall[] = [];
  let nextId = 500;
  let held = false;
  const server: Server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (text += chunk));
    request.on("end", () => {
      const method = request.method ?? "";
      const path = request.url ?? "";
      calls.push({
        method,
        path,
        body: readJson(text),
        authorization: request.headers.authorization,
        userAgent: request.headers["user-agent"],
      });
      const answer = (result: Json): void => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
      };
      if (path === "/gateway/bot" && held) return;
      if (path === "/gateway/bot") answer({ url: GATEWAY, session_start_limit: { remaining: 1_000 } });
      else if (path === "/users/@me/channels") answer({ id: DIRECT });
      else if (method === "POST" && path.endsWith("/messages")) answer({ id: String(nextId++) });
      else if (method === "PATCH") answer({});
      else response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake listens on no port.");
  return {
    apiBase: `http://127.0.0.1:${String(address.port)}`,
    calls,
    /** Leaves every later question for the gateway without an answer. */
    holdGateway: () => (held = true),
    to: (method: string, path: string) =>
      calls.filter((call) => call.method === method && call.path === path),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

interface FakeSocket {
  readonly url: string;
  /** What the adapter sent, without its heartbeats. */
  readonly sent: Json[];
  readonly heartbeats: Json[];
  readonly closes: number[];
  readonly events: GatewayEvents;
}

/** Plays the gateway: it keeps every socket the adapter opens and answers each heartbeat. */
function fakeGateway() {
  const sockets: FakeSocket[] = [];
  let sequence = 0;
  const open: OpenGateway = (url, events) => {
    const socket: FakeSocket = { url, sent: [], heartbeats: [], closes: [], events };
    sockets.push(socket);
    return {
      send: (text) => {
        const payload = readJson(text) ?? null;
        if (field(payload, "op") !== 1) {
          socket.sent.push(payload);
          return;
        }
        socket.heartbeats.push(payload);
        queueMicrotask(() => events.message(JSON.stringify({ op: 11 })));
      },
      close: (code) => void socket.closes.push(code),
    };
  };
  const latest = (): FakeSocket => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error("The adapter opened no socket.");
    return socket;
  };
  const dispatch = (t: string, d: JsonObject): void =>
    latest().events.message(JSON.stringify({ op: 0, s: ++sequence, t, d }));
  return {
    open,
    sockets,
    latest,
    dispatch,
    lastSequence: () => sequence,
    /** Waits for the adapter's next socket and says Hello on it. */
    hello: async (count: number): Promise<FakeSocket> => {
      await vi.waitFor(() => expect(sockets).toHaveLength(count));
      latest().events.message(JSON.stringify({ op: 10, d: { heartbeat_interval: 20 } }));
      return latest();
    },
    says: (message: JsonObject): void =>
      dispatch("MESSAGE_CREATE", { channel_id: DIRECT, attachments: [], type: 0, ...message }),
  };
}

/** The server's side of the contract, as far as a surface uses it. */
function stubPort() {
  const received: SurfaceInbound[] = [];
  const settled: { readonly messageId: string; readonly settlement: SurfaceSettlement }[] = [];
  const answers: { readonly requestId: string; readonly answer: RequestAnswer }[] = [];
  let listener: ((frame: SurfaceFrame) => void) | undefined;
  const port: SurfacePort = {
    followSurface: (_surface, onFrame) => {
      listener = onFrame;
      return () => undefined;
    },
    settleSurfaceMessage: async (messageId, settlement) => {
      settled.push({ messageId, settlement });
    },
    receiveFromSurface: async (_surface, message) => {
      received.push(message);
      return { status: "accepted", sessionId: "session-1" };
    },
    inspectInteraction: async (sessionId) => ({ sessionId, phase: "idle", queuePaused: false, pending: [] }),
    followRequests: () => () => undefined,
    listRequests: async () => [
      {
        requestId: "request-1",
        createdAt: "2026-12-28T00:00:00.000Z",
        kind: "action",
        action: {
          tool: "shell",
          arguments: { command: "rm -r build" },
          workingDirectory: "/work",
          project: "work",
          flaggedBy: "reviewer",
          reason: "It deletes files.",
        },
      },
    ],
    answerRequest: async (requestId, answer) => {
      answers.push({ requestId, answer });
      return { status: "accepted" };
    },
  };
  return { port, received, settled, answers, send: (frame: SurfaceFrame) => listener?.(frame) };
}

const outbound = (messageId: string, text: string, more: Partial<SurfaceOutbound> = {}): SurfaceOutbound => ({
  messageId,
  sessionId: "session-1",
  text,
  createdAt: "2026-12-28T00:00:00.000Z",
  ...more,
});

describe("the Discord surface", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** Starts the surface with an owner and brings its first connection to Ready. */
  const start = async () => {
    const api = await startApi();
    const gateway = fakeGateway();
    const noesis = stubPort();
    const ending = new AbortController();
    const logged: string[] = [];
    const log = (line: string): void => void logged.push(line);
    const platform = createDiscord({
      token: TOKEN,
      apiBase: api.apiBase,
      openGateway: gateway.open,
      random: () => 0,
      reconnectMs: 5,
      log,
    });
    const served = serveSurface({
      name: "discord",
      port: noesis.port,
      platform,
      signal: ending.signal,
      pauses: { workingMs: 10, retryMs: 10 },
      log,
    });
    cleanups.push(async () => {
      ending.abort();
      await served;
      api.close();
      expect(logged.join("\n")).not.toContain(TOKEN);
    });
    noesis.send({ type: "owner", owner: OWNER });
    const socket = await gateway.hello(1);
    gateway.dispatch("READY", { session_id: "session-a", resume_gateway_url: RESUME_GATEWAY });
    return { api, gateway, noesis, socket };
  };

  it("identifies for direct messages only and keeps the heartbeat going", async () => {
    const { api, socket } = await start();
    expect(socket.url).toBe(`${GATEWAY}${QUERY}`);
    expect(socket.sent).toHaveLength(1);
    expect(field(socket.sent[0], "op")).toBe(2);
    expect(field(field(socket.sent[0], "d"), "token")).toBe(TOKEN);
    expect(field(field(socket.sent[0], "d"), "intents")).toBe(4_096);
    await vi.waitFor(() => expect(socket.heartbeats.length).toBeGreaterThan(2));
    expect(socket.closes).toEqual([]);
    const asked = api.to("GET", "/gateway/bot")[0];
    expect(asked?.authorization).toBe(`Bot ${TOKEN}`);
    expect(asked?.userAgent).toMatch(/^DiscordBot \(/u);
  });

  it("hands over the owner's direct message and nothing from a server, a bot, or a stranger", async () => {
    const { gateway, noesis } = await start();
    gateway.says({ id: "7", guild_id: "5", author: { id: OWNER }, content: "in a server" });
    gateway.says({ id: "8", author: { id: OWNER, bot: true }, content: "from a bot" });
    gateway.says({ id: "9", author: { id: STRANGER }, content: "let me in" });
    gateway.says({
      id: "10",
      author: { id: OWNER },
      content: "and the tax step?",
      message_reference: { message_id: "500", channel_id: DIRECT },
    });
    gateway.says({ id: "11", author: { id: OWNER }, content: "what is new?" });
    await vi.waitFor(() => expect(noesis.received).toHaveLength(2));
    expect(noesis.received).toEqual([
      { conversation: DIRECT, messageId: "10", sender: OWNER, text: "and the tax step?", replyTo: "500" },
      { conversation: DIRECT, messageId: "11", sender: OWNER, text: "what is new?" },
    ]);
  });

  it("opens the direct message for a message that has no conversation, and posts it there", async () => {
    const { api, noesis } = await start();
    noesis.send({ type: "message", message: outbound("m1", "The import is **done**.") });
    await vi.waitFor(() => expect(noesis.settled).toHaveLength(1));
    expect(noesis.settled[0]).toEqual({
      messageId: "m1",
      settlement: { status: "delivered", conversation: DIRECT, platformIds: ["500"] },
    });
    expect(api.to("POST", "/users/@me/channels")[0]?.body).toEqual({ recipient_id: OWNER });
    const posted = api.to("POST", `/channels/${DIRECT}/messages`)[0]?.body;
    expect(posted).toEqual({
      content: "The import is **done**.",
      allowed_mentions: { parse: [] },
      nonce: expect.any(String),
      enforce_nonce: true,
    });
  });

  it("lets the owner approve an action with a button and answers the click with the new message", async () => {
    const { api, gateway, noesis } = await start();
    noesis.send({
      type: "message",
      message: outbound("m1", "Run `rm -r build`? **ok** @everyone", {
        conversation: DIRECT,
        requestId: "request-1",
      }),
    });
    await vi.waitFor(() => expect(noesis.settled).toHaveLength(1));
    // Discord has no literal mode, so every mark gets a backslash and is shown as itself.
    const literal = "Run \\`rm \\-r build\\`\\? \\*\\*ok\\*\\* \\@everyone";
    const asking = api.to("POST", `/channels/${DIRECT}/messages`)[0]?.body;
    expect(field(asking, "content")).toBe(literal);
    expect(field(asking, "allowed_mentions")).toEqual({ parse: [] });
    const rows = asList(field(asking, "components"));
    expect(rows).toHaveLength(1);
    const buttons = asList(field(rows[0], "components"));
    expect(buttons.map((button) => asText(field(button, "label")))).toEqual(["Approve", "Deny"]);
    const approve = asText(field(buttons[0], "custom_id")) ?? "";
    expect(approve).not.toBe("");
    expect(approve).not.toContain("request-1");

    gateway.dispatch("INTERACTION_CREATE", {
      id: "i1",
      token: "click-secret",
      type: 3,
      data: { component_type: 2, custom_id: approve },
      channel_id: DIRECT,
      message: { id: "500" },
      user: { id: OWNER },
    });
    const callback = "/interactions/i1/click-secret/callback";
    await vi.waitFor(() => expect(api.to("POST", callback)).toHaveLength(1));
    expect(noesis.answers).toEqual([
      { requestId: "request-1", answer: { kind: "action", result: { action: "approve" } } },
    ]);
    expect(api.to("POST", callback)[0]?.body).toEqual({
      type: 7,
      data: {
        content: `${literal}\n\nApproved`,
        allowed_mentions: { parse: [] },
        components: [],
      },
    });
    expect(api.calls.filter((call) => call.method === "PATCH")).toEqual([]);
  });

  it("opens no socket when it is stopped while it asks where the gateway is", async () => {
    const api = await startApi();
    cleanups.push(api.close);
    api.holdGateway();
    const gateway = fakeGateway();
    const ending = new AbortController();
    const platform = createDiscord({
      token: TOKEN,
      apiBase: api.apiBase,
      openGateway: gateway.open,
      log: () => undefined,
    });
    const handlers = { message: async () => undefined, click: async () => "" };
    const receiving = platform.receive(handlers, ending.signal);
    await vi.waitFor(() => expect(api.to("GET", "/gateway/bot")).toHaveLength(1));
    ending.abort();
    await receiving;
    expect(gateway.sockets).toEqual([]);
  });

  it("resumes the session with its id and the last sequence after the socket closes", async () => {
    const { api, gateway, noesis, socket } = await start();
    gateway.says({ id: "10", author: { id: OWNER }, content: "before the drop" });
    await vi.waitFor(() => expect(noesis.received).toHaveLength(1));
    const sequence = gateway.lastSequence();
    socket.events.close(1_006);

    const second = await gateway.hello(2);
    expect(second.url).toBe(`${RESUME_GATEWAY}${QUERY}`);
    expect(second.sent).toEqual([{ op: 6, d: { token: TOKEN, session_id: "session-a", seq: sequence } }]);
    expect(api.to("GET", "/gateway/bot")).toHaveLength(1);

    gateway.dispatch("RESUMED", {});
    gateway.says({ id: "11", author: { id: OWNER }, content: "after the drop" });
    await vi.waitFor(() => expect(noesis.received).toHaveLength(2));
  });
});
