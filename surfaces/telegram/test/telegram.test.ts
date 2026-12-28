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
  type SurfacePort,
} from "@noesis/surface-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelegram } from "../src/telegram.ts";

const TOKEN = "42:secret";
const OWNER = 111;
const STRANGER = 222;

interface BotCall {
  readonly method: string;
  readonly body: Json | undefined;
}

/** A Bot API on a local port that records every call and hands out the updates it is given. */
async function startTelegram() {
  const calls: BotCall[] = [];
  const updates: Json[] = [];
  let waiting: (() => void) | undefined;
  let nextId = 500;
  let refuseRich = false;
  let down = false;
  const server: Server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (text += chunk));
    request.on("end", () => {
      const method = request.url?.split("/").at(-1) ?? "";
      const body = readJson(text);
      const answer = (result: Json, status = 200): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            status === 200
              ? { ok: true, result }
              : { ok: false, error_code: status, description: String(result) },
          ),
        );
      };
      if (method === "getUpdates") {
        const send = (): void => answer(updates.splice(0));
        if (updates.length > 0) send();
        else waiting = send;
        return;
      }
      calls.push({ method, body });
      if (method === "getMe") answer({ id: 1, is_bot: true, has_topics_enabled: false });
      else if (method === "sendRichMessage" && down) answer("Bad Gateway", 502);
      else if (method === "sendRichMessage" && refuseRich) answer("Bad Request: cannot parse", 400);
      else if (method === "sendRichMessage" || method === "sendMessage") answer({ message_id: nextId++ });
      else answer(true);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake listens on no port.");
  const { port } = address;
  let updateId = 0;
  const push = (update: { readonly [key: string]: Json }): void => {
    updates.push({ update_id: ++updateId, ...update });
    waiting?.();
    waiting = undefined;
  };
  return {
    apiBase: `http://127.0.0.1:${String(port)}`,
    calls,
    named: (method: string) => calls.filter((call) => call.method === method),
    refuseRichMessages: () => (refuseRich = true),
    setDown: (value: boolean) => (down = value),
    says: (from: number, text: string, messageId: number) =>
      push({
        message: { message_id: messageId, from: { id: from }, chat: { id: from, type: "private" }, text },
      }),
    clicks: (from: number, data: string, messageId: number) =>
      push({
        callback_query: {
          id: `q${String(messageId)}-${String(from)}`,
          from: { id: from },
          data,
          message: { message_id: messageId, chat: { id: OWNER, type: "private" } },
        },
      }),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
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

const outbound = (messageId: string, text: string, requestId?: string): SurfaceOutbound => {
  const message = {
    messageId,
    sessionId: "session-1",
    conversation: String(OWNER),
    text,
    createdAt: "2026-12-28T00:00:00.000Z",
  };
  return requestId === undefined ? message : { ...message, requestId };
};

describe("the Telegram surface", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const start = async (owner: string | null) => {
    const telegram = await startTelegram();
    const noesis = stubPort();
    const ending = new AbortController();
    const logged: string[] = [];
    const log = (line: string): void => void logged.push(line);
    const platform = await createTelegram({ token: TOKEN, apiBase: telegram.apiBase, retryMs: 10, log });
    const served = serveSurface({
      name: "telegram",
      port: noesis.port,
      platform,
      signal: ending.signal,
      pauses: { workingMs: 10, retryMs: 10 },
      log,
    });
    cleanups.push(async () => {
      ending.abort();
      await served;
      telegram.close();
      expect(logged.join("\n")).not.toContain(TOKEN);
    });
    noesis.send({ type: "owner", owner });
    return { telegram, noesis };
  };

  it("tells a sender their id and takes nothing while nobody is the owner", async () => {
    const { telegram, noesis } = await start(null);
    telegram.says(STRANGER, "hello", 7);
    await vi.waitFor(() => expect(telegram.named("sendRichMessage")).toHaveLength(1));
    const posted = telegram.named("sendRichMessage")[0]?.body;
    expect(field(posted, "chat_id")).toBe(STRANGER);
    expect(asText(field(field(posted, "rich_message"), "markdown"))).toContain(
      `noesis surfaces owner telegram ${String(STRANGER)}`,
    );
    expect(noesis.received).toEqual([]);
  });

  it("hands over what the owner writes and drops what anybody else writes", async () => {
    const { telegram, noesis } = await start(String(OWNER));
    telegram.says(STRANGER, "let me in", 7);
    telegram.says(OWNER, "what is new?", 8);
    await vi.waitFor(() => expect(noesis.received).toHaveLength(1));
    expect(noesis.received).toEqual([
      { conversation: String(OWNER), messageId: "8", sender: String(OWNER), text: "what is new?" },
    ]);
    await vi.waitFor(() => expect(telegram.named("sendChatAction")).not.toHaveLength(0));
    expect(telegram.named("sendRichMessage")).toEqual([]);
  });

  it("stops trying to post a message once the owner is no longer the one it was for", async () => {
    const { telegram, noesis } = await start(String(OWNER));
    telegram.setDown(true);
    noesis.send({ type: "message", message: outbound("m1", "For the first owner only.") });
    await vi.waitFor(() => expect(telegram.named("sendRichMessage")).not.toHaveLength(0));
    noesis.send({ type: "owner", owner: String(STRANGER) });
    // Telegram stays down, so only the change of the owner can end the tries.
    await new Promise((resolve) => setTimeout(resolve, 30));
    const tries = telegram.named("sendRichMessage").length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(telegram.named("sendRichMessage")).toHaveLength(tries);
    expect(noesis.settled).toEqual([]);
  });

  it("posts a message that waits, also as plain text when the rich one is refused", async () => {
    const { telegram, noesis } = await start(String(OWNER));
    noesis.send({ type: "message", message: outbound("m1", "The import is **done**.") });
    await vi.waitFor(() => expect(noesis.settled).toHaveLength(1));
    expect(noesis.settled[0]).toEqual({
      messageId: "m1",
      settlement: { status: "delivered", conversation: String(OWNER), platformIds: ["500"] },
    });
    expect(telegram.named("sendRichMessage")[0]?.body).toEqual({
      chat_id: OWNER,
      rich_message: { markdown: "The import is **done**." },
    });

    telegram.refuseRichMessages();
    noesis.send({ type: "message", message: outbound("m2", "Odd <markup") });
    await vi.waitFor(() => expect(noesis.settled).toHaveLength(2));
    expect(telegram.named("sendMessage")[0]?.body).toEqual({ chat_id: OWNER, text: "Odd <markup" });
    expect(noesis.settled[1]?.settlement).toEqual({
      status: "delivered",
      conversation: String(OWNER),
      platformIds: ["501"],
    });
  });

  it("lets only the owner approve an action with a button, and then takes the buttons away", async () => {
    const { telegram, noesis } = await start(String(OWNER));
    noesis.send({
      type: "message",
      message: outbound("m1", "Run `rm -r build`? **<b>safe</b>**", "request-1"),
    });
    await vi.waitFor(() => expect(noesis.settled).toHaveLength(1));
    // What asks for approval goes out as plain text, so Telegram reads no markup in it.
    expect(telegram.named("sendRichMessage")).toEqual([]);
    const asking = telegram.named("sendMessage")[0]?.body;
    expect(field(asking, "text")).toBe("Run `rm -r build`? **<b>safe</b>**");
    expect(field(asking, "parse_mode")).toBeUndefined();
    const buttons = asList(asList(field(field(asking, "reply_markup"), "inline_keyboard"))[0]);
    expect(buttons.map((button) => asText(field(button, "text")))).toEqual(["Approve", "Deny"]);
    const approve = asText(field(buttons[0], "callback_data")) ?? "";
    expect(approve).not.toBe("");
    expect(approve).not.toContain("request-1");

    telegram.clicks(STRANGER, approve, 500);
    await vi.waitFor(() => expect(telegram.named("answerCallbackQuery")).toHaveLength(1));
    expect(noesis.answers).toEqual([]);
    expect(telegram.named("editMessageReplyMarkup")).toEqual([]);

    telegram.clicks(OWNER, approve, 500);
    await vi.waitFor(() => expect(telegram.named("answerCallbackQuery")).toHaveLength(2));
    expect(noesis.answers).toEqual([
      { requestId: "request-1", answer: { kind: "action", result: { action: "approve" } } },
    ]);
    const edited = telegram.named("editMessageReplyMarkup")[0]?.body;
    expect(field(edited, "message_id")).toBe(500);
    expect(JSON.stringify(field(edited, "reply_markup"))).not.toContain(approve);
  });
});
