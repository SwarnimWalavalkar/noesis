import { createConditionalObject } from "@noesis/domain";
import { parse } from "acorn";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import process from "node:process";
const pending = new Map();
const successfulCallIds = new Set();
let sequence = 0;
const MAX_SDK_INPUT_BYTES = 256 * 1024;
const MAX_STORE_VALUE_BYTES = 64 * 1024;
const MAX_STORE_BYTES = 256 * 1024;
const MAX_STORE_ENTRIES = 256;
const MAX_PROGRESS_VALUE_BYTES = 64 * 1024;
const MAX_PROGRESS_BYTES = 256 * 1024;
const MAX_CHILD_FRAME_BYTES = 1024 * 1024;
const MAX_FAILURE_MESSAGE_BYTES = 32 * 1024;
const MAX_FAILURE_STACK_BYTES = 96 * 1024;
function rawSend(message) {
  if (typeof process.send !== "function") throw new Error("Codemode IPC channel is unavailable");
  process.send(message);
}
function send(message) {
  const serialized = JSON.stringify(message);
  const frameBytes = Buffer.byteLength(serialized, "utf8");
  const terminalResultFrame = message?.type === "result";
  if (!terminalResultFrame && frameBytes > MAX_CHILD_FRAME_BYTES) {
    throw new Error(`Codemode IPC frame exceeds ${MAX_CHILD_FRAME_BYTES} bytes`);
  }
  rawSend(message);
}
function truncateUtf8(value, maximumBytes) {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) return value;
  let accepted = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maximumBytes) break;
    accepted += character;
    bytes += characterBytes;
  }
  return accepted;
}
function sendFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : undefined;
  rawSend(
    createConditionalObject({
      type: "failure",
      error: truncateUtf8(message, MAX_FAILURE_MESSAGE_BYTES),
    })
      .addOptional(
        !(stack === undefined) ? { stack: truncateUtf8(stack, MAX_FAILURE_STACK_BYTES) } : undefined,
      )
      .finish(),
  );
}
const STORE_RECOVERY =
  "Write large JSON with tools.files.write, then store its path. Read and parse it inside execute, returning only needed fields.";
function boundedJsonSafe(value, maximum, label, recovery = "") {
  const serialized = JSON.stringify(value === undefined ? null : value);
  const actualBytes = Buffer.byteLength(serialized, "utf8");
  if (actualBytes > maximum) {
    throw new Error(
      `${label} exceeds ${maximum} bytes: received ${actualBytes} bytes.${recovery ? ` ${recovery}` : ""}`,
    );
  }
  return JSON.parse(serialized);
}
function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value));
}
async function flushOutput() {
  const flushed = await Promise.allSettled(
    [process.stdout, process.stderr].map(
      (stream) =>
        new Promise((resolve, reject) => stream.write("", (error) => (error ? reject(error) : resolve()))),
    ),
  );
  return flushed.every((result) => result.status === "fulfilled");
}
const EXECUTION_PREFIX = "async function __noesis_execute__() {\n";
const PROMISE_COMBINATORS = new Set(["all", "allSettled", "race", "any"]);
function memberName(node) {
  if (node?.type !== "MemberExpression") return undefined;
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  return node.computed && node.property.type === "Literal" && typeof node.property.value === "string"
    ? node.property.value
    : undefined;
}
function isAgentsWaitCall(node) {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee;
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "agents" &&
    memberName(callee) === "wait"
  );
}
function isPromiseCombinatorCall(node) {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "Promise" &&
    PROMISE_COMBINATORS.has(memberName(node.callee))
  );
}
/**
 * Reject an `agents.wait` whose value can never reach later code. This is a syntactic check: a wait
 * statement, `void` wait, or discarded Promise combinator of waits only blocks without using the value.
 */
