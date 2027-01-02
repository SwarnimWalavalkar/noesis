import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  asList,
  asNumber,
  asText,
  field,
  hasFailure,
  readJson,
  retryAfterOf,
  surfaceError,
  type Json,
  type JsonObject,
  type PlatformHandlers,
  type PostOptions,
  type SurfacePlatform,
} from "@noesis/surface-kit";

export const DEFAULT_API_BASE = "https://discord.com/api/v10";

/** What a gateway socket tells its user. */
export interface GatewayEvents {
  /** One payload, as JSON text. */
  readonly message: (text: string) => void;
  /** The socket is closed, also when it could never be opened. */
  readonly close: (code: number) => void;
}

export interface GatewaySocket {
  readonly send: (text: string) => void;
  readonly close: (code: number) => void;
}

/** Opens a socket to the address. A test gives one that plays the gateway. */
export type OpenGateway = (url: string, events: GatewayEvents) => GatewaySocket;

/** The `WebSocket` that Node has built in. */
const openWebSocket: OpenGateway = (url, events) => {
  const socket = new WebSocket(url);
  socket.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (typeof data === "string") events.message(data);
  });
  // A socket that fails also closes, so the close is the one end to wait for.
  socket.addEventListener("close", (event) => events.close(event.code));
  return { send: (text) => socket.send(text), close: (code) => socket.close(code) };
};

export interface DiscordOptions {
  /** The bot's token. It is never logged. */
  readonly token: string;
  /** Where the HTTP API is, without a slash at the end. */
  readonly apiBase?: string;
  readonly openGateway?: OpenGateway;
  /** A number from 0 to 1. It decides how soon the first heartbeat of a connection is sent. */
  readonly random?: () => number;
  /** The pause before the next connection. It doubles until a connection works. */
  readonly reconnectMs?: number;
  /** How long a click waits for Noesis before Discord is told that it was seen. */
  readonly clickMs?: number;
  /** Takes one line about something that went wrong. By default it goes to standard error. */
  readonly log?: (line: string) => void;
}

/** Discord takes 2000 characters. The rest is room for the line that replaces the buttons. */
const MAX_TEXT = 1_900;
/** Literal text gets a backslash before each mark, so it can become twice as long. */
const MAX_LITERAL_TEXT = MAX_TEXT / 2;

/**
 * Discord has no way to post text that it does not read as Markdown. A backslash before a
 * punctuation mark makes Discord show the mark itself, so every one of them gets one.
 */
