import { setTimeout as delay } from "node:timers/promises";
import {
  asList,
  asNumber,
  asText,
  field,
  isNumber,
  readJson,
  retryAfterOf,
  surfaceError,
  type Json,
  type PlatformHandlers,
  type PostOptions,
  type SurfacePlatform,
} from "@noesis/surface-kit";

export const DEFAULT_API_BASE = "https://api.telegram.org";

export interface TelegramOptions {
  /** The bot's token. It is part of every address that is called, so no address is ever logged. */
  readonly token: string;
  /** Where the Bot API is, without a slash at the end. */
  readonly apiBase: string;
  /** How long Telegram holds one request for updates open. */
  readonly pollSeconds?: number;
  /** The pause after a request for updates that failed. */
  readonly retryMs?: number;
  /** Takes one line about something that went wrong. By default it goes to standard error. */
  readonly log?: (line: string) => void;
}

/** The longest plain message. A rich message may be longer, but it can fall back to a plain one. */
const MAX_TEXT = 4_096;
const MAX_TOPIC_NAME = 64;
const MAX_CLICK_NOTE = 200;
const CALL_TIMEOUT_MS = 30_000;
/** The fields of a message that hold something other than text. */
const ATTACHMENTS = ["photo", "document", "voice", "video", "audio", "animation", "sticker", "video_note"];
const TOKEN_REFUSED =
  "Telegram does not accept the token in TELEGRAM_BOT_TOKEN. Get the token from @BotFather and set it with `noesis secrets set telegram-bot-token`.";

/** Telegram answered and said no. The error says with which code. */
const refusal = (code: number, message: string): Error =>
  Object.assign(surfaceError(message, "permanent"), { telegramCode: code });

const refusalCode = (cause: unknown): number | undefined =>
  cause instanceof Error && "telegramCode" in cause && isNumber(cause.telegramCode)
    ? cause.telegramCode
    : undefined;

type Fields = { readonly [key: string]: Json | undefined };

const isBadToken = (cause: unknown): boolean => refusalCode(cause) === 401 || refusalCode(cause) === 404;

/** The chat, and the topic in it when the message is in one. */
function conversationOf(message: Json | undefined): string | undefined {
  const chat = asNumber(field(field(message, "chat"), "id"));
  if (chat === undefined) return undefined;
  const topic =
    field(message, "is_topic_message") === true ? asNumber(field(message, "message_thread_id")) : undefined;
  return topic === undefined ? String(chat) : `${String(chat)}:${String(topic)}`;
}

/** Where a call goes: the chat, and the topic in it when the conversation is one. */
interface TelegramPlace {
  readonly chat_id: number;
  readonly message_thread_id?: number;
}

function placeOf(conversation: string): TelegramPlace {
  const [chat, topic, ...more] = conversation.split(":").map(Number);
  const whole = (value: number | undefined): value is number => Number.isSafeInteger(value);
  if (!whole(chat) || more.length > 0 || (topic !== undefined && !whole(topic)))
    throw surfaceError(`"${conversation}" is not a Telegram chat.`, "permanent");
  return topic === undefined ? { chat_id: chat } : { chat_id: chat, message_thread_id: topic };
}

/**
 * The plain text of Telegram's rich text: a string, a list of rich texts, or an object that holds
 * its text in `text`. A custom emoji and a formula hold theirs in a field of their own.
 */
function plainText(rich: Json | undefined): string {
  if (Array.isArray(rich)) return rich.map(plainText).join("");
  return (
    asText(rich) ??
    asText(field(rich, "alternative_text")) ??
    asText(field(rich, "expression")) ??
    (field(rich, "text") === undefined ? "" : plainText(field(rich, "text")))
  );
}

/** The passage that a message quotes. A quote from a rich message has it in `rich_texts` and leaves `text` empty. */
function quoted(quote: Json | undefined): string | undefined {
  const text = asText(field(quote, "text")) ?? "";
  if (text !== "") return text;
  const parts = asList(field(quote, "rich_texts")).map(plainText);
  return parts.length === 0 ? undefined : parts.join("\n");
}