function rejectDiscardedAgentWaits(source, completionMode) {
  let program;
  try {
    program = parse(`${EXECUTION_PREFIX}${source}\n}`, {
      ecmaVersion: "latest",
      sourceType: "script",
      locations: true,
    });
  } catch {
    // The real compilation reports syntax errors with the caller's own source positions.
    return;
  }
  const body = program.body[0]?.body;
  const finalStatement = body?.type === "BlockStatement" ? body.body.at(-1) : undefined;
  const parents = new Map();
  const waits = [];
  const visit = (node, parent) => {
    if (!node || typeof node.type !== "string") return;
    parents.set(node, parent);
    if (isAgentsWaitCall(node)) waits.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc") continue;
      if (Array.isArray(value)) for (const child of value) visit(child, node);
      else if (value && typeof value === "object") visit(value, node);
    }
  };
  visit(program, undefined);
  for (const wait of waits) {
    let current = wait;
    let parent = parents.get(current);
    for (;;) {
      if (parent?.type === "AwaitExpression" || parent?.type === "ChainExpression") {
        current = parent;
      } else if (parent?.type === "ArrayExpression" && isPromiseCombinatorCall(parents.get(parent))) {
        current = parents.get(parent);
      } else break;
      parent = parents.get(current);
    }
    const discarded =
      (parent?.type === "ExpressionStatement" &&
        !(completionMode === "last-expression" && parent === finalStatement)) ||
      (parent?.type === "UnaryExpression" && parent.operator === "void") ||
      (parent?.type === "SequenceExpression" && parent.expressions.at(-1) !== current);
    if (!discarded) continue;
    const line = wait.loc.start.line - 1;
    throw new Error(
      `agents.wait at line ${line} discards its result. Wait only to use a subagent's result in later code: assign it, return it, or pass it on. A settled task already reaches the agent that requested it as a system reminder, so continue other work or end the turn instead of waiting.`,
    );
  }
}
function sourceWithLastExpressionCompletion(source) {
  const prefix = EXECUTION_PREFIX;
  const program = parse(`${prefix}${source}\n}`, {
    ecmaVersion: "latest",
    sourceType: "script",
  });
  const functionBody = program.body[0]?.body;
  const finalStatement = functionBody?.type === "BlockStatement" ? functionBody.body.at(-1) : undefined;
  if (finalStatement?.type !== "ExpressionStatement") return source;
  const statementStart = finalStatement.start - prefix.length;
  const expressionStart = finalStatement.expression.start - prefix.length;
  const expressionEnd = finalStatement.expression.end - prefix.length;
  const statementEnd = finalStatement.end - prefix.length;
  return `${source.slice(0, statementStart)}return (${source.slice(
    expressionStart,
    expressionEnd,
  )});${source.slice(statementEnd)}`;
}
function delegate(kind, payload, revive = (value) => value) {
  const requestId = `sdk_${++sequence}`;
  const result = new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    try {
      const safePayload = boundedJsonSafe(payload, MAX_SDK_INPUT_BYTES, "Codemode SDK request");
      send({
        type: "sdk-call",
        requestId,
        kind,
        causallyPriorCallIds: [...successfulCallIds],
        ...safePayload,
      });
    } catch (error) {
      pending.delete(requestId);
      reject(error);
    }
  });
  const consume = () =>
    result.then(({ value, callId }) => {
      successfulCallIds.add(callId);
      return revive(value);
    });
  return Object.freeze({
    // oxlint-disable-next-line unicorn/no-thenable -- awaiting is the observation boundary we must track.
    then: (onFulfilled, onRejected) => consume().then(onFulfilled, onRejected),
    catch: (onRejected) => consume().catch(onRejected),
    finally: (onFinally) => consume().finally(onFinally),
    [Symbol.toStringTag]: "Promise",
  });
}
/** Only this tool's output is revived, so no other tool's result can direct a view at a chosen file. */
const SESSION_VIEW_TOOL = "history.open_session";
function invokeTool(name, input) {
  return delegate(
    "invoke",
    { name, input },
    name === SESSION_VIEW_TOOL ? (value) => createContextView(createContextDocument(value)) : undefined,
  );
}
function createTools(names) {
  const families = new Map();
  const tools = new Map();
  for (const name of names) {
    const invoke = (input = {}) => invokeTool(name, input);
    const separator = name.indexOf(".");
    if (separator < 0) {
      tools.set(name, invoke);
      continue;
    }
    const family = name.slice(0, separator);
    const operation = name.slice(separator + 1);
    const members = families.get(family) ?? [];
    members.push([operation, invoke]);
    families.set(family, members);
  }
  const namespace = (entries, target = Object.create(null)) =>
    Object.freeze(
      Object.defineProperties(
        Object.setPrototypeOf(target, null),
        Object.fromEntries([...entries].map(([name, value]) => [name, { value, enumerable: true }])),
      ),
    );
  for (const [family, members] of families) tools.set(family, namespace(members, tools.get(family)));
  return namespace(tools);
}
/** A phase returns it to end with a wait. Only `noesis.wait` makes one. */
class PhaseWait {
  constructor(value, wait) {
    this.value = value;
    this.wait = wait;
  }
}
function waitTime(until) {
  if (typeof until !== "string" && typeof until !== "number" && !(until instanceof Date))
    throw new TypeError("noesis.wait: until must be a Date, a time in milliseconds, or an ISO 8601 string");
  const time = new Date(until);
  if (Number.isNaN(time.getTime())) throw new TypeError("noesis.wait: until is not a valid time");
  return time.toISOString();
}
/** A wrong shape would otherwise be searched for as "[object Object]". */
function textArgument(value, call) {
  if (typeof value !== "string") throw new TypeError(`noesis.${call} takes text as its first argument`);
  return value;
}
const noesis = Object.freeze({
  wait: (options) => {
    const { until, signal, value, again, ...rest } = options ?? {};
    const unknown = Object.keys(rest);
    if (unknown.length > 0) throw new TypeError(`noesis.wait does not know ${unknown.join(", ")}`);
    if (until === undefined && signal === undefined)
      throw new TypeError("noesis.wait needs until, signal, or both");
    if (signal !== undefined && (typeof signal !== "string" || !signal || signal.length > 200))
      throw new TypeError("noesis.wait: signal must be a name of 1 to 200 characters");
    return new PhaseWait(
      value,
      createConditionalObject({ again: again === true })
        .addOptional(until === undefined ? undefined : { until: waitTime(until) })
        .addOptional(signal === undefined ? undefined : { signal })
        .finish(),
    );
  },
  search: (query, limit) =>
    delegate(
      "search",
      createConditionalObject({
        query: textArgument(query, "search(query, limit?)"),
      })
        .addOptional(!(limit === undefined) ? { limit } : undefined)
        .finish(),
    ),
  describe: (name) => delegate("describe", { name: textArgument(name, "describe(name)") }),
  invoke: (name, input = {}) => invokeTool(textArgument(name, "invoke(name, input?)"), input),
});
function normalizeSliceIndex(value, length, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (Number.isNaN(number)) return 0;
  if (number === Infinity) return length;
  if (number === -Infinity) return 0;
  const integer = Math.trunc(number);
  return integer < 0 ? Math.max(length + integer, 0) : Math.min(integer, length);
}
function createContextView(document, start = 0, end = document.characterLength) {
  const viewStart = normalizeSliceIndex(start, document.characterLength, 0);
  const viewEnd = Math.max(
    viewStart,
    normalizeSliceIndex(end, document.characterLength, document.characterLength),
  );
  const view = {
    get length() {
      return viewEnd - viewStart;
    },
    slice(nextStart, nextEnd) {
      const length = viewEnd - viewStart;
      const relativeStart = normalizeSliceIndex(nextStart, length, 0);
      const relativeEnd = Math.max(relativeStart, normalizeSliceIndex(nextEnd, length, length));
      return createContextView(document, viewStart + relativeStart, viewStart + relativeEnd);
    },
    async text() {
      const content = await document.read();
      return content.slice(viewStart, viewEnd);
    },
    toJSON() {
      return {
        __noesisContext: {
          documentId: document.documentId,
          start: viewStart,
          end: viewEnd,
        },
      };
    },
  };
  return Object.freeze(view);
}
function createContextDocument(raw) {
  if (!raw || typeof raw !== "object") {
    return Object.freeze({
      documentId: "context_document_empty",
      characterLength: 0,
      read: async () => "",
    });
  }
  let cached;
  const read = async () => {
    if (!cached) {
      cached = readFile(raw.path, "utf8").then((content) => {
        const digest = createHash("sha256").update(content, "utf8").digest("hex");
        if (digest !== raw.contentDigest) throw new Error("Frozen context document failed verification");
        if (content.length !== raw.characterLength)
          throw new Error("Frozen context document character length changed");
        if (Buffer.byteLength(content, "utf8") !== raw.byteLength)
          throw new Error("Frozen context document byte length changed");
        return content;
      });
    }
    return await cached;
  };
  return Object.freeze({
    documentId: String(raw.documentId),
    characterLength: Number(raw.characterLength),
    read,
  });
}
function encodeAgentPrompt(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(encodeAgentPrompt);
  if (value && typeof value === "object" && typeof value.toJSON === "function") return value.toJSON();
  throw new TypeError("agents.spawn prompt must be a string, ContextView, or an array of them");
}
/**
 * Reduce the handle returned by `agents.spawn` to the exact task reference the Broker accepts.
 * Any other shape reaches the Broker unchanged, so its strict schema still rejects mistakes.
 */
