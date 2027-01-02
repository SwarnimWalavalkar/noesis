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
  hasFailure,
  readJson,
  serveSurface,
  type Json,
  type JsonObject,
  type SurfacePort,
} from "@noesis/surface-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSlack, type OpenSocket } from "../src/slack.ts";

const BOT_TOKEN = "xoxb-secret";
const APP_TOKEN = "xapp-secret";
const OWNER = "U111";
const STRANGER = "U222";
const DIRECT = "D111";

interface ApiCall {
  readonly method: string;
  readonly token: string;
  readonly body: Json | undefined;
}

/** A Web API on a local port that records every call. */
async function startSlack() {
  const calls: ApiCall[] = [];
  let nextTs = 500;
  let nextSocket = 1;
  const server: Server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (text += chunk));
    request.on("end", () => {
      const method = request.url?.split("/").at(-1) ?? "";
      calls.push({ method, token: request.headers.authorization ?? "", body: readJson(text) });
      const answer = (result: JsonObject): void => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, ...result }));
      };
      if (method === "apps.connections.open") answer({ url: `wss://fake/${String(nextSocket++)}` });
      else if (method === "conversations.open") answer({ channel: { id: DIRECT } });
      else if (method === "chat.postMessage") answer({ channel: DIRECT, ts: `${String(nextTs++)}.0001` });
      else answer({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake listens on no port.");
  return {
    apiBase: `http://127.0.0.1:${String(address.port)}`,
    calls,
    named: (method: string) => calls.filter((call) => call.method === method),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Sockets that record what is sent on them and take frames by hand. */
function fakeSockets() {
  const sockets: {
    readonly url: string;
    readonly sent: (Json | undefined)[];
    readonly receive: (frame: JsonObject) => void;
    closed: boolean;
  }[] = [];
  let envelopes = 0;
  const openSocket: OpenSocket = (url, on) => {
    const socket = {
      url,
      sent: new Array<Json | undefined>(),
      receive: (frame: JsonObject) => on.message(JSON.stringify(frame)),
      closed: false,
    };
    sockets.push(socket);
    queueMicrotask(() =>
      socket.receive({ type: "hello", debug_info: { approximate_connection_time: 3600 } }),
    );
    return { send: (text) => void socket.sent.push(readJson(text)), close: () => (socket.closed = true) };
  };
  /** Sends one envelope on the newest connection and gives its id. */
  const push = (type: string, payload: JsonObject): string => {
    const envelopeId = `envelope-${String(++envelopes)}`;
    sockets.at(-1)?.receive({ type, envelope_id: envelopeId, payload });
    return envelopeId;
  };
  return {
    sockets,
    openSocket,
    says: (eventId: string, event: JsonObject) =>
      push("events_api", {
        type: "event_callback",
        event_id: eventId,
        event: { type: "message", channel_type: "im", channel: DIRECT, ...event },
      }),
    clicks: (user: string, value: string, ts: string) =>
      push("interactive", {
        type: "block_actions",
        user: { id: user },
        actions: [{ action_id: "approve", value }],
        container: { channel_id: DIRECT, message_ts: ts },
        message: { ts },
      }),
    acknowledged: () =>
      sockets.flatMap((socket) => socket.sent.map((ack) => asText(field(ack, "envelope_id")))),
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

describe("the Slack surface", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const start = async () => {
    const slack = await startSlack();
    const wire = fakeSockets();
    const noesis = stubPort();
    const ending = new AbortController();
    const logged: string[] = [];
    const log = (line: string): void => void logged.push(line);
    const platform = await createSlack({
      botToken: BOT_TOKEN,
      appToken: APP_TOKEN,
      apiBase: slack.apiBase,
      openSocket: wire.openSocket,
      retryMs: 10,
      log,
    });
    const served = serveSurface({
      name: "slack-bot",
      port: noesis.port,
      platform,
      signal: ending.signal,
      pauses: { workingMs: 10, retryMs: 10 },
      log,
    }).catch((cause: unknown) => cause);
    cleanups.push(async () => {
      ending.abort();
      await served;
      slack.close();
      expect(logged.join("\n")).not.toContain(BOT_TOKEN);
      expect(logged.join("\n")).not.toContain(APP_TOKEN);
    });
    noesis.send({ type: "owner", owner: OWNER });
    await vi.waitFor(() => expect(wire.sockets).toHaveLength(1));
    return { slack, wire, noesis, served };
  };

  it("hands over the owner's direct messages by thread and nothing else, and acknowledges all of it", async () => {
    const { slack, wire, noesis } = await start();
    const sent = [
      wire.says("Ev1", { user: OWNER, text: "from a bot", ts: "100.0001", bot_id: "B1" }),
      wire.says("Ev2", { user: OWNER, text: "in a channel", ts: "100.0002", channel_type: "channel" }),
      wire.says("Ev3", { user: OWNER, text: "changed", ts: "100.0003", subtype: "message_changed" }),
      wire.says("Ev4", { user: STRANGER, text: "let me in", ts: "100.0004" }),
      wire.says("Ev5", { user: OWNER, text: "what is new?", ts: "100.0005" }),
      wire.says("Ev5", { user: OWNER, text: "what is new?", ts: "100.0005" }),
      wire.says("Ev6", {
        user: OWNER,
        text: "a &amp;&amp; b &lt;c&gt;?",
        ts: "100.0006",
        thread_ts: "90.0001",
      }),
    ];
    await vi.waitFor(() => expect(noesis.received).toHaveLength(2));
    expect(noesis.received).toEqual([
      { conversation: `${DIRECT}:100.0005`, messageId: "100.0005", sender: OWNER, text: "what is new?" },
      {
        conversation: `${DIRECT}:90.0001`,
        messageId: "100.0006",
        sender: OWNER,
        text: "a && b <c>?",
        replyTo: "90.0001",
      },
    ]);
    expect(wire.acknowledged()).toEqual(sent);
    expect(slack.named("chat.postMessage")).toEqual([]);
    expect(slack.named("apps.connections.open").map((call) => call.token)).toEqual([`Bearer ${APP_TOKEN}`]);
    expect(slack.named("auth.test").map((call) => call.token)).toEqual([`Bearer ${BOT_TOKEN}`]);
  });

  it("posts a message that has no conversation yet outside any thread, and an answer into its thread", async () => {
    const { slack, wire, noesis } = await start();
    noesis.send({ type: "message", message: outbound("m1", "The import is **done**.") });
    noesis.send({
      type: "message",
      message: outbound("m2", "Nothing is new.", { conversation: `${DIRECT}:100.0005` }),
    });
    await vi.waitFor(() => expect(noesis.settled).toHaveLength(2));
    expect(slack.named("conversations.open").map((call) => call.body)).toEqual([{ users: OWNER }]);
    expect(slack.named("chat.postMessage").map((call) => call.body)).toEqual([
      { channel: DIRECT, markdown_text: "The import is **done**." },
      { channel: DIRECT, thread_ts: "100.0005", markdown_text: "Nothing is new." },
    ]);
    expect(noesis.settled).toEqual([
      {
        messageId: "m1",
        settlement: {
          status: "delivered",
          conversation: `${DIRECT}:500.0001`,
          platformIds: ["500.0001"],
        },
      },
      {
        messageId: "m2",
        settlement: { status: "delivered", conversation: `${DIRECT}:100.0005`, platformIds: ["501.0001"] },
      },
    ]);

    // What the owner answers in the thread under the first message names the conversation it was reported with.
    wire.says("Ev1", { user: OWNER, text: "which import?", ts: "600.0001", thread_ts: "500.0001" });
    await vi.waitFor(() => expect(noesis.received).toHaveLength(1));
    expect(noesis.received[0]).toEqual({
      conversation: `${DIRECT}:500.0001`,
      messageId: "600.0001",
      sender: OWNER,
      text: "which import?",
      replyTo: "500.0001",
    });
  });

  it("lets only the owner approve an action with a button, and then takes the buttons away", async () => {
    const { slack, wire, noesis } = await start();
    const text = "Run `rm -r build`? *ok* <https://example.com|safe>";
    // Slack shows a `plain_text` object exactly as it is, so no markup in the action is read.
    const literal = { type: "section", text: { type: "plain_text", text, emoji: false } };
    noesis.send({
      type: "message",
      message: outbound("m1", text, { conversation: `${DIRECT}:100.0005`, requestId: "request-1" }),
    });
    await vi.waitFor(() => expect(noesis.settled).toHaveLength(1));
    const posted = slack.named("chat.postMessage")[0]?.body;
    expect(field(posted, "markdown_text")).toBeUndefined();
    expect(field(posted, "text")).toBe(text);
    expect(field(posted, "mrkdwn")).toBe(false);
    const [shown, actions] = asList(field(posted, "blocks"));
    expect(shown).toEqual(literal);
    const buttons = asList(field(actions, "elements"));
    expect(buttons.map((button) => asText(field(field(button, "text"), "text")))).toEqual([
      "Approve",
      "Deny",
    ]);
    const approve = asText(field(buttons[0], "value")) ?? "";
    expect(approve).not.toBe("");
    expect(approve).not.toContain("request-1");

    const strangers = wire.clicks(STRANGER, approve, "500.0001");
    await vi.waitFor(() => expect(slack.named("chat.postMessage")).toHaveLength(2));
    expect(noesis.answers).toEqual([]);
    expect(slack.named("chat.update")).toEqual([]);

    const owners = wire.clicks(OWNER, approve, "500.0001");
    await vi.waitFor(() => expect(slack.named("chat.update")).toHaveLength(1));
    expect(noesis.answers).toEqual([
      { requestId: "request-1", answer: { kind: "action", result: { action: "approve" } } },
    ]);
    expect(slack.named("chat.update")[0]?.body).toEqual({
      channel: DIRECT,
      ts: "500.0001",
      text: "Approved",
      blocks: [literal, { type: "context", elements: [{ type: "plain_text", text: "Approved" }] }],
    });
    expect(wire.acknowledged()).toEqual([strangers, owners]);
    expect(slack.named("chat.postMessage")).toHaveLength(2);
  });

  it("connects again when Slack asks for it, and ends as unusable when Socket Mode is turned off", async () => {
    const { slack, wire, noesis, served } = await start();
    wire.sockets[0]?.receive({ type: "disconnect", reason: "refresh_requested" });
    await vi.waitFor(() => expect(wire.sockets).toHaveLength(2));
    expect(wire.sockets[0]?.closed).toBe(true);
    expect(wire.sockets.map((socket) => socket.url)).toEqual(["wss://fake/1", "wss://fake/2"]);
    expect(slack.named("apps.connections.open")).toHaveLength(2);

    wire.says("Ev1", { user: OWNER, text: "still there?", ts: "100.0001" });
    await vi.waitFor(() => expect(noesis.received).toHaveLength(1));

    wire.sockets[1]?.receive({ type: "disconnect", reason: "link_disabled" });
    expect(hasFailure(await served, "unusable")).toBe(true);
    expect(wire.sockets).toHaveLength(2);
  });
});
