import { setTimeout as delay } from "node:timers/promises";
import {
  asList,
  asNumber,
  asText,
  field,
  hasFailure,
  readJson,
  retryAfterOf,
  splitText,
  surfaceError,
  type Json,
  type PlatformHandlers,
  type PostOptions,
  type SurfacePlatform,
} from "@noesis/surface-kit";

export const DEFAULT_API_BASE = "https://slack.com/api";

/** The open connection of Socket Mode, as far as this surface uses it. */
export interface SlackSocket {
  readonly send: (text: string) => void;
  readonly close: () => void;
}

/** Connects to an address that Slack gave. `closed` is also called when the connection fails. */
export type OpenSocket = (
  url: string,
  on: { readonly message: (text: string) => void; readonly closed: () => void },
) => SlackSocket;

/** The `WebSocket` that Node has built in. */
export const openWebSocket: OpenSocket = (url, on) => {
  const socket = new WebSocket(url);
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") on.message(event.data);
  });
  socket.addEventListener("close", () => on.closed());
  socket.addEventListener("error", () => on.closed());
  return { send: (text) => socket.send(text), close: () => socket.close() };
};

export interface SlackOptions {
  /** The bot's token, for every call but the one that opens a connection. */
  readonly botToken: string;
  /** The app-level token, which only opens a connection of Socket Mode. */
  readonly appToken: string;
  /** Where the Web API is, without a slash at the end. */
  readonly apiBase: string;
  readonly openSocket: OpenSocket;
  /** The pause before a second try to connect. It doubles with each try. */
  readonly retryMs?: number;
  /** How often an open connection is looked at. */
  readonly watchMs?: number;
  /** Takes one line about something that went wrong. By default it goes to standard error. */
  readonly log?: (line: string) => void;
}

/** `markdown_text` and a `markdown` block take 12,000 characters. The rest is a margin. */
const MAX_TEXT = 11_000;
/** The plain text that a notification shows for a message made of blocks. */
const MAX_FALLBACK = 1_000;
const CALL_TIMEOUT_MS = 30_000;
const RETRY_MAX_MS = 60_000;
/** How long Slack has to greet a new connection. */
const HELLO_MS = 30_000;
/** How long a connection is kept when Slack does not say how long it lasts. */
const LIFETIME_SECONDS = 3_600;
const LIFETIME_MARGIN_MS = 60_000;
const REMEMBERED_EVENTS = 1_000;

/** The error codes that say Slack could not do it now. A code it does not know stays an error for good. */
const TEMPORARY = new Set([
  "ratelimited",
  "service_unavailable",
  "internal_error",
  "request_timeout",
  "fatal_error",
  "team_added_to_org",
]);
/** The error codes that say the token or the app is wrong, so that no call will ever work. */
const UNUSABLE = new Set([
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "not_allowed_token_type",
  "missing_scope",
]);

const TOKENS = {
  bot: { variable: "SLACK_BOT_TOKEN", secret: "slack-bot-token" },
  app: { variable: "SLACK_APP_TOKEN", secret: "slack-app-token" },
} as const;

type Fields = { readonly [key: string]: Json | undefined };

const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** Where a call goes: the direct channel, and the thread in it when the conversation is one. */
interface SlackPlace {
  readonly channel: string;
  readonly thread_ts?: string;
}

function placeOf(conversation: string): SlackPlace {
  const [channel, thread, ...more] = conversation.split(":");
  if (channel === undefined || channel === "" || thread === "" || more.length > 0)
    throw surfaceError(`"${conversation}" is not a Slack conversation.`, "permanent");
  return thread === undefined ? { channel } : { channel, thread_ts: thread };
}

/** A text object of the type `plain_text` takes 3000 characters. */
const MAX_PLAIN_BLOCK = 3_000;

/** The blocks that show text: as Markdown, or exactly as it is, which may take several blocks. */
const textBlocks = (text: string, literal: boolean): readonly Json[] =>
  literal
    ? splitText(text, MAX_PLAIN_BLOCK).map((part) => ({
        type: "section",
        text: { type: "plain_text", text: part, emoji: false },
      }))
    : [{ type: "markdown", text }];

