function messageText(message) {
  if (!message || typeof message !== "object") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .flatMap((part) =>
      part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("");
}

const toolResults = ({ content }) =>
  Array.isArray(content) ? content.filter(({ type }) => type === "tool_result") : [];

const isAnswer = ({ role, content }) =>
  role === "assistant" && !(Array.isArray(content) && content.some(({ type }) => type === "tool_use"));

/**
 * What the model is asked since its last answer. What Noesis itself tells it, such as the result of an
 * agent, only counts when nothing else does.
 */
const lastUserMessage = (messages) => {
  const asking = messages
    .slice(messages.findLastIndex(isAnswer) + 1)
    .filter(
      (message) =>
        message?.role === "user" &&
        toolResults(message).length === 0 &&
        !messageText(message).startsWith("[Message from Noesis"),
    );
  return asking.findLast((message) => !messageText(message).startsWith("<system-reminder>")) ?? asking.at(-1);
};

/** What a message asks, without the line that tells an agent who sent it. */
const asked = (message) => messageText(message).replace(/^\[(?:foreground|subagent):[^\]]+\]\n/u, "");

/** A prompt that starts with "Call " names tool calls as JSON, which the model makes one after another. */
function nextToolCall(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const prompt = lastUserMessage(messages);
  const text = asked(prompt);
  if (!text.startsWith("Call ")) return undefined;
  const made = messages.slice(messages.indexOf(prompt)).flatMap(toolResults).length;
  const call = JSON.parse(text.slice("Call ".length))[made];
  return call && { id: `call_${String(made)}`, name: call[0], input: call[1] };
}

function completionText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = [
    ...messages.filter((message) => message?.role === "system").map(messageText),
    messageText({ content: body?.system }),
  ].join("\n");
  if (system.includes("role: action_reviewer"))
    return JSON.stringify({ verdict: "allow", reason: "Ordinary work." });
  if (system.includes("role: reflector"))
    return JSON.stringify({
      observation: {
        kind: "other",
        reason: "The controlled provider found no correction or reusable preference.",
      },
      decision: "no_change",
      reason: "The controlled Pi provider found no durable change.",
    });
  const lastUser = lastUserMessage(messages);
  return `Controlled Pi completion for: ${asked(lastUser)}`;
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  // A server may ask its own listener.
  if (new URL(url).hostname === "127.0.0.1") return await realFetch(input, init);
  const openAiCompletions = url.startsWith("https://openrouter.ai/api/v1/chat/completions");
  const anthropicMessages = url.startsWith("https://openrouter.ai/api/v1/messages");
  if (!openAiCompletions && !anthropicMessages)
    throw new Error(`Unexpected network request in controlled OpenRouter fixture: ${url}`);
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  const text = completionText(body);
  // A turn that never ends by itself.
  if (text.startsWith("Controlled Pi completion for: Hold"))
    await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  const id = `controlled-${Date.now()}`;
  const model = typeof body.model === "string" ? body.model : "anthropic/claude-sonnet-4.5";
  const toolCall = anthropicMessages ? nextToolCall(body) : undefined;
  const textChunks = toolCall ? [] : (text.match(/[\s\S]{1,120}/gu) ?? [text]);
  const payloads = anthropicMessages
    ? [
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 32, output_tokens: 0 },
          },
        })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: toolCall
            ? { type: "tool_use", id: toolCall.id, name: toolCall.name, input: {} }
            : { type: "text", text: "" },
        })}\n\n`,
        ...textChunks.map(
          (content) =>
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: content },
            })}\n\n`,
        ),
        ...(toolCall
          ? [
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: JSON.stringify(toolCall.input) },
              })}\n\n`,
            ]
          : []),
        `event: content_block_stop\ndata: ${JSON.stringify({
          type: "content_block_stop",
          index: 0,
        })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: toolCall ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: 16 },
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]
    : [
        ...textChunks.map(
          (content) =>
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
            })}\n\n`,
        ),
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 },
        })}\n\n`,
        "data: [DONE]\n\n",
      ];
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 8));
      const payload = payloads[index];
      if (payload === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(payload));
      index += 1;
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};
