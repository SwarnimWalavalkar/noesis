import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import { type IncomingMessage, request as openRequest } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ClientPortFrame,
  type ClientPortRequest,
  type ClientRequest,
  type ClientPortStream,
  clientPortError,
  hasErrorCode,
  INSTANCE_HEADER,
  type InteractionDispatchResult,
  isLastFrame,
  KEEP_ALIVE_MS,
  MAX_REMOTE_ATTACHMENT_BYTES,
  type NoesisClientPort,
  PROTOCOL_VERSION,
  type ProtocolHandshake,
  type ServerSecretsReply,
  type ServerSecretsRequest,
  type ServerStatus,
  type ServerStopping,
  type SessionFrame,
  type SubAgentFrame,
  type SurfaceFrame,
  type UnattendedState,
  type WireReply,
} from "@noesis/protocol";

/** How long to wait before each try to pick up a stream that broke off. */
const RESUME_DELAYS_MS = [0, 250, 1_000];
const LONGEST_RETRY_MS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;
/** Three missed signs of life. */
const SILENCE_MS = 3 * KEEP_ALIVE_MS;
/** A handshake does no work, so a server this slow to answer one is stuck. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

/**
 * Whether the server is there, as this connection last saw it: it answers, it said that it stops, or
 * it went away without a word.
 */
export type ServerPresence = "connected" | "stopped" | "lost";

export interface NoesisConnection {
  readonly port: NoesisClientPort;
  /** Says how the server is now, and again after every change, until the returned function is called. */
  readonly followPresence: (listener: (presence: ServerPresence) => void) => () => void;
  /** Stops every stream and drops every waiting request. The server goes on. */
  readonly close: () => void;
}

const unreachable = (): Error => clientPortError("The Noesis server isn't answering.", "unreachable");

/** Where a server is: a socket on this machine, or another device that wants its token. */
export type ServerAddress =
  | string
  | { readonly url: string; readonly token: string; readonly silenceMs?: number };

/** There is no socket, or the program that made it is gone. */
const nobodyListens = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ECONNREFUSED");

/** Reads a reply. A server of the same protocol version sends results of the right shape. */
async function readReply<Result>(response: IncomingMessage): Promise<Result> {
  const body = await text(response).catch(() => {
    throw unreachable();
  });
  const reply: WireReply<Result> = JSON.parse(body);
  if (!("error" in reply)) return reply.result;
  const { code, message } = reply.error;
  // Both are about this exchange between client and server, which a caller cannot act on.
  throw clientPortError(message, code === "unknown-route" || code === "server-restarted" ? "failed" : code);
}

type Send = (
  method: string,
  path: string,
  signal: AbortSignal,
  body?: string,
  headers?: Readonly<Record<string, string>>,
) => Promise<IncomingMessage>;

const createSend = (address: ServerAddress): Send => {
  const remote = typeof address === "string" ? undefined : new URL(address.url);
  const target = remote
    ? { host: remote.hostname.replace(/^\[|\]$/gu, ""), port: remote.port || 80 }
    : { socketPath: String(address) };
  const authorization = typeof address === "string" ? {} : { authorization: `Bearer ${address.token}` };
  return async (method, path, signal, body, headers = {}) =>
    await new Promise((resolve, reject) => {
      // Without an agent each call has its own connection, and none is reused as the server closes it.
      const outgoing = openRequest({
        ...target,
        method,
        path: `/${path}`,
        agent: false,
        signal,
        headers: { ...headers, ...authorization },
      });
      if (remote)
        outgoing.once("socket", (socket) => {
          // A call may rightly take long, so what is limited is how long the other device is gone.
          socket.setKeepAlive(true, KEEP_ALIVE_MS);
          const connecting = setTimeout(() => outgoing.destroy(unreachable()), CONNECT_TIMEOUT_MS);
          socket.once("connect", () => clearTimeout(connecting));
          socket.once("close", () => clearTimeout(connecting));
        });
      outgoing.once("response", resolve);
      outgoing.on("error", reject);
      outgoing.end(body);
    });
};

const listens = (socketPath: string): boolean =>
  // Asked first because Node throws, outside any promise, for a path too long to be a socket.
  statSync(socketPath, { throwIfNoEntry: false })?.isSocket() ?? false;