/** A name for a new topic: the first line of the message without Markdown marks around it. */
function topicName(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim() !== "") ?? "";
  const bare = line.replace(/^[\s#>*_`-]+|[\s*_`]+$/gu, "");
  return bare === "" ? "Noesis" : bare.slice(0, MAX_TOPIC_NAME);
}

/**
 * Telegram as a place to reach the user: direct chats with the bot, read by long polling. It checks
 * the token first and throws an `unusable` `surfaceError` when Telegram does not accept it.
 */
export async function createTelegram(options: TelegramOptions): Promise<SurfacePlatform> {
  const { token, apiBase } = options;
  const pollSeconds = options.pollSeconds ?? 50;
  const retryMs = options.retryMs ?? 3_000;
  const log = options.log ?? ((line: string) => console.error(line));

  const call = async (method: string, body: Fields, signal?: AbortSignal): Promise<Json> => {
    const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS + pollSeconds * 1_000);
    let status: number;
    let reply: Json | undefined;
    try {
      const response = await fetch(`${apiBase}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = response.status;
      reply = readJson(await response.text());
    } catch {
      // The cause is left out on purpose, because its text may hold the address with the token.
      throw surfaceError(`Telegram did not answer ${method}.`, "temporary");
    }
    if (field(reply, "ok") === true) return field(reply, "result") ?? null;
    const code = asNumber(field(reply, "error_code")) ?? status;
    const description = (asText(field(reply, "description")) ?? `HTTP ${String(status)}`).replaceAll(
      token,
      "…",
    );
    const message = `Telegram refused ${method}: ${description}`;
    const retryAfter = asNumber(field(field(reply, "parameters"), "retry_after"));
    if (code === 429) throw surfaceError(message, "temporary", (retryAfter ?? 1) * 1_000);
    if (code >= 500 || reply === undefined) throw surfaceError(message, "temporary");
    throw refusal(code, message);
  };

  const me = await call("getMe", {}).catch((cause: unknown) => {
    throw isBadToken(cause) ? surfaceError(TOKEN_REFUSED, "unusable") : cause;
  });
  let hasTopics = field(me, "has_topics_enabled") === true;

  const onMessage = async (message: Json, handlers: PlatformHandlers): Promise<void> => {
    const conversation = conversationOf(message);
    const sender = asNumber(field(field(message, "from"), "id"));
    const messageId = asNumber(field(message, "message_id"));
    if (conversation === undefined || sender === undefined || messageId === undefined) return;
    if (
      field(field(message, "chat"), "type") !== "private" ||
      field(field(message, "from"), "is_bot") === true
    )
      return;
    const text = asText(field(message, "text"));
    const attached = ATTACHMENTS.some((name) => field(message, name) !== undefined);
    // What is neither is a note of Telegram itself, such as that a topic was made.
    if (text === undefined && !attached) return;
    const words = text ?? asText(field(message, "caption")) ?? "";
    const forwarded = field(message, "forward_origin") !== undefined;
    const replyTo = asNumber(field(field(message, "reply_to_message"), "message_id"));
    await handlers.message({
      conversation,
      messageId: String(messageId),
      sender: String(sender),
      text: forwarded ? "" : words,
      others: forwarded ? words : quoted(field(message, "quote")),
      replyTo: replyTo === undefined ? undefined : String(replyTo),
      leftOut: !attached
        ? undefined
        : words === ""
          ? "Only text is taken for now."
          : "The attachment was left out. Only text is taken for now.",
    });
  };

  const onClick = async (query: Json, handlers: PlatformHandlers): Promise<void> => {
    const queryId = asText(field(query, "id"));
    if (queryId === undefined) return;
    const message = field(query, "message");
    const conversation = conversationOf(message);
    const platformId = asNumber(field(message, "message_id"));
    const sender = asNumber(field(field(query, "from"), "id"));
    const token = asText(field(query, "data"));
    const direct = field(field(message, "chat"), "type") === "private";
    let note = "This button does not work here.";
    try {
      if (direct && conversation !== undefined && platformId !== undefined && sender !== undefined && token)
        note = await handlers.click({
          sender: String(sender),
          token,
          conversation,
          platformId: String(platformId),
        });
    } finally {
      // Without this answer the button shows progress until Telegram gives up.
      await call("answerCallbackQuery", {
        callback_query_id: queryId,
        text: note.slice(0, MAX_CLICK_NOTE),
      }).catch((cause: unknown) => log(cause instanceof Error ? cause.message : "A click was not answered."));
    }
  };

  const receive = async (handlers: PlatformHandlers, signal: AbortSignal): Promise<void> => {
    let offset: number | undefined;
    while (!signal.aborted) {
      let updates: Json;
      try {
        updates = await call(
          "getUpdates",
          { offset, timeout: pollSeconds, limit: 100, allowed_updates: ["message", "callback_query"] },
          signal,
        );
      } catch (cause) {
        if (signal.aborted) return;
        if (isBadToken(cause)) throw surfaceError(TOKEN_REFUSED, "unusable");
        log(cause instanceof Error ? cause.message : "Telegram sent no updates.");
        await delay(retryAfterOf(cause) ?? retryMs, undefined, { signal }).catch(() => undefined);
        continue;
      }
      for (const update of asList(updates)) {
        const updateId = asNumber(field(update, "update_id"));
        if (updateId !== undefined) offset = updateId + 1;
        const message = field(update, "message");
        const query = field(update, "callback_query");
        try {
          if (message !== undefined) await onMessage(message, handlers);
          else if (query !== undefined) await onClick(query, handlers);
        } catch (cause) {
          log(`An update was not handled: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
    }
  };

  const post = async (conversation: string, text: string, options: PostOptions = {}): Promise<string> => {
    const place = placeOf(conversation);
    const keyboard = options.buttons && {
      inline_keyboard: [
        options.buttons.map((button) => ({
          text: button.label,
          callback_data: button.token,
          style: button.kind === "approve" ? "success" : "danger",
        })),
      ],
    };
    // Without a parse mode Telegram shows every character as it is.
    const plain = async (): Promise<Json> =>
      await call("sendMessage", { ...place, text, reply_markup: keyboard });
    // Rich Markdown takes HTML too, so text of a model can draw a button. Such a button carries no
    // token that the kit made, and a click on it does nothing.
    const sent = options.literal
      ? await plain()
      : await call("sendRichMessage", {
          ...place,
          rich_message: { markdown: text },
          reply_markup: keyboard,
        }).catch(async (cause: unknown) => {
          if (refusalCode(cause) !== 400) throw cause;
          // Telegram does not say why it refused, so the same text goes once more as plain text.
          return await plain();
        });
    const platformId = asNumber(field(sent, "message_id"));
    if (platformId === undefined)
      throw surfaceError("Telegram did not say which message it posted.", "permanent");
    return String(platformId);
  };

  const open = async (owner: string, text: string): Promise<string> => {
    // A person's id is also the id of their direct chat with the bot.
    const place = placeOf(owner);
    if (place.message_thread_id !== undefined)
      throw surfaceError(`"${owner}" is not a Telegram account.`, "permanent");
    // The owner may have turned topics on since the last look, so a "no" is asked again each time.
    if (!hasTopics)
      hasTopics = field(await call("getMe", {}).catch(() => undefined), "has_topics_enabled") === true;
    if (!hasTopics) return owner;
    try {
      const topic = await call("createForumTopic", { ...place, name: topicName(text) });
      const topicId = asNumber(field(topic, "message_thread_id"));
      return topicId === undefined ? owner : `${owner}:${String(topicId)}`;
    } catch (cause) {
      // The owner may have turned topics off since the start. The chat itself always works.
      if (refusalCode(cause) !== undefined) return owner;
      throw cause;
    }
  };

  return {
    maxLength: MAX_TEXT,
    receive,
    post,
    open,
    // One button that does nothing stands in for the two, and says what became of the request.
    clearButtons: async (conversation, platformId, note) => {
      await call("editMessageReplyMarkup", {
        chat_id: placeOf(conversation).chat_id,
        message_id: Number(platformId),
        reply_markup: { inline_keyboard: [[{ text: note, callback_data: "decided" }]] },
      });
    },
    showWorking: async (conversation) => {
      await call("sendChatAction", { ...placeOf(conversation), action: "typing" });
    },
  };
}
