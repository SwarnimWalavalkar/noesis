import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentUsage } from "@noesis/agent-types";

/** What one model call used, with its cost as far as the model's price is known. */
export function usageOf(message: AssistantMessage): AgentUsage {
  const totalTokens =
    message.usage.totalTokens ||
    message.usage.input + message.usage.output + message.usage.cacheRead + message.usage.cacheWrite;
  return Object.freeze({
    inputTokens: message.usage.input + message.usage.cacheRead + message.usage.cacheWrite,
    outputTokens: message.usage.output,
    totalTokens,
    estimatedCost: message.usage.cost.total,
  });
}