const literally = (text: string): string => text.replace(/[!-/:-@[-`{-~]/gu, "\\$&");
const CALL_TIMEOUT_MS = 30_000;
/** Discord allows 1000 new sessions a day and takes the token away beyond that, so the pause stays long enough. */
const RECONNECT_MAX_MS = 120_000;
const DEFAULT_HEARTBEAT_MS = 45_000;
const USER_AGENT = "DiscordBot (https://github.com/SwarnimWalavalkar/noesis, 0.1.0)";

/** The intent DIRECT_MESSAGES and no other, so nothing from a server is sent and no privileged intent is needed. */
const DIRECT_MESSAGES = 4_096;
/** The kinds of gateway payload, by their `op`. */
const OP = {
  dispatch: 0,
  heartbeat: 1,
  identify: 2,
  resume: 6,
  reconnect: 7,
  invalidSession: 9,
  hello: 10,
  heartbeatAck: 11,
} as const;
/** A normal end. Discord forgets the session after it. */
const CLOSE_DONE = 1_000;
/** Any code but 1000 and 1001 keeps the session, so that the next connection can resume it. */
const CLOSE_TO_RESUME = 4_000;
/** After these Discord says not to connect again: the token, the shards, the API version, or the intents are wrong. */
const CLOSES_FOR_GOOD = [4_004, 4_010, 4_011, 4_012, 4_013, 4_014];
/** After these the session is gone, and the next connection starts a new one. */
const CLOSES_OF_THE_SESSION = [4_007, 4_009];

const INTERACTION_BUTTON = 3;
/** Answers to a click: that it was seen, or the new content of the message with the button. */
const ANSWER_SEEN = 6;
const ANSWER_UPDATE = 7;
const COMPONENT_ROW = 1;
const COMPONENT_BUTTON = 2;
const STYLE_GREEN = 3;
const STYLE_RED = 4;
/** Discord's codes for "cannot send messages to this user". */
const CANNOT_MESSAGE = [50_007, 50_278];

const TOKEN_REFUSED =
  "Discord does not accept the token in DISCORD_BOT_TOKEN. Reset the token on the Bot page of the application and set it with `noesis secrets set discord-bot-token`.";
const NEEDS_SHARED_SERVER =
  "A bot can write only to a user it shares a server with. Check the id, and that you and the bot are in one server.";

type Fields = { readonly [key: string]: Json | undefined };
type Timer = ReturnType<typeof setTimeout>;

const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** Mentions in the text of a model never notify anybody. */
const NO_MENTIONS = { parse: [] };

/**
 * Discord as a place to reach the user: direct messages with a bot, read over the gateway. The
 * first call to Discord is made by `receive`, which throws an `unusable` `surfaceError` when
 * Discord does not accept the token.
 */
export function createDiscord(options: DiscordOptions): SurfacePlatform {
  const { token } = options;
  const apiBase = options.apiBase ?? DEFAULT_API_BASE;
  const openGateway = options.openGateway ?? openWebSocket;
  const random = options.random ?? Math.random;
  const reconnectMs = options.reconnectMs ?? 1_000;
  const clickMs = options.clickMs ?? 2_000;
  const log = options.log ?? ((line: string) => console.error(line));

  /** Why the surface cannot work as it is installed, once Discord said so. Receiving ends with it. */
  let unusable: Error | undefined;
  const givingUp = new AbortController();
  const giveUp = (cause: Error): Error => {
    unusable ??= cause;
    givingUp.abort();
    return cause;
  };

  /** The content of each posted message that still has buttons, as it was sent, to keep it when they are taken away. */
  const asked = new Map<string, string>();
  /** The nonce of each post that has not worked yet, so that a second try does not post twice. */
  const nonces = new Map<string, string>();
  /** The click that is being handled, and the line that replaces its buttons once the kit gave one. */
  let clicking: { readonly platformId: string; note?: string } | undefined;

  /** One call of the HTTP API. `what` finishes the sentence "Discord refused to". */
  const call = async (
    what: string,
    method: string,
    path: string,
    body?: Fields,
    signal?: AbortSignal,
  ): Promise<Json> => {
    const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
    let response: Response;
    let reply: Json | undefined;
    try {
      response = await fetch(`${apiBase}${path}`, {
        method,
        headers: {
          authorization: `Bot ${token}`,
          "user-agent": USER_AGENT,
          "content-type": "application/json",
        },
        body: body === undefined ? null : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      reply = readJson(await response.text());
    } catch {
      // The cause is left out on purpose, because an address may hold the token of a click.
      throw surfaceError(`Discord did not answer the call to ${what}.`, "temporary");
    }
    if (response.ok) return reply ?? null;
    const { status } = response;
    if (status === 401) throw giveUp(surfaceError(TOKEN_REFUSED, "unusable"));
    const said = (asText(field(reply, "message")) ?? `HTTP ${String(status)}`).replaceAll(token, "…");
    const message = `Discord refused to ${what}: ${said}`;
    if (status === 429) {
      const seconds = asNumber(field(reply, "retry_after")) ?? 1;
      throw surfaceError(message, "temporary", Math.ceil(seconds * 1_000));
    }
    if (status >= 500) throw surfaceError(message, "temporary");
    const code = asNumber(field(reply, "code"));
    const noWay = status === 403 || status === 404 || (code !== undefined && CANNOT_MESSAGE.includes(code));
    throw surfaceError(noWay ? `${message} ${NEEDS_SHARED_SERVER}` : message, "permanent");
  };

  const messagesOf = (conversation: string): string =>
    `/channels/${encodeURIComponent(conversation)}/messages`;

  const post = async (conversation: string, text: string, options: PostOptions = {}): Promise<string> => {
    const { buttons } = options;
    const content = options.literal ? literally(text) : text;
    // The kit calls again after a failure that may pass. With the nonce of the first try, Discord
    // gives back the message of that try when it did arrive after all.
    const key = `${conversation}\n${text}`;
    const nonce = nonces.get(key) ?? randomBytes(12).toString("base64url");
    nonces.set(key, nonce);
    let sent: Json;
    try {
      sent = await call("post a message", "POST", messagesOf(conversation), {
        content,
        allowed_mentions: NO_MENTIONS,
        nonce,
        enforce_nonce: true,
        components: buttons && [
          {
            type: COMPONENT_ROW,
            components: buttons.map((button) => ({
              type: COMPONENT_BUTTON,
              style: button.kind === "approve" ? STYLE_GREEN : STYLE_RED,
              label: button.label,
              custom_id: button.token,
            })),
          },
        ],
      });
    } catch (cause) {
      if (hasFailure(cause, "permanent")) nonces.delete(key);
      throw cause;
    }
    nonces.delete(key);
    const platformId = asText(field(sent, "id"));
    if (platformId === undefined)
      throw surfaceError("Discord did not say which message it posted.", "permanent");
    if (buttons) asked.set(platformId, content);
    return platformId;
  };

  /** What a message with buttons becomes: its text, then the line, and no buttons. */
  const withoutButtons = (platformId: string, note: string): JsonObject => {
    const text = asked.get(platformId);
    return text === undefined
      ? { components: [] }
      : { content: `${text}\n\n${note}`, allowed_mentions: NO_MENTIONS, components: [] };
  };

  const clearButtons = async (conversation: string, platformId: string, note: string): Promise<void> => {
    // The answer to a click changes the message itself, so here the line is only kept for it.
    if (clicking?.platformId === platformId) {
      clicking.note = note;
      return;
    }
    await call(
      "take the buttons away",
      "PATCH",
      `${messagesOf(conversation)}/${encodeURIComponent(platformId)}`,
      withoutButtons(platformId, note),
    );
    asked.delete(platformId);
  };

  const onMessage = async (message: Json | undefined, handlers: PlatformHandlers): Promise<void> => {
    const author = field(message, "author");
    const conversation = asText(field(message, "channel_id"));
    const messageId = asText(field(message, "id"));
    const sender = asText(field(author, "id"));
    if (conversation === undefined || messageId === undefined || sender === undefined) return;
    // Only a message in a server has `guild_id`. A bot's message includes the bot's own.
    if (asText(field(message, "guild_id")) !== undefined || field(author, "bot") === true) return;
    const text = asText(field(message, "content")) ?? "";
    const attached = asList(field(message, "attachments")).length > 0;
    await handlers.message({
      conversation,
      messageId,
      sender,
      text,
      replyTo: asText(field(field(message, "message_reference"), "message_id")),
      leftOut: !attached
        ? undefined
        : text === ""
          ? "Only text is taken for now."
          : "The attachment was left out. Only text is taken for now.",
    });
  };

  /**
   * A click on a button. Discord shows it as failed unless it gets an answer within three seconds,
   * so the time starts here, when the click arrives, and not when its turn to be handled comes.
   * The returned function handles it.
   */
  const onClick = (interaction: Json | undefined, handlers: PlatformHandlers): (() => Promise<void>) => {
    const id = asText(field(interaction, "id"));
    const secret = asText(field(interaction, "token"));
    if (field(interaction, "type") !== INTERACTION_BUTTON || id === undefined || secret === undefined)
      return async () => undefined;

    let answered = false;
    /** Answers the click, which Discord takes once. False when it was answered before or this failed. */
    const answer = async (body: Fields): Promise<boolean> => {
      if (answered) return false;
      answered = true;
      clearTimeout(late);
      try {
        await call("answer a click", "POST", `/interactions/${id}/${secret}/callback`, body);
        return true;
      } catch (cause) {
        log(reasonOf(cause));
        return false;
      }
    };
    const late: Timer = setTimeout(() => void answer({ type: ANSWER_SEEN }), clickMs);

    return async () => {
      const conversation = asText(field(interaction, "channel_id"));
      const platformId = asText(field(field(interaction, "message"), "id"));
      // In a direct message the one who clicked is in `user`. In a server it is in `member`.
      const sender = asText(field(field(interaction, "user"), "id"));
      const token = asText(field(field(interaction, "data"), "custom_id"));
      if (
        conversation === undefined ||
        platformId === undefined ||
        sender === undefined ||
        token === undefined ||
        asText(field(interaction, "guild_id")) !== undefined
      ) {
        await answer({ type: ANSWER_SEEN });
        return;
      }
      const click: NonNullable<typeof clicking> = { platformId };
      clicking = click;
      let line: string;
      try {
        line = await handlers.click({ sender, token, conversation, platformId });
      } finally {
        clicking = undefined;
      }
      if (click.note === undefined) {
        // Nothing was decided, so the buttons stay and the line says why.
        await answer({ type: ANSWER_SEEN });
        await post(conversation, line);
        return;
      }
      // The kit took the buttons away. The answer to the click does that in one step when it is
      // still in time, and else the message is changed afterwards.
      if (!(await answer({ type: ANSWER_UPDATE, data: withoutButtons(platformId, click.note) })))
        // The kit has let go of these buttons, so nothing else tries again when Discord is busy.
        for (let tries = 1; ; tries += 1)
          try {
            await clearButtons(conversation, platformId, click.note);
            break;
          } catch (cause) {
            if (tries === 3 || !hasFailure(cause, "temporary")) throw cause;
            await delay(retryAfterOf(cause) ?? 1_000);
          }
      asked.delete(platformId);
    };
  };

  const receive = async (handlers: PlatformHandlers, signal: AbortSignal): Promise<void> => {
    const ending = AbortSignal.any([signal, givingUp.signal]);
    /** What Discord gave at Ready. With it the next connection resumes and gets what it missed. */
    let session: { readonly id: string; readonly url: string } | undefined;
    /** The number of the last dispatch. A heartbeat and a resume say it back. */
    let sequence: number | null = null;
    let pause = reconnectMs;
    /** Messages and clicks are handled one after the other, in the order they came. */
    let handling: Promise<void> = Promise.resolve();

    const startAnew = (): void => {
      session = undefined;
      sequence = null;
    };

    const handle = (run: () => Promise<void>): void => {
      handling = handling.then(run).catch((cause: unknown) => {
        log(`An event was not handled: ${reasonOf(cause)}`);
      });
    };

    const onDispatch = (type: Json | undefined, data: Json | undefined): void => {
      if (type === "READY") {
        const id = asText(field(data, "session_id"));
        const url = asText(field(data, "resume_gateway_url"));
        session = id === undefined || url === undefined ? undefined : { id, url };
        pause = reconnectMs;
      } else if (type === "RESUMED") pause = reconnectMs;
      else if (type === "MESSAGE_CREATE") handle(async () => await onMessage(data, handlers));
      else if (type === "INTERACTION_CREATE") handle(onClick(data, handlers));
    };

    /** One connection, from opening the socket until it is closed by either side. */
    const connection = async (url: string): Promise<void> =>
      await new Promise<void>((resolve) => {
        // The stop may have come while the address was asked for. Then no socket is opened.
        if (ending.aborted) {
          resolve();
          return;
        }
        let over = false;
        let interval = DEFAULT_HEARTBEAT_MS;
        let beat: Timer | undefined;
        /** Whether Discord answered the last heartbeat. */
        let acknowledged = true;

        /** Ends the connection once. With a code it closes the socket, without one Discord did. */
        const end = (code?: number): void => {
          if (over) return;
          over = true;
          clearTimeout(beat);
          ending.removeEventListener("abort", stop);
          if (code !== undefined) socket.close(code);
          resolve();
        };
        const stop = (): void => end(CLOSE_DONE);
        const send = (payload: Fields): void => socket.send(JSON.stringify(payload));

        const heartbeat = (): void => {
          // No answer to the last heartbeat means the connection is dead though the socket is
          // open. It is closed so that the session stays, and the next connection resumes.
          if (!acknowledged) {
            end(CLOSE_TO_RESUME);
            return;
          }
          acknowledged = false;
          send({ op: OP.heartbeat, d: sequence });
          beat = setTimeout(heartbeat, interval);
        };

        const onPayload = (text: string): void => {
          if (over) return;
          const payload = readJson(text);
          const data = field(payload, "d");
          const number = asNumber(field(payload, "s"));
          if (number !== undefined) sequence = number;
          switch (field(payload, "op")) {
            case OP.hello:
              // The first heartbeat comes after a random part of the interval, so that many
              // clients that connect at once do not all beat at once. Then one every interval.
              interval = asNumber(field(data, "heartbeat_interval")) ?? DEFAULT_HEARTBEAT_MS;
              clearTimeout(beat);
              beat = setTimeout(heartbeat, interval * random());
              // Resume when there is a session, so that what was missed comes again. Else identify.
              if (session) send({ op: OP.resume, d: { token, session_id: session.id, seq: sequence } });
              else
                send({
                  op: OP.identify,
                  d: {
                    token,
                    intents: DIRECT_MESSAGES,
                    properties: { os: process.platform, browser: "noesis", device: "noesis" },
                  },
                });
              break;
            case OP.heartbeatAck:
              acknowledged = true;
              break;
            case OP.heartbeat:
              // Discord asks for a heartbeat now, apart from the timed ones.
              send({ op: OP.heartbeat, d: sequence });
              break;
            case OP.reconnect:
              // Discord asks to connect again and resume.
              end(CLOSE_TO_RESUME);
              break;
            case OP.invalidSession:
              // `true` says the session can be resumed. Anything else says it is gone.
              if (data !== true) startAnew();
              end(CLOSE_TO_RESUME);
              break;
            case OP.dispatch:
              onDispatch(field(payload, "t"), data);
              break;
            default:
          }
        };

        const onClose = (code: number): void => {
          if (over) return;
          if (CLOSES_FOR_GOOD.includes(code))
            giveUp(
              surfaceError(
                code === 4_004
                  ? TOKEN_REFUSED
                  : `Discord closed the connection with the code ${String(code)} and says not to connect again.`,
                "unusable",
              ),
            );
          else if (CLOSES_OF_THE_SESSION.includes(code)) startAnew();
          // After any other close the session is resumed.
          end();
        };

        const socket = openGateway(`${url}?v=10&encoding=json`, { message: onPayload, close: onClose });
        // Discord says Hello at once. A socket that stays silent is given up like a dead one.
        beat = setTimeout(() => end(CLOSE_TO_RESUME), DEFAULT_HEARTBEAT_MS);
        ending.addEventListener("abort", stop, { once: true });
        // A signal that is already aborted never calls a new listener.
        if (ending.aborted) stop();
      });

    /** Where to connect for a new session. Discord says how many new sessions are left for today. */
    const gatewayUrl = async (): Promise<string> => {
      const gateway = await call("say where its gateway is", "GET", "/gateway/bot", undefined, ending);
      const url = asText(field(gateway, "url"));
      if (url === undefined) throw surfaceError("Discord did not say where its gateway is.", "temporary");
      const limit = field(gateway, "session_start_limit");
      if (asNumber(field(limit, "remaining")) === 0)
        throw surfaceError(
          "Discord allows no new session for now.",
          "temporary",
          asNumber(field(limit, "reset_after")),
        );
      return url;
    };

    while (!ending.aborted) {
      let atLeast = 0;
      try {
        await connection(session?.url ?? (await gatewayUrl()));
      } catch (cause) {
        if (ending.aborted) break;
        log(reasonOf(cause));
        atLeast = retryAfterOf(cause) ?? 0;
      }
      if (ending.aborted) break;
      // The pause grows with each connection. Ready or Resumed on one sets it back.
      const wait = Math.max(pause, atLeast);
      pause = Math.min(pause * 2, RECONNECT_MAX_MS);
      await delay(wait, undefined, { signal: ending }).catch(() => undefined);
    }
    await handling;
    if (unusable && !signal.aborted) throw unusable;
  };

  return {
    maxLength: MAX_TEXT,
    maxLiteralLength: MAX_LITERAL_TEXT,
    receive,
    post,
    // Discord has no threads in a direct message, so every session writes into the one chat.
    open: async (owner) => {
      const channel = await call("open the direct message", "POST", "/users/@me/channels", {
        recipient_id: owner,
      });
      const conversation = asText(field(channel, "id"));
      if (conversation === undefined)
        throw surfaceError("Discord did not say which direct message it opened.", "permanent");
      return conversation;
    },
    clearButtons,
    showWorking: async (conversation) => {
      await call("show typing", "POST", `/channels/${encodeURIComponent(conversation)}/typing`);
    },
  };
}