/**
 * Slack as a place to reach the user: the direct message with a bot, read through Socket Mode. It
 * checks the bot's token first and throws an `unusable` `surfaceError` when Slack does not accept it.
 */
export async function createSlack(options: SlackOptions): Promise<SurfacePlatform> {
  const { apiBase, openSocket } = options;
  const tokens = { bot: options.botToken, app: options.appToken };
  const retryMs = options.retryMs ?? 1_000;
  const watchMs = options.watchMs ?? 15_000;
  const log = options.log ?? ((line: string) => console.error(line));

  /** Rejects when any call finds that the surface cannot work, so that receiving ends with it. */
  const broken = Promise.withResolvers<never>();
  broken.promise.catch(() => undefined);
  /** The text blocks of each posted message that still has buttons. An update has to send them again. */
  const withButtons = new Map<string, readonly Json[]>();
  /** The message whose buttons were taken away last. */
  let updated = "";

  const call = async (method: string, token: keyof typeof TOKENS, body: Fields = {}): Promise<Json> => {
    let status: number;
    let retryAfter: string | null;
    let reply: Json | undefined;
    try {
      const response = await fetch(`${apiBase}/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens[token]}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      status = response.status;
      retryAfter = response.headers.get("retry-after");
      reply = readJson(await response.text());
    } catch {
      throw surfaceError(`Slack did not answer ${method}.`, "temporary");
    }
    if (field(reply, "ok") === true && reply !== undefined) return reply;
    const code = asText(field(reply, "error")) ?? `HTTP ${String(status)}`;
    const message = `Slack refused ${method}: ${code}`;
    if (status === 429) {
      const seconds = Number(retryAfter ?? "");
      throw surfaceError(
        message,
        "temporary",
        (Number.isFinite(seconds) && seconds > 0 ? seconds : 1) * 1_000,
      );
    }
    if (UNUSABLE.has(code)) {
      const { variable, secret } = TOKENS[token];
      const unusable = surfaceError(
        `${message}. Check the token in ${variable}, which is set with \`noesis secrets set ${secret}\`, and the scopes of the Slack app.`,
        "unusable",
      );
      broken.reject(unusable);
      throw unusable;
    }
    if (TEMPORARY.has(code) || status >= 500 || reply === undefined) throw surfaceError(message, "temporary");
    throw surfaceError(message, "permanent");
  };

  await call("auth.test", "bot");

  const post = async (conversation: string, text: string, options: PostOptions = {}): Promise<string> => {
    const place = placeOf(conversation);
    const { buttons } = options;
    const literal = options.literal === true;
    const shown = textBlocks(text, literal);
    const actions: readonly Json[] =
      buttons === undefined
        ? []
        : [
            {
              type: "actions",
              elements: buttons.map((button) => ({
                type: "button",
                text: { type: "plain_text", text: button.label },
                action_id: button.kind,
                value: button.token,
                style: button.kind === "approve" ? "primary" : "danger",
              })),
            },
          ];
    // Buttons and literal text need blocks, and Slack takes no `markdown_text` together with blocks.
    // `text` is then only what a notification shows, and Slack reads no Markdown in it.
    const content: Fields =
      buttons === undefined && !literal
        ? { markdown_text: text }
        : { text: text.slice(0, MAX_FALLBACK), mrkdwn: false, blocks: [...shown, ...actions] };
    const sent = await call("chat.postMessage", "bot", { ...place, ...content });
    const ts = asText(field(sent, "ts"));
    if (ts === undefined) throw surfaceError("Slack did not say which message it posted.", "permanent");
    if (buttons !== undefined) withButtons.set(`${place.channel} ${ts}`, shown);
    return ts;
  };

  const clearButtons = async (conversation: string, platformId: string, note: string): Promise<void> => {
    const { channel } = placeOf(conversation);
    const key = `${channel} ${platformId}`;
    // The text goes back in the same blocks, so it is shown as it was.
    const shown = withButtons.get(key);
    // Its buttons are gone already. Another update without the blocks would leave only the note.
    if (shown === undefined) return;
    const noteBlock: Json = { type: "context", elements: [{ type: "plain_text", text: note }] };
    await call("chat.update", "bot", {
      channel,
      ts: platformId,
      text: note,
      blocks: [...shown, noteBlock],
    });
    withButtons.delete(key);
    updated = key;
  };

  const onMessage = async (event: Json | undefined, handlers: PlatformHandlers): Promise<void> => {
    if (field(event, "type") !== "message" || field(event, "channel_type") !== "im") return;
    const subtype = field(event, "subtype");
    // Every other subtype is a note of Slack itself, such as that a message was changed.
    if (field(event, "bot_id") !== undefined || (subtype !== undefined && subtype !== "file_share")) return;
    const channel = asText(field(event, "channel"));
    const sender = asText(field(event, "user"));
    const ts = asText(field(event, "ts"));
    if (channel === undefined || sender === undefined || ts === undefined) return;
    const thread = asText(field(event, "thread_ts"));
    // Slack sends these three signs escaped, and the ampersand last so that "&amp;lt;" stays "&lt;".
    const text = (asText(field(event, "text")) ?? "")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
    const attached = asList(field(event, "files")).length > 0;
    await handlers.message({
      // Each message outside a thread starts a thread of its own, and the answer goes into it.
      conversation: `${channel}:${thread ?? ts}`,
      messageId: ts,
      sender,
      text,
      // The first message of the thread may be one that the bot posted for a session.
      replyTo: thread,
      leftOut: !attached
        ? undefined
        : text === ""
          ? "Only text is taken for now."
          : "The attachment was left out. Only text is taken for now.",
    });
  };

  const onClick = async (payload: Json | undefined, handlers: PlatformHandlers): Promise<void> => {
    if (field(payload, "type") !== "block_actions") return;
    const container = field(payload, "container");
    const message = field(payload, "message");
    const channel = asText(field(container, "channel_id")) ?? asText(field(field(payload, "channel"), "id"));
    const ts = asText(field(container, "message_ts")) ?? asText(field(message, "ts"));
    const sender = asText(field(field(payload, "user"), "id"));
    const token = asText(field(asList(field(payload, "actions"))[0], "value"));
    if (channel === undefined || ts === undefined || sender === undefined || token === undefined) return;
    const key = `${channel} ${ts}`;
    updated = "";
    const note = await handlers.click({ sender, token, conversation: channel, platformId: ts });
    // A click that changed the message needs no other answer. Any other gets its answer in the thread.
    if (updated === key) return;
    const thread = asText(field(message, "thread_ts")) ?? ts;
    await call("chat.postMessage", "bot", { channel, thread_ts: thread, markdown_text: note });
  };

  const receive = async (handlers: PlatformHandlers, signal: AbortSignal): Promise<void> => {
    /** The events that were handled, because Slack sends one again when the answer was late. */
    const seen = new Set<string>();
    /** One message or click is handled after the other. */
    let handling: Promise<void> = Promise.resolve();
    let pause = retryMs;

    const handle = async (envelope: Json): Promise<void> => {
      const payload = field(envelope, "payload");
      const type = field(envelope, "type");
      if (type === "interactive") {
        await onClick(payload, handlers);
        return;
      }
      if (type !== "events_api") return;
      const eventId = asText(field(payload, "event_id"));
      if (eventId !== undefined) {
        if (seen.has(eventId)) return;
        seen.add(eventId);
        const [oldest] = seen;
        if (seen.size > REMEMBERED_EVENTS && oldest !== undefined) seen.delete(oldest);
      }
      await onMessage(field(payload, "event"), handlers);
    };

    /** Stays on one connection until it ends. `asked`: Slack wants a new one. `lost`: it failed. */
    const listen = async (url: string): Promise<"asked" | "lost" | "disabled" | "stopped"> => {
      const ended = Promise.withResolvers<"asked" | "lost" | "disabled" | "stopped">();
      let deadline = Date.now() + HELLO_MS;
      let lastLook = Date.now();
      // The stop may have come while Slack was asked for the address.
      if (signal.aborted) return "stopped";
      const socket = openSocket(url, {
        message: (text) => {
          const frame = readJson(text);
          const type = field(frame, "type");
          if (type === "hello") {
            const seconds = asNumber(field(field(frame, "debug_info"), "approximate_connection_time"));
            deadline = Date.now() + (seconds ?? LIFETIME_SECONDS) * 1_000 + LIFETIME_MARGIN_MS;
            pause = retryMs;
            return;
          }
          if (type === "disconnect") {
            ended.resolve(field(frame, "reason") === "link_disabled" ? "disabled" : "asked");
            return;
          }
          const envelopeId = asText(field(frame, "envelope_id"));
          if (frame === undefined || envelopeId === undefined) return;
          // Slack sends again what is not acknowledged at once, so this comes before any work.
          socket.send(JSON.stringify({ envelope_id: envelopeId }));
          handling = handling
            .then(async () => await handle(frame))
            .catch((cause: unknown) => log(`An event was not handled: ${reasonOf(cause)}`));
        },
        closed: () => ended.resolve("lost"),
      });
      // A connection that died says nothing, and this program cannot see the pings of Slack. So a
      // connection is given up when it is older than Slack said it lasts, when no greeting came, and
      // when the clock jumped, which means the computer slept.
      const watch = setInterval(() => {
        const now = Date.now();
        if (now > deadline || now - lastLook > 3 * watchMs) ended.resolve("lost");
        lastLook = now;
      }, watchMs);
      const stop = (): void => ended.resolve("stopped");
      signal.addEventListener("abort", stop, { once: true });
      // A listener that is added after the stop is never called.
      if (signal.aborted) stop();
      try {
        return await Promise.race([ended.promise, broken.promise]);
      } finally {
        clearInterval(watch);
        signal.removeEventListener("abort", stop);
        socket.close();
      }
    };

    while (!signal.aborted) {
      let outcome: "asked" | "lost" | "disabled" | "stopped";
      try {
        // The address works once, so each connection asks for a new one.
        const url = asText(field(await call("apps.connections.open", "app"), "url"));
        if (url === undefined) throw surfaceError("Slack gave no address to connect to.", "temporary");
        outcome = await listen(url);
      } catch (cause) {
        if (hasFailure(cause, "unusable")) throw cause;
        log(`The connection to Slack failed: ${reasonOf(cause)}`);
        outcome = "lost";
        pause = Math.max(pause, retryAfterOf(cause) ?? 0);
      }
      if (outcome === "disabled")
        throw surfaceError(
          "Socket Mode is turned off for the Slack app. Turn it on in the app's settings under Socket Mode.",
          "unusable",
        );
      if (outcome !== "lost") continue;
      await delay(pause, undefined, { signal }).catch(() => undefined);
      pause = Math.min(pause * 2, RETRY_MAX_MS);
    }
    await handling;
  };

  return {
    maxLength: MAX_TEXT,
    receive,
    post,
    open: async (owner) => {
      const opened = await call("conversations.open", "bot", { users: owner });
      const channel = asText(field(field(opened, "channel"), "id"));
      if (channel === undefined)
        throw surfaceError("Slack did not say which direct message it opened.", "permanent");
      return channel;
    },
    // A message outside a thread is the first of a thread, and an answer to it names that thread.
    conversationOf: (conversation, platformId) =>
      placeOf(conversation).thread_ts === undefined ? `${conversation}:${platformId}` : conversation,
    clearButtons,
    // Slack shows no typing for a plain bot. Only an app that is declared as an agent can show a
    // status, and this one is not, so the answer simply arrives when it is done.
    showWorking: async () => undefined,
  };
}