function agentWaitInput(input) {
  if (!input || typeof input !== "object" || input.status !== "accepted" || typeof input.agentId !== "string")
    return input;
  const { agentId: _agentId, name: _name, status: _status, ...reference } = input;
  return reference;
}
process.on("message", async (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "sdk-result" && typeof message.requestId === "string") {
    const waiter = pending.get(message.requestId);
    if (!waiter) return;
    pending.delete(message.requestId);
    if (message.ok) {
      waiter.resolve({ value: message.value, callId: message.callId });
    } else waiter.reject(new Error(typeof message.error === "string" ? message.error : "SDK call failed"));
    return;
  }
  if (message.type !== "run" || typeof message.source !== "string") return;
  const tools = createTools(message.toolNames);
  const sessionStore = new Map(Array.isArray(message.storeEntries) ? message.storeEntries : []);
  const storeMutations = new Map();
  let progressBytes = 0;
  const emit = (value) => {
    const serialized = JSON.stringify(value === undefined ? null : value);
    const valueBytes = Buffer.byteLength(serialized, "utf8");
    if (valueBytes > MAX_PROGRESS_VALUE_BYTES || progressBytes + valueBytes > MAX_PROGRESS_BYTES) return;
    const safeValue = JSON.parse(serialized);
    progressBytes += valueBytes;
    send({ type: "progress", value: safeValue });
  };
  const notify = emit;
  const store = (key, value) => {
    const normalizedKey = String(key);
    const safeValue = boundedJsonSafe(value, MAX_STORE_VALUE_BYTES, "Codemode store value", STORE_RECOVERY);
    const hadPrevious = sessionStore.has(normalizedKey);
    const previousValue = sessionStore.get(normalizedKey);
    sessionStore.set(normalizedKey, safeValue);
    const actualBytes = Buffer.byteLength(JSON.stringify([...sessionStore.entries()]), "utf8");
    const actualEntries = sessionStore.size;
    if (actualEntries > MAX_STORE_ENTRIES || actualBytes > MAX_STORE_BYTES) {
      if (hadPrevious) sessionStore.set(normalizedKey, previousValue);
      else sessionStore.delete(normalizedKey);
      throw new Error(
        `Codemode store exceeds ${MAX_STORE_BYTES} bytes or ${MAX_STORE_ENTRIES} entries: received ${actualBytes} bytes and ${actualEntries} entries. ${STORE_RECOVERY} Reuse existing keys when the entry limit is reached.`,
      );
    }
    storeMutations.set(normalizedKey, safeValue);
  };
  const load = (key) => sessionStore.get(String(key));
  const context = createContextView(createContextDocument(message.contextDocument));
  const agentContext =
    message.agentContext && typeof message.agentContext === "object" ? message.agentContext : undefined;
  const agentMembers = {
    spawn: (intent) => {
      if (!intent || typeof intent !== "object" || Array.isArray(intent))
        throw new TypeError("agents.spawn requires an intent object");
      return delegate("invoke", {
        name: "agents.spawn",
        input: {
          ...intent,
          prompt: encodeAgentPrompt(intent.prompt),
        },
      });
    },
    send: (input) => delegate("invoke", { name: "agents.send", input }),
    list: (filter = {}) => delegate("invoke", { name: "agents.list", input: filter }),
    inspect: (input) => delegate("invoke", { name: "agents.inspect", input }),
    wait: (input) => delegate("invoke", { name: "agents.wait", input: agentWaitInput(input) }),
    cancel: (input) => delegate("invoke", { name: "agents.cancel", input }),
    close: (input) => delegate("invoke", { name: "agents.close", input }),
  };
  if (agentContext) agentMembers.self = Object.freeze({ ...agentContext.self });
  if (agentContext?.parent) agentMembers.parent = Object.freeze({ ...agentContext.parent });
  const agents = Object.freeze(agentMembers);
  const run = message.run ? Object.freeze({ ...message.run }) : undefined;
  try {
    rejectDiscardedAgentWaits(message.source, message.completionMode);
    const executableSource =
      message.completionMode === "last-expression"
        ? sourceWithLastExpressionCompletion(message.source)
        : message.source;
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const execute = new AsyncFunction(
      "tools",
      "noesis",
      "emit",
      "notify",
      "store",
      "load",
      "input",
      "context",
      "agents",
      // Only a workflow phase has it, so that other code may use the name for itself.
      ...(run ? ["run"] : []),
      `"use strict";\nreturn await (async function () {\n${executableSource}\n})();`,
    );
    const value = await execute(
      tools,
      noesis,
      emit,
      notify,
      store,
      load,
      message.input ?? null,
      context,
      agents,
      ...(run ? [run] : []),
    );
    const waits = value instanceof PhaseWait;
    if (waits && !run)
      throw new Error(
        "noesis.wait works only as the return value of a workflow phase. Save a workflow-mode Program and run it with programs.run.",
      );
    const logsComplete = await flushOutput();
    send(
      createConditionalObject({
        type: "result",
        value: jsonSafe(waits ? value.value : value),
        logsTruncated: !logsComplete,
        storeMutations: [...storeMutations.entries()],
      })
        .addOptional(waits ? { wait: value.wait } : undefined)
        .finish(),
    );
  } catch (error) {
    await flushOutput();
    sendFailure(error);
  }
});
send({ type: "ready" });