const askServer = async <Reply extends ServerStatus>(
  socketPath: string,
  method: string,
  path: string,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
  body?: string,
): Promise<Reply | undefined> => {
  if (!listens(socketPath)) return undefined;
  try {
    const response = await createSend(socketPath)(method, path, AbortSignal.timeout(timeoutMs), body);
    return await readReply<Reply>(response);
  } catch (cause) {
    if (nobodyListens(cause)) return undefined;
    throw cause;
  }
};

/** What runs on this socket, whatever protocol version it speaks. Undefined when nothing does. */
export const readServerStatus = async (socketPath: string): Promise<ServerStatus | undefined> =>
  await askServer<ServerStatus>(socketPath, "GET", "server");

/** A keychain that asks for its password may take the server this long to answer. */
const SECRETS_TIMEOUT_MS = 30_000;

/**
 * Asks the server on this socket to read or keep a named secret, with the key it holds. Undefined when
 * no server answers there.
 */
export async function requestServerSecrets(
  socketPath: string,
  request: ServerSecretsRequest,
): Promise<ServerSecretsReply | undefined> {
  if (!listens(socketPath)) return undefined;
  try {
    const response = await createSend(socketPath)(
      "POST",
      "server/secrets",
      AbortSignal.timeout(SECRETS_TIMEOUT_MS),
      JSON.stringify(request),
      { "content-type": "application/json" },
    );
    return await readReply<ServerSecretsReply>(response);
  } catch (cause) {
    if (nobodyListens(cause)) return undefined;
    throw cause;
  }
}

/** Longer than a server waits for its turns before it stops. */
const STOP_REPLY_TIMEOUT_MS = 60_000;

/**
 * Asks the server on this socket to stop, and with `now` not to wait until its turns can stop without
 * losing anything. It is gone once the returned process has ended.
 */
export const requestServerStop = async (
  socketPath: string,
  options: { readonly now: boolean },
): Promise<ServerStopping | undefined> =>
  await askServer<ServerStopping>(
    socketPath,
    "POST",
    "server/stop",
    STOP_REPLY_TIMEOUT_MS,
    JSON.stringify(options),
  );

type SubmittedCommand = Parameters<NoesisClientPort["interact"]>[1];

/** Replaces the files a message names on this machine with their bytes, for a server that has another disk. */
async function withFileBytes(command: SubmittedCommand): Promise<SubmittedCommand> {
  if (!("attachments" in command) || !command.attachments) return command;
  let total = 0;
  const count = (bytes: number): void => {
    total += bytes;
    if (total > MAX_REMOTE_ATTACHMENT_BYTES)
      throw clientPortError(
        `Attachments sent to another device can be ${String(MAX_REMOTE_ATTACHMENT_BYTES / 1024 / 1024)} MB in total. Copy larger files to it first.`,
        "invalid-request",
      );
  };
  for (const attachment of command.attachments)
    if ("sourcePath" in attachment) count(attachment.sourceSize);
    else if ("data" in attachment) count(attachment.data.length * 0.75);
  const attachments = await Promise.all(
    command.attachments.map(async (attachment) => {
      if (!("sourcePath" in attachment)) return attachment;
      const { name, mimeType, sourcePath, sourceSize, sourceMtimeMs } = attachment;
      const file = await open(sourcePath, "r");
      try {
        const { size, mtimeMs } = await file.stat();
        if (size !== sourceSize || mtimeMs !== sourceMtimeMs)
          throw new Error(`${name} changed since it was attached. Detach it and attach it again.`);
        return { name, mimeType, data: await file.readFile("base64") };
      } finally {
        await file.close();
      }
    }),
  );
  return { ...command, attachments };
}

/**
 * Attaches to a Noesis server. On this machine it resolves to undefined when none is running. It
 * rejects when a server on another device does not answer, and when the one that answers refuses the
 * token or speaks another version of the protocol.
 *
 * The connection outlives a restart of the server. The first call the new server sees is refused,
 * which makes this client shake hands again before it repeats the call.
 */
