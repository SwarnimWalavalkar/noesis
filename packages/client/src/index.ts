import { statSync } from "node:fs";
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
  isLastFrame,
  type NoesisClientPort,
  PROTOCOL_VERSION,
  type ProtocolHandshake,
  type SessionFrame,
  type SubAgentFrame,
  type WireReply,
} from "@noesis/protocol";

/** How long to wait before each try to pick up a stream that broke off. */
const RESUME_DELAYS_MS = [0, 250, 1_000];
const LONGEST_RETRY_MS = 10_000;
/** A handshake does no work, so a server this slow to answer one is stuck. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

export interface NoesisConnection {
  readonly port: NoesisClientPort;
  /** Stops every stream and drops every waiting request. The server goes on. */
  readonly close: () => void;
}

const unreachable = (): Error =>
  clientPortError("The Noesis server isn't answering. Start it again with `noesis serve`.", "unreachable");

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

/**
 * Attaches to the Noesis server on a Unix socket. Resolves to undefined when none is running, and
 * rejects when the one that answers speaks another version of the protocol.
 *
 * The connection outlives a restart of the server. The first call the new server sees is refused,
 * which makes this client shake hands again before it repeats the call.
 */
export async function connectToServer(socketPath: string): Promise<NoesisConnection | undefined> {
  // Asked first because Node throws, outside any promise, for a path too long to be a socket.
  if (!statSync(socketPath, { throwIfNoEntry: false })?.isSocket()) return undefined;
  const closing = new AbortController();

  const send = async (
    method: string,
    name: string,
    signal: AbortSignal,
    body?: string,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<IncomingMessage> =>
    await new Promise((resolve, reject) => {
      // Without an agent each call has its own connection, and none is reused as the server closes it.
      const outgoing = openRequest({ socketPath, method, path: `/${name}`, agent: false, signal, headers });
      outgoing.once("response", resolve);
      outgoing.on("error", reject);
      outgoing.end(body);
    });

  /** Resolves to undefined when nobody listens. */
  const shakeHands = async (): Promise<ProtocolHandshake | undefined> => {
    const timeout = AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS);
    const explain = (cause: unknown): never => {
      if (timeout.aborted)
        throw clientPortError(
          `The Noesis server on ${socketPath} took the connection but didn't answer within ${String(HANDSHAKE_TIMEOUT_MS / 1_000)} seconds. Stop that process and start it again with \`noesis serve\`.`,
          "unreachable",
        );
      throw cause;
    };
    const response = await send("GET", "handshake", AbortSignal.any([timeout, closing.signal])).catch(
      (cause: unknown) => {
        if (nobodyListens(cause)) return undefined;
        return explain(unreachable());
      },
    );
    if (!response) return undefined;
    const handshake = await readReply<ProtocolHandshake>(response).catch(explain);
    if (handshake.protocolVersion !== PROTOCOL_VERSION)
      throw clientPortError(
        `The running Noesis server uses protocol version ${String(handshake.protocolVersion)} and this program uses ${String(PROTOCOL_VERSION)}. Stop the server and start it again with the version of Noesis you want.`,
        "version-mismatch",
      );
    return Object.freeze(handshake);
  };

  const first = await shakeHands();
  if (!first) return undefined;
  let handshake = first;
  /** What this client was told to trust. A server forgets it when it stops. */
  const trusted = new Set<string>();

  const call = async (
    name: ClientPortRequest | ClientPortStream,
    body: string,
    signal: AbortSignal,
    instanceId: string,
  ): Promise<IncomingMessage> =>
    await send("POST", name, signal, body, { [INSTANCE_HEADER]: instanceId }).catch(() => {
      throw unreachable();
    });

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
  ): Promise<boolean> => {
    const response = await post(name, input, signal);
    if (response.statusCode !== 200) await readReply(response);
    response.setEncoding("utf8");
    let unread = "";
    try {
      for await (const chunk of response) {
        const parts = `${unread}${String(chunk)}`.split("\n\n");
        unread = parts.pop() ?? "";
        for (const part of parts) {
          if (signal.aborted) return false;
          const frame: Frame = JSON.parse(part.slice("data: ".length));
          onFrame(frame);
          if (isLastFrame(frame)) return true;
        }
      }
    } catch {
      // The connection was lost, which the caller handles like a stream that just stopped.
    }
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

  const pause = async (milliseconds: number, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    await delay(milliseconds, undefined, { signal, ref: false });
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
        const finished = await readFrames<Frame>(name, inputAfter(sequence), signal, (frame) => {
          failures = 0;
          if (frame.type === "event") sequence = frame.sequence;
          emit(frame);
        }).catch(() => false);
        if (finished) return;
        const wait = RESUME_DELAYS_MS[failures];
        if (wait === undefined) break;
        failures += 1;
        await pause(wait, signal);
      } while (sequence !== undefined);
      emit({ type: "reset" });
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
    listTrailSummaries: request("listTrailSummaries"),
    getTrail: request("getTrail"),
    getTranscript: request("getTranscript"),
    resumeTrail: request("resumeTrail"),
    deleteTrail: request("deleteTrail"),
    discardTrailIfEmpty: request("discardTrailIfEmpty"),
    forkTrail: request("forkTrail"),
    setTrailThinkingLevel: request("setTrailThinkingLevel"),
    compact: request("compact"),
    inspectContext: request("inspectContext"),
    interact: request("interact"),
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
      stream(listener, async (signal, emit) => {
        // Every connection starts with the whole list, so there is nothing to resume from.
        for (let failures = 0; ; failures += 1) {
          await readFrames<readonly ClientRequest[]>("followRequests", [clientId], signal, (pending) => {
            failures = 0;
            emit(pending);
          }).catch((cause: unknown) => {
            // Asking this server again cannot help. The session's own follow tells the person.
            if (hasErrorCode(cause, "version-mismatch")) throw cause;
          });
          await pause(Math.min(250 * 2 ** failures, LONGEST_RETRY_MS), signal);
        }
      }),
    answerRequest: request("answerRequest"),
    readSubAgents: request("readSubAgents"),
    inspectSubAgent: request("inspectSubAgent"),
    getSubAgentTranscript: request("getSubAgentTranscript"),
    followSubAgents: (sessionId, listener, after) =>
      follow("followSubAgents", (sequence) => [sessionId, sequence], listener, after),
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
    manageCapability: request("manageCapability"),
    waitForLearningActivity: request("waitForLearningActivity"),
    listMcpServers: request("listMcpServers"),
    inspectMcpServer: request("inspectMcpServer"),
    mutateMcp: request("mutateMcp"),
  };
  return Object.freeze({ port: Object.freeze(port), close: () => closing.abort() });
}
