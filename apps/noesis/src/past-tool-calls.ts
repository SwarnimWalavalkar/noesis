import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { estimateInputTokens, pastToolCallDigest } from "@noesis/agent-types";
import type { FrozenPastToolCall, PastToolCall } from "@noesis/agent-types";
import { isJsonObject, type JsonValue, JsonValueSchema, sha256 } from "@noesis/domain";
import type { SessionToolCall } from "@noesis/runtime";
import { FOREGROUND_DIRECT_TOOL_NAMES, presentModelOutput } from "@noesis/runtime-pi";
import type { ToolCallRecord } from "@noesis/workspace";

const MODEL_TOOL_NAMES: ReadonlySet<string> = new Set(["execute", ...FOREGROUND_DIRECT_TOOL_NAMES]);
/** What the check before a model request adds for a call and its result, as two messages. */
const CALL_FRAMING_TOKENS = 16;
const MAX_FAILURE_CHARACTERS = 200;

/** The arguments of a recorded call. The Broker stores them beside facts of its own. */
export function callInput(request: ToolCallRecord["request"]): JsonValue {
  const recorded = JsonValueSchema.safeParse(request);
  if (!recorded.success) return null;
  const { data } = recorded;
  return isJsonObject(data) && data["catalogId"] !== undefined ? (data["input"] ?? null) : data;
}

/** Where the full text of a result is kept when the model got a preview of it. */
export const modelOutputPath = (sessionId: string, turnId: string, text: string): string =>
  `model-output/${sessionId}/${turnId}/${sha256(text)}.json`;

/** The text that the model read as the result, made again from the record. */
async function resultText(record: ToolCallRecord, artifactsRoot: string): Promise<string> {
  const response = JsonValueSchema.safeParse(record.response);
  if (response.success && isJsonObject(response.data)) {
    const { content, error, output, reason } = response.data;
    if (Array.isArray(content))
      return content
        .flatMap((part) => (isJsonObject(part) && typeof part["text"] === "string" ? [part["text"]] : []))
        .join("\n");
    if (output !== undefined)
      return await presentModelOutput(JSON.stringify(output), async (text) => {
        const path = resolve(artifactsRoot, modelOutputPath(record.sessionId, record.turnId ?? "", text));
        // When it could not be saved, this throws, and the text says so as it did then.
        await access(path);
        return path;
      });
    if (typeof error === "string" && reason !== "interrupted") return error;
  }
  return "The call was cut off before it gave a result. It may have taken effect.";
}

function statusLine(result: string, isError: boolean): string {
  if (isError) {
    const [reason = ""] = result.split("\n", 1);
    return `failed: ${reason.slice(0, MAX_FAILURE_CHARACTERS)}`;
  }
  const bytes = Buffer.byteLength(result, "utf8");
  const size = bytes < 1024 ? `${String(bytes)} bytes` : `${String(Math.round(bytes / 1024))} KB`;
  return `completed, ${size}. The result is no longer in context.`;
}

/** A recorded call as a later turn gets it, or nothing when the model itself did not make it. */
export async function pastToolCall(
  record: ToolCallRecord,
  form: FrozenPastToolCall["result"],
  artifactsRoot: string,
): Promise<PastToolCall | undefined> {
  const input = callInput(record.request);
  if (!MODEL_TOOL_NAMES.has(record.toolName) || !isJsonObject(input) || record.sensitivity !== "normal")
    return undefined;
  const isError = record.status !== "completed";
  const full = await resultText(record, artifactsRoot);
  const status = statusLine(full, isError);
  return Object.freeze({
    toolCallId: record.toolCallId,
    name: record.toolName,
    input,
    result: form === "full" || full.length <= status.length ? full : status,
    isError,
  });
}

/** Both forms of a call, by reference, for deciding which one fits. */
export async function sessionToolCall(
  record: ToolCallRecord,
  artifactsRoot: string,
): Promise<SessionToolCall | undefined> {
  const reference = async (form: FrozenPastToolCall["result"]): Promise<FrozenPastToolCall | undefined> => {
    const call = await pastToolCall(record, form, artifactsRoot);
    return (
      call &&
      Object.freeze({
        toolCallId: call.toolCallId,
        result: form,
        contentDigest: pastToolCallDigest(call),
        // Escaped as in the request, which is how the check before a model request counts them too.
        estimatedTokens: CALL_FRAMING_TOKENS + estimateInputTokens(JSON.stringify(call)),
      })
    );
  };
  const full = await reference("full");
  const status = await reference("status");
  return full && status && Object.freeze({ full, status });
}