export async function connectToServer(address: Exclude<ServerAddress, string>): Promise<NoesisConnection>;
export async function connectToServer(address: ServerAddress): Promise<NoesisConnection | undefined>;
export async function connectToServer(address: ServerAddress): Promise<NoesisConnection | undefined> {
  const remote = typeof address !== "string";
  const place = remote ? address.url : address;
  if (!remote && !listens(address)) return undefined;
  const closing = new AbortController();
  const send = createSend(address);
  const silenceMs = (remote ? address.silenceMs : undefined) ?? SILENCE_MS;

  /** Resolves to undefined when nobody listens. */
  const shakeHands = async (): Promise<ProtocolHandshake | undefined> => {
    const timeout = AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS);
    const explain = (cause: unknown): never => {
      if (timeout.aborted)
        throw clientPortError(
          `The Noesis server on ${place} took the connection but didn't answer within ${String(HANDSHAKE_TIMEOUT_MS / 1_000)} seconds. Stop that process and start it again.`,
          "unreachable",
        );
      throw cause;
    };
    const response = await send("GET", "handshake", AbortSignal.any([timeout, closing.signal])).catch(
      (cause: unknown) => {
        if (remote)
          throw clientPortError(
            `No Noesis server answers at ${place}. Check that it runs there with \`noesis serve --listen\` and that both devices are on the same tailnet.`,
            "unreachable",
          );
        if (nobodyListens(cause)) return undefined;
        return explain(unreachable());
      },
    );
    if (!response) return undefined;
    const handshake = await readReply<ProtocolHandshake>(response).catch(explain);
    if (handshake.protocolVersion !== PROTOCOL_VERSION)
      throw clientPortError(
        `The running Noesis server uses protocol version ${String(handshake.protocolVersion)} and this program uses ${String(PROTOCOL_VERSION)}. Stop it with \`noesis server stop\` where it runs, and use the same release on both sides.`,
        "version-mismatch",
      );
    return Object.freeze(handshake);
  };

  const first = await shakeHands();
  if (!first) return undefined;
  let handshake = first;
  /** What this client was told to trust. A server forgets it when it stops. */
  const trusted = new Set<string>();

  let presence: ServerPresence = "connected";
  const presenceListeners = new Set<(presence: ServerPresence) => void>();
  /** Ends every wait between two tries, because the server is back. */
  let returned = Promise.withResolvers<void>();
  const observe = (next: ServerPresence): void => {
    // A server that said it stops is then also unreachable, which says less.
    if (presence === next || (presence === "stopped" && next === "lost") || closing.signal.aborted) return;
    presence = next;
    if (next === "connected") {
      returned.resolve();
      returned = Promise.withResolvers<void>();
    }
    for (const listener of Array.from(presenceListeners)) listener(next);
  };

  const call = async (
    name: ClientPortRequest | ClientPortStream,
    body: string,
    signal: AbortSignal,
    instanceId: string,
  ): Promise<IncomingMessage> => {
    const response = await send("POST", name, signal, body, { [INSTANCE_HEADER]: instanceId }).catch(() => {
      if (!signal.aborted) observe("lost");
      throw unreachable();
    });
    observe("connected");
    return response;
  };

  let reconnecting: Promise<void> | undefined;
  const reconnect = async (): Promise<void> => {
    const restarted = await shakeHands();
    if (!restarted) throw unreachable();
    for (const directory of trusted) {
      const granted = await call(
        "trustProject",
        JSON.stringify([directory]),
        closing.signal,
        restarted.instanceId,
      );
      // A directory that is gone cannot be trusted, and nothing can run in it either.
      await readReply(granted).catch(() => undefined);
    }
    handshake = restarted;
  };

  const post = async (
    name: ClientPortRequest | ClientPortStream,
    input: readonly unknown[],
    signal: AbortSignal,
  ): Promise<IncomingMessage> => {
    const given = input.slice(0, input.findLastIndex((argument) => argument !== undefined) + 1);
    const body = JSON.stringify(given);
    const { instanceId } = handshake;
    const response = await call(name, body, signal, instanceId);
    if (response.statusCode !== 409) return response;
    response.resume();
    if (handshake.instanceId === instanceId) {
      reconnecting ??= reconnect().finally(() => {
        reconnecting = undefined;
      });
      await reconnecting;
    }
    return await call(name, body, signal, handshake.instanceId);
  };

  const request =
    <Input extends readonly unknown[], Result>(
      name: ClientPortRequest,
    ): ((...input: Input) => Promise<Result>) =>
    async (...input) =>
      await readReply<Result>(await post(name, input, closing.signal));

  /** Reads one stream to its end. Resolves to whether its last frame came, or it broke off. */
  const readFrames = async <Frame extends ClientPortFrame>(
    name: ClientPortStream,
    input: readonly unknown[],
    signal: AbortSignal,
    onFrame: (frame: Frame) => void,
    onAlive?: () => void,
  ): Promise<boolean> => {
    const response = await post(name, input, signal);
    if (response.statusCode !== 200) await readReply(response);
    response.setEncoding("utf8");
    // The server keeps a stream alive, so a silent one lost its other end without a word.
    response.setTimeout(silenceMs, () => response.destroy());
    let unread = "";
    try {
      for await (const chunk of response) {
        const parts = `${unread}${String(chunk)}`.split("\n\n");
        unread = parts.pop() ?? "";
        for (const part of parts) {
          if (signal.aborted) return false;
          onAlive?.();
          if (part.startsWith(":")) continue;
          const frame: Frame = JSON.parse(part.slice("data: ".length));
          if (!Array.isArray(frame) && "type" in frame && frame.type === "ended" && frame.reason === "closed")
            observe("stopped");
          onFrame(frame);
          if (isLastFrame(frame)) return true;
        }
      }
    } catch {
      // The connection was lost, which the caller handles like a stream that just stopped.
    }
    if (!signal.aborted) observe("lost");
    return false;
  };

  /** Starts a stream and returns its stop. Nothing is sent to the listener after a stop. */
  const stream = <Frame extends ClientPortFrame>(
    listener: (frame: Frame) => void,
    run: (signal: AbortSignal, emit: (frame: Frame) => void) => Promise<void>,
  ): (() => void) => {
    const stopped = new AbortController();
    const signal = AbortSignal.any([stopped.signal, closing.signal]);
    const emit = (frame: Frame): void => {
      if (signal.aborted) return;
      try {
        listener(frame);
      } catch {
        // As in the runtime, a listener that throws does not break the stream.
      }
    };
    // Stopping also ends a wait between two tries, by rejecting it.
    void run(signal, emit).catch(() => undefined);
    return () => stopped.abort();
  };

  /** Keeps the program alive: it still has to hear whether the server came back. Closing ends the wait. */
  const pause = async (milliseconds: number, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    await Promise.race([delay(milliseconds, undefined, { signal }), returned.promise]);
  };

  /**
   * Follows a numbered stream. One that breaks off resumes after the last number seen, so nothing is
   * lost. If the server stays away, the follower is told to read again and hears why from that read.
   */
  const follow = <Frame extends SessionFrame | SubAgentFrame>(
    name: ClientPortStream,
    inputAfter: (after: number | undefined) => readonly unknown[],
    listener: (frame: Frame | { readonly type: "reset" }) => void,
    after: number | undefined,
  ): (() => void) =>
    stream<Frame | { readonly type: "reset" }>(listener, async (signal, emit) => {
      let sequence = after;
      let failures = 0;
      do {
        // The read that follows a reset hears what is wrong, so the cause is not needed here.
        const finished = await readFrames<Frame>(
          name,
          inputAfter(sequence),
          signal,
          (frame) => {
            if (frame.type === "event") sequence = frame.sequence;
            emit(frame);
          },
          () => {
            failures = 0;
          },
        ).catch(() => false);
        if (finished) return;
        const wait = RESUME_DELAYS_MS[failures];
        if (wait === undefined) break;
        failures += 1;
        await pause(wait, signal);
      } while (sequence !== undefined);
      emit({ type: "reset" });
    });

  /** Follows a stream whose every frame is the whole state, so there is nothing to resume from. */
  const followWhole = <Frame extends ClientPortFrame>(
    name: ClientPortStream,
    input: readonly unknown[],
    listener: (frame: Frame) => void,
  ): (() => void) =>
    stream<Frame>(listener, async (signal, emit) => {
      for (let failures = 0; ; failures += 1) {
        await readFrames<Frame>(name, input, signal, (frame) => {
          failures = 0;
          emit(frame);
        }).catch((cause: unknown) => {
          // Asking this server again cannot help. The session's own follow tells the person.
          if (hasErrorCode(cause, "version-mismatch")) throw cause;
        });
        await pause(Math.min(250 * 2 ** failures, LONGEST_RETRY_MS), signal);
      }
    });

  const port: NoesisClientPort = {
    get handshake() {
      return handshake;
    },
    trustProject: async (directory) => {
      await request<[string], void>("trustProject")(directory);
      trusted.add(directory);
    },
    startTrail: request("startTrail"),
    listProjects: request("listProjects"),
    listTrailSummaries: request("listTrailSummaries"),
    getTrail: request("getTrail"),
    getTranscript: request("getTranscript"),
    resumeTrail: request("resumeTrail"),
    moveTrail: request("moveTrail"),
    deleteTrail: request("deleteTrail"),
    discardTrailIfEmpty: request("discardTrailIfEmpty"),
    forkTrail: request("forkTrail"),
    setTrailThinkingLevel: request("setTrailThinkingLevel"),
    compact: request("compact"),
    inspectContext: request("inspectContext"),
    interact: remote
      ? async (trailId, command, options) =>
          await request<Parameters<NoesisClientPort["interact"]>, InteractionDispatchResult>("interact")(
            trailId,
            await withFileBytes(command),
            options,
          )
      : request("interact"),
    holdQueue: (sessionId, listener) =>
      stream(listener, async (signal, emit) => {
        // The hold ends with its connection, so there is nothing to resume.
        const reason = await readFrames("holdQueue", [sessionId], signal, emit).then(
          (finished) => (finished ? undefined : unreachable().message),
          (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
        );
        if (reason !== undefined) emit({ type: "released", reason });
      }),
    inspectInteraction: request("inspectInteraction"),
    readSession: request("readSession"),
    followSession: (sessionId, listener, after) =>
      follow("followSession", (sequence) => [sessionId, sequence], listener, after),
    listRequests: request("listRequests"),
    followRequests: (listener, clientId) =>
      followWhole<readonly ClientRequest[]>("followRequests", [clientId], listener),
    answerRequest: request("answerRequest"),
    proposeReviewRule: request("proposeReviewRule"),
    readSubAgents: request("readSubAgents"),
    inspectSubAgent: request("inspectSubAgent"),
    getSubAgentTranscript: request("getSubAgentTranscript"),
    followSubAgents: (sessionId, listener, after) =>
      follow("followSubAgents", (sequence) => [sessionId, sequence], listener, after),
    readServerState: request("readServerState"),
    listTriggers: request("listTriggers"),
    listTriggerRuns: request("listTriggerRuns"),
    updateTrigger: request("updateTrigger"),
    checkTrigger: request("checkTrigger"),
    setTriggerEnabled: request("setTriggerEnabled"),
    runTrigger: request("runTrigger"),
    markTriggerRead: request("markTriggerRead"),
    pauseUnattended: request("pauseUnattended"),
    resumeUnattended: request("resumeUnattended"),
    followUnattended: (listener) => followWhole<UnattendedState>("followUnattended", [], listener),
    listSkills: request("listSkills"),
    inspectSkill: request("inspectSkill"),
    listPrograms: request("listPrograms"),
    inspectProgram: request("inspectProgram"),
    listExecutions: request("listExecutions"),
    inspectExecution: request("inspectExecution"),
    listModelRoutes: request("listModelRoutes"),
    refreshModelRoutes: request("refreshModelRoutes"),
    providerAuthStatus: request("providerAuthStatus"),
    disconnectProvider: request("disconnectProvider"),
    signIn: (target, listener) =>
      stream(listener, async (signal, emit) => {
        // The exchange ends with its connection, so there is nothing to resume.
        const finished = await readFrames("signIn", [target], signal, emit).catch(() => false);
        if (!finished) emit({ type: "settled", result: { status: "failed", error: unreachable().message } });
      }),
    cancelSignIn: request("cancelSignIn"),
    listLearningActivity: request("listLearningActivity"),
    inspectLearning: request("inspectLearning"),
    inspectLearningAudit: request("inspectLearningAudit"),
    reflect: request("reflect"),
    compareReflection: request("compareReflection"),
    manageCapability: request("manageCapability"),
    waitForLearningActivity: request("waitForLearningActivity"),
    listMcpServers: request("listMcpServers"),
    inspectMcpServer: request("inspectMcpServer"),
    mutateMcp: request("mutateMcp"),
    listIntegrations: request("listIntegrations"),
    changeIntegration: request("changeIntegration"),
    listSurfaces: request("listSurfaces"),
    setSurfaceOwner: request("setSurfaceOwner"),
    receiveFromSurface: request("receiveFromSurface"),
    // Each new connection gets the owner and the messages that wait again, so nothing is resumed.
    followSurface: (surface, listener) => followWhole<SurfaceFrame>("followSurface", [surface], listener),
    settleSurfaceMessage: request("settleSurfaceMessage"),
  };
  return Object.freeze({
    port: Object.freeze(port),
    followPresence: (listener: (presence: ServerPresence) => void) => {
      presenceListeners.add(listener);
      listener(presence);
      return () => void presenceListeners.delete(listener);
    },
    close: () => closing.abort(),
  });
}
