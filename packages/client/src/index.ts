import { existsSync } from "node:fs";
import { type IncomingMessage, request as openRequest } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ClientPortFrame,
  type ClientPortRequest,
  type ClientRequest,
  type ClientPortStream,
  isLastFrame,
  type NoesisClientPort,
  PROTOCOL_VERSION,
  type ProtocolHandshake,
  type SessionFrame,
  type SubAgentFrame,
  type WireErrorCode,
  type WireReply,
} from "@noesis/protocol";

/** How long to wait before each try to pick up a stream that broke off. */
const RESUME_DELAYS_MS = [0, 250, 1_000];
const LONGEST_RETRY_MS = 10_000;

export interface NoesisConnection {
  readonly port: NoesisClientPort;
  /** Stops every stream and drops every waiting request. The server goes on. */
  readonly close: () => void;
}

/** Every failure is an ordinary error with a message for a person. The code is for a program. */
const clientError = (message: string, code: WireErrorCode | "unreachable" | "version-mismatch"): Error =>
  Object.assign(new Error(message), { code });

const unreachable = (): Error =>
  clientError("The Noesis server isn't answering. Start it again with `noesis serve`.", "unreachable");

/** There is no socket, or the program that made it is gone. */
const nobodyListens = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ECONNREFUSED");

/** Reads a reply. A server of the same protocol version sends results of the right shape. */
async function readReply<Result>(response: IncomingMessage): Promise<Result> {
  const body = await text(response).catch(() => {
    throw unreachable();
  });
  const reply: WireReply<Result> = JSON.parse(body);
  if ("error" in reply) throw clientError(reply.error.message, reply.error.code);
  return reply.result;
}

/**
 * Attaches to the Noesis server on a Unix socket. Resolves to undefined when none is running, and
 * rejects when the one that answers speaks another version of the protocol.
 */
export async function connectToServer(socketPath: string): Promise<NoesisConnection | undefined> {
  // Asked first because Node throws, outside any promise, for a path too long to be a socket.
  if (!existsSync(socketPath)) return undefined;
  const closing = new AbortController();

  const send = async (
    method: string,
    name: string,
    signal: AbortSignal,
    body?: string,
  ): Promise<IncomingMessage> =>
    await new Promise((resolve, reject) => {
      // Without an agent each call has its own connection, and none is reused as the server closes it.
      const outgoing = openRequest({ socketPath, method, path: `/${name}`, agent: false, signal });
      outgoing.once("response", resolve);
      outgoing.on("error", reject);
      outgoing.end(body);
    });

  const post = async (
    name: ClientPortRequest | ClientPortStream,
    input: readonly unknown[],
    signal: AbortSignal,
  ): Promise<IncomingMessage> => {
    const given = input.slice(0, input.findLastIndex((argument) => argument !== undefined) + 1);
    return await send("POST", name, signal, JSON.stringify(given)).catch(() => {
      throw unreachable();
    });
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

  const response = await send("GET", "handshake", closing.signal).catch((cause: unknown) => {
    if (nobodyListens(cause)) return undefined;
    throw unreachable();
  });
  if (!response) return undefined;
  const handshake = await readReply<ProtocolHandshake>(response);
  if (handshake.protocolVersion !== PROTOCOL_VERSION)
    throw clientError(
      `The running Noesis server uses protocol version ${String(handshake.protocolVersion)} and this program uses ${String(PROTOCOL_VERSION)}. Stop the server and start it again with the version of Noesis you want.`,
      "version-mismatch",
    );

  const port: NoesisClientPort = {
    handshake: Object.freeze(handshake),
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
          }).catch(() => false);
          await pause(Math.min(250 * 2 ** failures, LONGEST_RETRY_MS), signal);
        }
      }),
    answerRequest: request("answerRequest"),
    readSubAgents: request("readSubAgents"),
    inspectSubAgent: request("inspectSubAgent"),
    getSubAgentTranscript: request("getSubAgentTranscript"),
    followSubAgents: (listener, after) =>
      follow("followSubAgents", (sequence) => [sequence], listener, after),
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
