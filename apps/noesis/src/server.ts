import { once } from "node:events";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import {
  type ClientPortFrame,
  type ClientPortResult,
  hasErrorCode,
  INSTANCE_HEADER,
  isLastFrame,
  type NoesisClientPort,
  type ProtocolHandshake,
  type WireErrorCode,
  type WireReply,
} from "@noesis/protocol";
import { z } from "zod";
import { createServerRoutes, type ServerCall } from "./server-routes.ts";

/** Pasted images travel inside a request, and nothing else a client sends is near this size. */
const MAX_REQUEST_BYTES = 256 * 1024 * 1024;
/** A client that stopped reading is dropped here instead of filling memory. It can reconnect. */
const MAX_UNREAD_BYTES = 64 * 1024 * 1024;
/** The shortest limit an operating system puts on a socket path, which is macOS's. */
const MAX_SOCKET_PATH_BYTES = 103;
const CLOSE_GRACE_MS = 1_000;

export const serverSocketPath = (home: string): string => join(home, "run", "noesis.sock");

export interface ClientServer {
  /** Takes no new connections. Those that are open go on, so clients can hear how things end. */
  readonly stopAccepting: () => void;
  readonly close: () => Promise<void>;
}

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** Whether a program answers on this socket. A file left behind by a dead one refuses. */
async function isListening(socketPath: string): Promise<boolean> {
  const isSocket = await lstat(socketPath).then(
    (entry) => entry.isSocket(),
    () => false,
  );
  if (!isSocket) return false;
  return await new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      const code = "code" in error ? error.code : undefined;
      if (code === "ENOENT" || code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
  });
}

/** BOUNDARY: The body is any JSON. The route it is for checks it. */
async function readInput(incoming: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  incoming.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_REQUEST_BYTES) chunks.push(chunk);
  });
  await once(incoming, "end");
  if (size > MAX_REQUEST_BYTES) throw new Error("The request is too large.");
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Serves a client port on a Unix socket only this user can open. The caller holds the home's runtime
 * ownership, so whatever is at this path without a program answering on it is replaced.
 *
 * `log` gets the names of members that failed and never what was sent: an answer can be a secret.
 */
export async function listenForClients(
  port: NoesisClientPort,
  socketPath: string,
  log: (line: string) => void,
): Promise<ClientServer> {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES)
    throw new Error(`The path ${socketPath} is too long for a socket. Use a shorter --home.`);
  const directory = dirname(socketPath);
  await mkdir(directory, { recursive: true });
  await chmod(directory, 0o700);
  if (await isListening(socketPath)) throw new Error(`Another program is listening on ${socketPath}.`);
  await rm(socketPath, { force: true });

  const routes = new Map(Object.entries(createServerRoutes(port)));
  const openStreams = new Set<() => void>();

  const reply = (
    response: ServerResponse,
    status: number,
    body: WireReply<ClientPortResult | ProtocolHandshake>,
  ): void => {
    const payload = JSON.stringify(body);
    response.writeHead(status, { "content-type": "application/json" }).end(payload);
  };
  const refuse = (response: ServerResponse, status: number, code: WireErrorCode, message: string): void =>
    reply(response, status, { error: { code, message } });

  const sendStream = (
    response: ServerResponse,
    start: (send: (frame: ClientPortFrame) => void) => () => void,
  ): void => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    response.flushHeaders();
    const end = (): void => void response.end();
    const stop = start((frame) => {
      if (response.writableEnded || response.destroyed) return;
      response.write(`data: ${JSON.stringify(frame)}\n\n`);
      if (isLastFrame(frame)) end();
      else if (response.writableLength > MAX_UNREAD_BYTES) response.destroy();
    });
    openStreams.add(end);
    response.once("close", () => {
      openStreams.delete(end);
      stop();
    });
  };

  const handle = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const name = (incoming.url ?? "").slice(1);
    if (incoming.method === "GET" && name === "handshake")
      return reply(response, 200, { result: port.handshake });
    const route = incoming.method === "POST" ? routes.get(name) : undefined;
    if (!route)
      return refuse(response, 404, "unknown-route", `No route ${String(incoming.method)} /${name}.`);
    let call: ServerCall;
    try {
      const input = await readInput(incoming);
      // Checked before the call runs, so a client may repeat a refused one.
      const instance = incoming.headers[INSTANCE_HEADER];
      if (instance !== undefined && instance !== port.handshake.instanceId)
        return refuse(response, 409, "server-restarted", "The Noesis server was restarted.");
      call = route(input);
    } catch (cause) {
      const problem = cause instanceof z.ZodError ? z.prettifyError(cause) : errorMessage(cause);
      return refuse(response, 400, "invalid-request", `${name}: ${problem}`);
    }
    if (call.kind === "stream") {
      // The client may have left while its request was read.
      if (!response.destroyed) sendStream(response, call.start);
      return;
    }
    try {
      reply(response, 200, { result: await call.run() });
    } catch (cause) {
      if (hasErrorCode(cause, "not-found")) return refuse(response, 404, "not-found", errorMessage(cause));
      log(`${name} failed`);
      refuse(response, 500, "failed", errorMessage(cause));
    }
  };

  const server = createServer((incoming, response) => {
    // A client that leaves mid-answer is ordinary.
    response.on("error", () => undefined);
    handle(incoming, response).catch(() => {
      log(`${String(incoming.url)} broke off`);
      response.destroy();
    });
  });
  const closed = new Promise<void>((resolve) => {
    server.once("close", resolve);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      server.on("error", () => log("The socket reported an error"));
      resolve();
    });
  });
  await chmod(socketPath, 0o600);

  // Closing also removes the socket file.
  const stopAccepting = (): void => void (server.listening && server.close());
  return Object.freeze({
    stopAccepting,
    async close() {
      stopAccepting();
      for (const end of Array.from(openStreams)) end();
      const grace = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
      await closed;
      clearTimeout(grace);
    },
  });
}
