import { type ChildProcess, fork } from "node:child_process";
import {
  createConditionalObject,
  createId,
  type JsonValue,
  JsonValueSchema,
  schemaSignature,
  sha256,
  toJsonValue,
} from "@noesis/domain";
import {
  childEnvironment,
  type ToolBroker,
  type ToolInvocationResult,
  unknownToolMessage,
} from "@noesis/tools";
import { z } from "zod";
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_PROGRESS_BYTES = 256 * 1024;
const DEFAULT_MAX_PROGRESS_VALUE_BYTES = 64 * 1024;
const DEFAULT_MAX_SDK_REQUEST_BYTES = 256 * 1024;
const DEFAULT_MAX_CHILD_FRAME_BYTES = 1024 * 1024;
const DEFAULT_MAX_STORE_BYTES = 256 * 1024;
const DEFAULT_MAX_STORE_ENTRIES = 256;
const DEFAULT_MAX_FAILURE_MESSAGE_BYTES = 32 * 1024;
const DEFAULT_MAX_FAILURE_STACK_BYTES = 96 * 1024;
const DEFAULT_MAX_TOOL_ERROR_DETAILS_BYTES = 64 * 1024;
const DEFAULT_MAX_TOOL_ERROR_DETAIL_CHARACTERS = 10 * 1024;
const DEFAULT_MAX_TOOL_ERROR_DETAIL_DEPTH = 6;
const DEFAULT_MAX_TOOL_ERROR_DETAIL_ITEMS = 50;
const DEFAULT_MAX_TOOL_ERROR_DETAIL_NODES = 200;
const PENDING_SDK_ABORT_GRACE_MS = 500;
const childMessageSchema = z.union([
  z.strictObject({ type: z.literal("ready") }),
  z.strictObject({
    type: z.literal("sdk-call"),
    requestId: z.string().min(1),
    kind: z.literal("search"),
    causallyPriorCallIds: z.array(z.string().min(1)).optional(),
    query: z.string(),
    limit: z.number().int().optional(),
  }),
  z.strictObject({
    type: z.literal("sdk-call"),
    requestId: z.string().min(1),
    kind: z.literal("describe"),
    causallyPriorCallIds: z.array(z.string().min(1)).optional(),
    name: z.string(),
  }),
  z.strictObject({
    type: z.literal("sdk-call"),
    requestId: z.string().min(1),
    kind: z.literal("invoke"),
    causallyPriorCallIds: z.array(z.string().min(1)).optional(),
    name: z.string(),
    input: JsonValueSchema,
  }),
  z.strictObject({
    type: z.literal("progress"),
    value: JsonValueSchema,
  }),
  z.strictObject({
    type: z.literal("result"),
    value: JsonValueSchema,
    logsTruncated: z.boolean(),
    storeMutations: z.array(z.tuple([z.string(), JsonValueSchema])),
    wait: z
      .strictObject({
        until: z.iso.datetime().optional(),
        signal: z.string().optional(),
        again: z.boolean(),
      })
      .optional(),
  }),
  z.strictObject({
    type: z.literal("failure"),
    error: z.string(),
    stack: z.string().optional(),
  }),
]);
type ChildMessage = z.infer<typeof childMessageSchema>;
type ParentMessage =
  | {
      readonly type: "run";
      readonly source: string;
      readonly toolNames: readonly string[];
      readonly completionMode?: CodeExecutionCompletionMode;
      readonly storeEntries: readonly (readonly [string, JsonValue])[];
      readonly input?: JsonValue;
      readonly contextDocument?: CodeExecutionContextDocument;
      readonly agentContext?: CodeExecutionAgentContext;
      readonly run?: CodeExecutionRun;
    }
  | {
      readonly type: "sdk-result";
      readonly requestId: string;
      readonly ok: true;
      readonly value: JsonValue;
      readonly callId: string;
    }
  | {
      readonly type: "sdk-result";
      readonly requestId: string;
      readonly ok: false;
      readonly error: string;
    };
