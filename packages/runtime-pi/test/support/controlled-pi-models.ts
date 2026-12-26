import { createConditionalObject, type JsonObject } from "@noesis/domain";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Context,
} from "@earendil-works/pi-ai";
export const CONTROLLED_PI_PROVIDER = "controlled-pi";
export const CONTROLLED_PI_MODEL = "controlled-model";
export interface ControlledPiPrompt {
  readonly systemPrompt: string;
  readonly lastUserText: string;
  readonly context: Context;
}
export interface CreateControlledPiModelsOptions {
  /** Answers as this provider and model, for code that accepts only routes in the real catalog. */
  readonly route?: { readonly provider: string; readonly model: string };
  readonly imageInput?: boolean;
  readonly respond?: (
    prompt: ControlledPiPrompt,
  ) => string | AssistantMessage | Promise<string | AssistantMessage>;
  /** Answers the action reviewer, which lets every action through by default. */
  readonly review?: (prompt: ControlledPiPrompt) => string | Promise<string>;
  readonly responseBudget?: number;
  readonly tokensPerSecond?: number;
}
export function controlledToolCallResponse(name: string, input: JsonObject, id: string): AssistantMessage {
  return fauxAssistantMessage(fauxToolCall(name, input, { id }), { stopReason: "toolUse" });
}
/** One assistant response that proposes several tool calls, executed in order. */
export function controlledToolCallsResponse(
  calls: readonly { readonly name: string; readonly input: JsonObject; readonly id: string }[],
): AssistantMessage {
  return fauxAssistantMessage(
    calls.map((call) => fauxToolCall(call.name, call.input, { id: call.id })),
    { stopReason: "toolUse" },
  );
}
function contentText(content: Context["messages"][number]["content"]): string {
  if (typeof content === "string") return content;
  return content
    .flatMap((part) => {
      if (part.type === "text") return [part.text];
      if (part.type === "thinking") return [part.thinking];
      return [];
    })
    .join("");
}
export function createControlledPiModels(options: CreateControlledPiModelsOptions = {}) {
  const models = createModels();
  const provider = fauxProvider(
    createConditionalObject({
      provider: options.route?.provider ?? CONTROLLED_PI_PROVIDER,
      models: [
        {
          id: options.route?.model ?? CONTROLLED_PI_MODEL,
          contextWindow: 200_000,
          maxTokens: 1_000,
          input: options.imageInput
            ? (["text", "image"] satisfies ("text" | "image")[])
            : (["text"] satisfies ("text" | "image")[]),
        },
      ],
    })
      .addOptional(
        !(options.tokensPerSecond === undefined) ? { tokensPerSecond: options.tokensPerSecond } : undefined,
      )
      .finish(),
  );
  const respond =
    options.respond ?? ((prompt: ControlledPiPrompt) => `Controlled completion for: ${prompt.lastUserText}`);
  const review = options.review ?? (() => JSON.stringify({ verdict: "allow", reason: "Ordinary work." }));
  const responseFactory = async (context: Context) => {
    const lastUser = [...context.messages].reverse().find((message) => message.role === "user");
    const prompt = {
      systemPrompt: context.systemPrompt ?? "",
      lastUserText: lastUser ? contentText(lastUser.content) : "",
      context,
    };
    const answer = prompt.systemPrompt.includes("role: action_reviewer") ? review : respond;
    const response = await answer(prompt);
    return typeof response === "string" ? fauxAssistantMessage(response) : response;
  };
  provider.setResponses(Array.from({ length: options.responseBudget ?? 100 }, () => responseFactory));
  models.setProvider(provider.provider);
  return Object.freeze({ models, provider });
}