export type CodeExecutionEvent =
  | {
      readonly type: "started";
      readonly executionId: string;
    }
  | {
      readonly type: "stdout";
      readonly executionId: string;
      readonly text: string;
    }
  | {
      readonly type: "stderr";
      readonly executionId: string;
      readonly text: string;
    }
  | {
      readonly type: "progress";
      readonly executionId: string;
      readonly value: JsonValue;
      readonly callId?: string;
      readonly name?: string;
      readonly callIndex?: number;
    }
  | {
      readonly type: "tool-start";
      readonly executionId: string;
      readonly callId: string;
      readonly name: string;
      readonly callIndex: number;
      readonly input: JsonValue;
    }
  | {
      readonly type: "tool-end";
      readonly executionId: string;
      readonly callId: string;
      readonly name: string;
      readonly callIndex: number;
      readonly ok: boolean;
      readonly result?: JsonValue;
      readonly error?: string;
    }
  | {
      readonly type: "completed";
      readonly executionId: string;
      readonly calls: number;
      readonly durationMs: number;
    }
  | {
      readonly type: "failed" | "cancelled";
      readonly executionId: string;
      readonly error: string;
    };
export interface CodeExecutionRequest {
  readonly executionId?: string;
  readonly logicalExecutionId?: string;
  readonly source: string;
  readonly completionMode?: CodeExecutionCompletionMode;
  readonly input?: JsonValue;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly contextDocument?: CodeExecutionContextDocument;
  readonly agentContext?: CodeExecutionAgentContext;
  /** The workflow run whose phase this is. Only a phase may end with `noesis.wait`. */
  readonly run?: CodeExecutionRun;
}
/** What a workflow phase reads as `run`. `wake` says what ended the wait before it. */
export interface CodeExecutionRun {
  readonly id: string;
  readonly wake?: JsonValue;
}
/** What a phase that ended with `noesis.wait` waits for. */
export interface CodeExecutionWait {
  readonly until?: string | undefined;
  readonly signal?: string | undefined;
  readonly again: boolean;
}
export type CodeExecutionCompletionMode = "explicit" | "last-expression";
export interface CodeExecutionAgentContext {
  readonly self: { readonly kind: "foreground" | "subagent"; readonly id: string };
  readonly parent?: { readonly kind: "foreground" | "subagent"; readonly id: string };
}
export interface CodeExecutionContextDocument {
  readonly documentId: string;
  readonly path: string;
  readonly characterLength: number;
  readonly byteLength: number;
  readonly contentDigest: string;
}
export interface CodeExecutionResult {
  readonly executionId: string;
  readonly value: JsonValue;
  readonly stdout: string;
  readonly stderr: string;
  readonly logsTruncated: boolean;
  readonly calls: number;
  readonly durationMs: number;
  readonly wait?: CodeExecutionWait;
}
export interface CodeModeRuntime {
  readonly execute: (
    request: CodeExecutionRequest,
    emit?: (event: CodeExecutionEvent) => void,
  ) => Promise<CodeExecutionResult>;
  readonly terminate: (executionId: string) => Promise<void>;
  /** Stops the time limit of a running execution until the returned function is called. */
  readonly pauseTimeLimit: (executionId: string) => () => void;
  readonly shutdown: () => Promise<void>;
}
export interface CreateCodeModeRuntimeOptions {
  readonly cwd: string;
  readonly broker: ToolBroker;
  readonly maxCalls?: number;
  readonly maxOutputBytes?: number;
  /**
   * The code itself can write no files and start no programs or threads. Node enforces that. It can
   * still change the times and the permissions of a file that it can read, use the network, and send
   * signals, so this is no sandbox.
   */
  readonly readOnly?: boolean;
}
/**
 * Without the flags of this process, because a loader among them may need to start a program. SQLite
 * is left out, because it writes files without asking for the permission.
 */
const READ_ONLY_FLAGS = ["--permission", "--allow-fs-read=*", "--no-experimental-sqlite"];
interface ActiveExecution {
  readonly child: ChildProcess;
  readonly controller: AbortController;
  readonly closed: Promise<void>;
  readonly settled: Promise<void>;
  readonly timeLimit: TimeLimit | undefined;
}
interface TimeLimit {
  readonly start: (expire: () => void) => void;
  readonly pause: () => () => void;
  readonly stop: () => void;
}
/** Counts only the time in which nobody paused it. */
function createTimeLimit(limitMs: number): TimeLimit {
  let remaining = limitMs;
  let pauses = 0;
  let runningSince: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let expire: (() => void) | undefined;
  const run = (): void => {
    if (!expire || pauses > 0) return;
    runningSince = Date.now();
    timer = setTimeout(expire, remaining);
  };
  const halt = (): void => {
    clearTimeout(timer);
    if (runningSince !== undefined) remaining = Math.max(0, remaining - (Date.now() - runningSince));
    runningSince = undefined;
  };
  return {
    start(onExpire) {
      expire = onExpire;
      run();
    },
    pause() {
      let released = false;
      pauses += 1;
      if (pauses === 1) halt();
      return () => {
        if (released) return;
        released = true;
        pauses -= 1;
        if (pauses === 0) run();
      };
    },
    stop() {
      halt();
      expire = undefined;
    },
  };
}
// BOUNDARY: SDK messages arrive as parsed protocol values and are measured through JSON serialization.
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
function sdkRequestPayload(
  message: Extract<
    ChildMessage,
    {
      readonly type: "sdk-call";
    }
  >,
): JsonValue {
  if (message.kind === "search") {
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    return Object.freeze(
      createConditionalObject({
        query: message.query,
      } as const)
        .addOptional(!(message.limit === undefined) ? { limit: message.limit } : undefined)
        .finish(),
    );
  }
  if (message.kind === "describe") return Object.freeze({ name: message.name });
  return Object.freeze({ name: message.name, input: message.input });
}
function sdkActionInput(
  message: Extract<
    ChildMessage,
    {
      readonly type: "sdk-call";
    }
  >,
): JsonValue {
  if (message.kind === "search") {
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    return Object.freeze(
      createConditionalObject({
        query: message.query,
      } as const)
        .addOptional(!(message.limit === undefined) ? { limit: message.limit } : undefined)
        .finish(),
    );
  }
  if (message.kind === "describe") return Object.freeze({ name: message.name });
  return message.input;
}
/** Leads with compact input and output types so the model can read field names before the full JSON Schemas. */
function describeForModel(broker: ToolBroker, toolName: string) {
  const descriptor = broker.describe(toolName);
  if (!descriptor) throw new Error(unknownToolMessage(toolName, broker.list()));
  const { name, description, ...contract } = descriptor;
  return Object.freeze({
    name,
    description,
    signature: Object.freeze({
      input: schemaSignature(descriptor.inputSchema),
      output: schemaSignature(descriptor.outputSchema),
    }),
    ...contract,
  });
}
const MAX_REPORTED_COMPLETED_TOOLS = 20;
/** Names tools that already succeeded so the model does not mistake a failed program for a failed effect. */
function withCompletedTools(error: Error, completed: ReadonlySet<string>): Error {
  if (completed.size === 0) return error;
  const names = [...completed];
  const more =
    names.length > MAX_REPORTED_COMPLETED_TOOLS
      ? ` and ${String(names.length - MAX_REPORTED_COMPLETED_TOOLS)} more`
      : "";
  // Keep the original error and its stack; only the message gains the completed-call context.
  error.message = `${error.message}\n\nThese tools succeeded before the program failed, so their effects already happened: ${names.slice(0, MAX_REPORTED_COMPLETED_TOOLS).join(", ")}${more}. Check current state before repeating any of them.`;
  return error;
}
function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}
function invocationValue(result: ToolInvocationResult): JsonValue {
  if (result.ok) return result.value;
  const boundedDetailValue = (value: JsonValue): JsonValue => {
    let remainingCharacters = DEFAULT_MAX_TOOL_ERROR_DETAIL_CHARACTERS;
    let remainingNodes = DEFAULT_MAX_TOOL_ERROR_DETAIL_NODES;
    const visit = (current: JsonValue, depth: number): JsonValue => {
      if (remainingNodes <= 0) return "[detail limit reached]";
      remainingNodes -= 1;
      if (typeof current === "string") {
        const selected = current.slice(0, Math.max(0, remainingCharacters));
        remainingCharacters -= selected.length;
        return selected.length === current.length ? selected : `${selected}…`;
      }
      if (current === null || typeof current !== "object") return current;
      if (depth >= DEFAULT_MAX_TOOL_ERROR_DETAIL_DEPTH) return "[maximum depth reached]";
      if (isJsonArray(current)) {
        const normalized: JsonValue[] = [];
        for (const item of current.slice(0, DEFAULT_MAX_TOOL_ERROR_DETAIL_ITEMS)) {
          if (remainingCharacters <= 0) break;
          normalized.push(visit(item, depth + 1));
        }
        if (normalized.length < current.length)
          normalized.push(`[${String(current.length - normalized.length)} more items]`);
        return normalized;
      }
      const normalized: Record<string, JsonValue> = {};
      let visited = 0;
      let truncated = false;
      for (const key in current) {
        if (!Object.hasOwn(current, key)) continue;
        if (visited >= DEFAULT_MAX_TOOL_ERROR_DETAIL_ITEMS || remainingCharacters <= 0) {
          truncated = true;
          break;
        }
        const boundedKey = key.slice(0, Math.max(0, remainingCharacters));
        remainingCharacters -= boundedKey.length;
        normalized[boundedKey] = visit(current[key] ?? null, depth + 1);
        visited += 1;
      }
      if (truncated) normalized["…"] = "[more properties]";
      return normalized;
    };
    return visit(value, 0);
  };
  const serializedDetails =
    result.details === undefined ? undefined : JSON.stringify(boundedDetailValue(result.details));
  const boundedDetails =
    serializedDetails === undefined
      ? ""
      : Buffer.byteLength(serializedDetails, "utf8") <= DEFAULT_MAX_TOOL_ERROR_DETAILS_BYTES
        ? `\n${serializedDetails}`
        : `\n[Tool error details omitted because they exceed ${String(DEFAULT_MAX_TOOL_ERROR_DETAILS_BYTES)} bytes]`;
  throw new Error(`${result.code}: ${result.message}${boundedDetails}`);
}
async function terminateChild(child: ChildProcess, closed: Promise<void>): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  const closedAfterTerm = await settleWithin(
    closed.then(() => true),
    500,
    false,
  );
  if (!closedAfterTerm && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await closed;
}
async function settleWithin<T, F>(pending: Promise<T>, maximumWaitMs: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<F>((resolve) => {
        timer = setTimeout(() => resolve(fallback), maximumWaitMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
async function waitForPendingSdkCalls(
  pendingSdkCalls: ReadonlySet<Promise<void>>,
  maximumWaitMs?: number,
): Promise<boolean> {
  const drained = Promise.allSettled(pendingSdkCalls).then(() => true);
  if (maximumWaitMs === undefined) return await drained;
  return await settleWithin(drained, maximumWaitMs, false);
}
export function createCodeModeRuntime(options: CreateCodeModeRuntimeOptions): CodeModeRuntime {
  const active = new Map<string, ActiveExecution>();
  let closing = false;
  const sessionStores = new Map<string, ReadonlyMap<string, JsonValue>>();
  const maxCalls = options.maxCalls;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const execute: CodeModeRuntime["execute"] = async (request, emit = () => undefined) => {
    if (closing) throw new Error("Codemode runtime is closed");
    if (!request.source.trim()) throw new Error("Codemode source must not be empty");
    if (Buffer.byteLength(request.source, "utf8") > 128 * 1024)
      throw new Error("Codemode source exceeds 128 KiB");
    if (request.signal?.aborted) throw new Error("Codemode execution was cancelled");
    const executionId = request.executionId ?? createId("execution");
    const logicalExecutionId = request.logicalExecutionId ?? executionId;
    if (active.has(executionId)) throw new Error(`Codemode execution ${executionId} is already running`);
    const startedAt = Date.now();
    const controller = new AbortController();
    const child = fork(new URL("./runner.mjs", import.meta.url), [], {
      cwd: options.cwd,
      env: childEnvironment(),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      serialization: "advanced",
      ...(options.readOnly ? { execArgv: READ_ONLY_FLAGS } : undefined),
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    let settleActive: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      settleActive = resolve;
    });
    const timeLimit = request.timeoutMs === undefined ? undefined : createTimeLimit(request.timeoutMs);
    active.set(executionId, Object.freeze({ child, controller, closed, settled, timeLimit }));
    const output = { stdout: "", stderr: "" };
    let outputBytes = 0;
    let logsTruncated = false;
    let progressBytes = 0;
    let calls = 0;
    /**
     * Distinct Broker tools that returned successfully, so a later program failure can report effects that
     * already happened. Bounded by the frozen catalog size.
     */
    const completedTools = new Set<string>();
    const recordCompleted = (result: ToolInvocationResult, name: string): ToolInvocationResult => {
      if (result.ok) completedTools.add(name);
      return result;
    };
    let ready = false;
    let terminal = false;
    let settlingResult = false;
    const pendingSdkCalls = new Set<Promise<void>>();
    const notify = (event: CodeExecutionEvent): void => {
      try {
        emit(event);
      } catch {
        // Event callbacks are observers and must not change execution lifecycle.
      }
    };
    const appendOutput = (kind: "stdout" | "stderr", chunk: string): void => {
      if (!chunk) return;
      if (outputBytes >= maxOutputBytes) {
        logsTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - outputBytes;
      const bytes = Buffer.from(chunk, "utf8");
      if (bytes.length > remaining) logsTruncated = true;
      const accepted = bytes.subarray(0, remaining).toString("utf8");
      output[kind] += accepted;
      outputBytes += Buffer.byteLength(accepted, "utf8");
      if (accepted) notify({ type: kind, executionId, text: accepted });
    };
    const abort = (): void => {
      if (controller.signal.aborted) return;
      controller.abort();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    };
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
    child.stdout?.on("data", (chunk: Buffer | string) => appendOutput("stdout", String(chunk)));
    child.stderr?.on("data", (chunk: Buffer | string) => appendOutput("stderr", String(chunk)));
    try {
      return await new Promise<CodeExecutionResult>((resolve, reject) => {
        notify({ type: "started", executionId });
        const finishFailure = (error: Error, cancelled = false): void => {
          if (terminal) return;
          terminal = true;
          abort();
          notify({
            type: cancelled ? "cancelled" : "failed",
            executionId,
            error: error.message,
          });
          reject(withCompletedTools(error, completedTools));
        };
        const finishSuccess = async (
          value: JsonValue,
          storeMutations: readonly (readonly [string, JsonValue])[],
          wait: CodeExecutionWait | undefined,
        ): Promise<void> => {
          if (terminal || settlingResult) return;
          settlingResult = true;
          await waitForPendingSdkCalls(pendingSdkCalls);
          if (terminal) return;
          const nextStore = new Map(sessionStores.get(request.sessionId) ?? new Map());
          for (const [key, storedValue] of storeMutations) nextStore.set(key, storedValue);
          const nextEntries = [...nextStore.entries()];
          if (nextEntries.length > DEFAULT_MAX_STORE_ENTRIES) {
            finishFailure(new Error(`Codemode store exceeds ${String(DEFAULT_MAX_STORE_ENTRIES)} entries`));
            return;
          }
          if (Buffer.byteLength(JSON.stringify(nextEntries), "utf8") > DEFAULT_MAX_STORE_BYTES) {
            finishFailure(new Error(`Codemode store exceeds ${String(DEFAULT_MAX_STORE_BYTES)} bytes`));
            return;
          }
          sessionStores.set(request.sessionId, nextStore);
          terminal = true;
          // Drain the child's pipes before snapshotting logs; IPC and stdio are separate channels.
          await terminateChild(child, closed);
          const durationMs = Date.now() - startedAt;
          notify({ type: "completed", executionId, calls, durationMs });
          resolve(
            Object.freeze({
              executionId,
              value,
              stdout: output.stdout,
              stderr: output.stderr,
              logsTruncated,
              calls,
              durationMs,
              ...(wait ? { wait } : undefined),
            }),
          );
        };
        if (controller.signal.aborted) {
          finishFailure(new Error("Codemode execution was cancelled"), true);
          return;
        }
        const respond = (message: ParentMessage): void => {
          if (!child.connected) {
            finishFailure(new Error("Codemode IPC channel closed before a response could be sent"));
            return;
          }
          try {
            child.send(message, (error) => {
              if (error) finishFailure(error);
            });
          } catch (error) {
            finishFailure(error instanceof Error ? error : new Error(String(error)));
          }
        };
        const recordProgress = (value: JsonValue): boolean => {
          const valueBytes = jsonBytes(value);
          if (valueBytes > DEFAULT_MAX_PROGRESS_VALUE_BYTES) return false;
          if (progressBytes + valueBytes > DEFAULT_MAX_PROGRESS_BYTES) return false;
          progressBytes += valueBytes;
          return true;
        };
        const handleSdkCall = async (
          message: Extract<
            ChildMessage,
            {
              readonly type: "sdk-call";
            }
          >,
        ): Promise<void> => {
          calls += 1;
          if (maxCalls !== undefined && calls > maxCalls) {
            respond({
              type: "sdk-result",
              requestId: message.requestId,
              ok: false,
              error: `Codemode exceeded ${maxCalls} SDK calls`,
            });
            abort();
            return;
          }
          const callIndex = calls;
          const callId = `tool_call_${sha256(`${logicalExecutionId}:${String(callIndex)}`)}`;
          const name =
            message.kind === "search"
              ? "noesis.search"
              : message.kind === "describe"
                ? "noesis.describe"
                : message.name;
          notify({
            type: "tool-start",
            executionId,
            callId,
            name,
            callIndex,
            input: sdkActionInput(message),
          });
          try {
            // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
            const value = toJsonValue(
              message.kind === "search"
                ? options.broker.search(message.query, message.limit)
                : message.kind === "describe"
                  ? describeForModel(options.broker, message.name)
                  : invocationValue(
                      recordCompleted(
                        await options.broker.invoke(
                          message.name,
                          message.input,
                          createConditionalObject({
                            executionId,
                            parentExecutionId: executionId,
                            logicalExecutionId,
                            callId,
                            sessionId: request.sessionId,
                          } as const)
                            .addOptional(request.turnId ? { turnId: request.turnId } : undefined)
                            .add({
                              causallyPriorCallIds: message.causallyPriorCallIds ?? Object.freeze([]),
                              signal: controller.signal,
                              emitUpdate: (update: JsonValue) => {
                                if (recordProgress(update))
                                  notify({
                                    type: "progress",
                                    executionId,
                                    value: update,
                                    callId,
                                    name,
                                    callIndex,
                                  });
                              },
                            } as const)
                            .finish(),
                        ),
                        name,
                      ),
                    ),
            );
            respond({
              type: "sdk-result",
              requestId: message.requestId,
              ok: true,
              value,
              callId,
            });
            notify({ type: "tool-end", executionId, callId, name, callIndex, ok: true, result: value });
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            respond({
              type: "sdk-result",
              requestId: message.requestId,
              ok: false,
              error: reason,
            });
            notify({ type: "tool-end", executionId, callId, name, callIndex, ok: false, error: reason });
          }
        };
        child.on("message", (raw: unknown) => {
          try {
            const frameBytes = jsonBytes(raw);
            const parsedFrame = childMessageSchema.safeParse(raw);
            const terminalResultFrame = parsedFrame.success && parsedFrame.data.type === "result";
            if (!terminalResultFrame && frameBytes > DEFAULT_MAX_CHILD_FRAME_BYTES) {
              finishFailure(
                new Error(`Codemode IPC frame exceeds ${String(DEFAULT_MAX_CHILD_FRAME_BYTES)} bytes`),
              );
              return;
            }
            const parsed = childMessageSchema.safeParse(raw);
            if (!parsed.success) {
              finishFailure(new Error(`Malformed codemode frame: ${z.prettifyError(parsed.error)}`));
              return;
            }
            const message = parsed.data;
            if (message.type === "ready") {
              if (ready) {
                finishFailure(new Error("Codemode child sent duplicate ready frame"));
                return;
              }
              ready = true;
              // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
              respond(
                createConditionalObject({
                  type: "run",
                  source: request.source,
                  toolNames: options.broker.list().map((tool) => tool.name),
                  storeEntries: [...(sessionStores.get(request.sessionId) ?? new Map()).entries()],
                } as const)
                  .addOptional(
                    request.completionMode ? { completionMode: request.completionMode } : undefined,
                  )
                  .addOptional(!(request.input === undefined) ? { input: request.input } : undefined)
                  .addOptional(
                    !(request.contextDocument === undefined)
                      ? { contextDocument: request.contextDocument }
                      : undefined,
                  )
                  .addOptional(
                    !(request.agentContext === undefined)
                      ? { agentContext: request.agentContext }
                      : undefined,
                  )
                  .addOptional(request.run ? { run: request.run } : undefined)
                  .finish(),
              );
            } else if (message.type === "sdk-call") {
              if (jsonBytes(sdkRequestPayload(message)) > DEFAULT_MAX_SDK_REQUEST_BYTES) {
                finishFailure(
                  new Error(`Codemode SDK request exceeds ${String(DEFAULT_MAX_SDK_REQUEST_BYTES)} bytes`),
                );
                return;
              }
              const pending = handleSdkCall(message);
              pendingSdkCalls.add(pending);
              void pending.finally(() => pendingSdkCalls.delete(pending));
            } else if (message.type === "progress") {
              if (recordProgress(message.value))
                notify({ type: "progress", executionId, value: message.value });
            } else if (message.type === "result") {
              logsTruncated ||= message.logsTruncated;
              if (message.storeMutations.length > DEFAULT_MAX_STORE_ENTRIES) {
                finishFailure(
                  new Error(`Codemode store mutations exceed ${String(DEFAULT_MAX_STORE_ENTRIES)} entries`),
                );
                return;
              }
              if (
                Buffer.byteLength(JSON.stringify(message.storeMutations), "utf8") > DEFAULT_MAX_STORE_BYTES
              ) {
                finishFailure(
                  new Error(`Codemode store mutations exceed ${String(DEFAULT_MAX_STORE_BYTES)} bytes`),
                );
                return;
              }
              void finishSuccess(message.value, message.storeMutations, message.wait);
            } else {
              if (Buffer.byteLength(message.error, "utf8") > DEFAULT_MAX_FAILURE_MESSAGE_BYTES) {
                finishFailure(
                  new Error(
                    `Codemode failure message exceeds ${String(DEFAULT_MAX_FAILURE_MESSAGE_BYTES)} bytes`,
                  ),
                );
                return;
              }
              if (
                message.stack !== undefined &&
                Buffer.byteLength(message.stack, "utf8") > DEFAULT_MAX_FAILURE_STACK_BYTES
              ) {
                finishFailure(
                  new Error(
                    `Codemode failure stack exceeds ${String(DEFAULT_MAX_FAILURE_STACK_BYTES)} bytes`,
                  ),
                );
                return;
              }
              finishFailure(new Error(message.error));
            }
          } catch (error) {
            finishFailure(error instanceof Error ? error : new Error(String(error)));
          }
        });
        child.once("error", (error) => finishFailure(error));
        child.once("exit", (code, signal) => {
          if (terminal || settlingResult) return;
          if (controller.signal.aborted) finishFailure(new Error("Codemode execution was cancelled"), true);
          else
            finishFailure(
              new Error(
                `Codemode child exited before producing a result (${signal ?? `code ${String(code)}`})`,
              ),
            );
        });
        controller.signal.addEventListener(
          "abort",
          () => finishFailure(new Error("Codemode execution was cancelled"), true),
          { once: true },
        );
        timeLimit?.start(() => finishFailure(new Error("Codemode execution timed out")));
      });
    } finally {
      timeLimit?.stop();
      request.signal?.removeEventListener("abort", abort);
      controller.abort();
      await waitForPendingSdkCalls(pendingSdkCalls, PENDING_SDK_ABORT_GRACE_MS);
      await terminateChild(child, closed);
      active.delete(executionId);
      settleActive?.();
    }
  };
  const terminate = async (executionId: string): Promise<void> => {
    const execution = active.get(executionId);
    if (!execution) return;
    execution.controller.abort();
    if (execution.child.exitCode === null && execution.child.signalCode === null)
      execution.child.kill("SIGTERM");
    await execution.settled;
  };
  const shutdown = async (): Promise<void> => {
    closing = true;
    const executions = [...active.values()];
    for (const execution of executions) {
      execution.controller.abort();
      if (execution.child.exitCode === null && execution.child.signalCode === null)
        execution.child.kill("SIGTERM");
    }
    await Promise.all(executions.map(async (execution) => await execution.settled));
  };
  const pauseTimeLimit = (executionId: string): (() => void) =>
    active.get(executionId)?.timeLimit?.pause() ?? (() => undefined);
  return Object.freeze({ execute, terminate, pauseTimeLimit, shutdown });
}
