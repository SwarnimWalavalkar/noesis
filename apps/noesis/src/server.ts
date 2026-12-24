import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, isIP, isIPv6 } from "node:net";
import { dirname, join } from "node:path";
import {
  type ClientPortFrame,
  type ClientPortResult,
  hasErrorCode,
  INSTANCE_HEADER,
  isLastFrame,
  KEEP_ALIVE_MS,
  MAX_REMOTE_ATTACHMENT_BYTES,
  type NoesisClientPort,
  type ProtocolHandshake,
  type ServerSecretsReply,
  type ServerSecretsRequest,
  type ServerStatus,
  type ServerStopping,
  type WireErrorCode,
  type WireReply,
} from "@noesis/protocol";
import { z } from "zod";
import { remotePort } from "./remote-port.ts";
import { createServerRoutes, type ServerCall } from "./server-routes.ts";

/** Pasted images travel inside a request, and nothing else a client sends is near this size. */
const MAX_REQUEST_BYTES = 256 * 1024 * 1024;
/** Attachments as base64, with room for the message around them. */
const MAX_REMOTE_REQUEST_BYTES = Math.ceil(MAX_REMOTE_ATTACHMENT_BYTES / 3) * 4 + 4 * 1024 * 1024;
/** A client that stopped reading is dropped here instead of filling memory. It can reconnect. */
const MAX_UNREAD_BYTES = 64 * 1024 * 1024;
/** The shortest limit an operating system puts on a socket path, which is macOS's. */
const MAX_SOCKET_PATH_BYTES = 103;
const CLOSE_GRACE_MS = 1_000;

export const serverSocketPath = (home: string): string => join(home, "run", "noesis.sock");

/** What a program on this machine may ask of the server itself, besides the port. */
export interface ServerControl {
  readonly status: () => ServerStatus;
  /** Resolves once nothing keeps the server any more, to how many turns and agents go on at the next start. */
  readonly stop: (options: { readonly now: boolean }) => Promise<number>;
  readonly secrets?: (request: ServerSecretsRequest) => Promise<ServerSecretsReply>;
}

/** BOUNDARY: What `POST /server/stop` was sent. */
const StopRequestSchema = z.object({ now: z.boolean().catch(false) }).catch({ now: false });

/** BOUNDARY: What `POST /server/secrets` was sent. */
const SecretsRequestSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.enum(["status", "list", "export"]) }),
  z.strictObject({ op: z.literal("set"), name: z.string().min(1), value: z.string().min(1) }),
  z.strictObject({ op: z.literal("remove"), name: z.string().min(1) }),
]);

export interface NetworkAddress {
  /** As the user gave it. Clients may use this name or the address it stands for. */
  readonly host: string;
  readonly address: string;
  readonly port: number;
  readonly token: string;
}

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
async function readInput(incoming: IncomingMessage, maxBytes: number): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  incoming.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(chunk);
  });
  await once(incoming, "end");
  if (size > maxBytes) throw new Error("The request is too large.");
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Makes an HTTP server listen, and gives back how to end it. `onClose` ends what would hold it open. */
export async function startListening(
  server: Server,
  listen: (listening: () => void) => void,
  log: (line: string) => void,
  onClose: () => void = () => undefined,
): Promise<ClientServer> {
  const closed = new Promise<void>((resolve) => {
    server.once("close", resolve);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    listen(() => {
      server.off("error", reject);
      server.on("error", () => log("A listener reported an error"));
      resolve();
    });
  });
  // Closing also removes the file of a Unix socket.
  const stopAccepting = (): void => void (server.listening && server.close());
  return Object.freeze({
    stopAccepting,
    async close() {
      stopAccepting();
      onClose();
      const grace = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
      await closed;
      clearTimeout(grace);
    },
  });
}

interface Refusal {
  readonly status: number;
  readonly code: WireErrorCode;
  readonly message: string;
}

interface ListenerOptions {
  readonly log: (line: string) => void;
  readonly listen: (server: Server, listening: () => void) => void;
  readonly maxRequestBytes: number;
  /** Looks at a request's headers before anything else is done with it. */
  readonly refuses?: (incoming: IncomingMessage) => Refusal | undefined;
  readonly control?: ServerControl | undefined;
}

/**
 * Serves a client port over HTTP.
 *
 * `log` gets the names of members that failed and never what was sent: an answer can be a secret.
 */
async function serveClients(port: NoesisClientPort, options: ListenerOptions): Promise<ClientServer> {
  const { log, control } = options;
  const routes = new Map(Object.entries(createServerRoutes(port)));
  const openStreams = new Set<() => void>();

  const reply = (
    response: ServerResponse,
    status: number,
    body: WireReply<
      ClientPortResult | ProtocolHandshake | ServerStatus | ServerStopping | ServerSecretsReply
    >,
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
    const keepAlive = setInterval(() => {
      if (!response.writableEnded) response.write(": still here\n\n");
    }, KEEP_ALIVE_MS);
    openStreams.add(end);
    response.once("close", () => {
      clearInterval(keepAlive);
      openStreams.delete(end);
      stop();
    });
  };

  const handle = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const refusal = options.refuses?.(incoming);
    if (refusal) {
      // Its body is not read, so the connection cannot be used again.
      response.setHeader("connection", "close");
      return refuse(response, refusal.status, refusal.code, refusal.message);
    }
    const name = (incoming.url ?? "").slice(1);
    if (incoming.method === "GET" && name === "handshake")
      return reply(response, 200, { result: port.handshake });
    if (control && incoming.method === "GET" && name === "server")
      return reply(response, 200, { result: control.status() });
    if (control && incoming.method === "POST" && name === "server/stop") {
      // A program from before this release sends no body.
      const { now } = StopRequestSchema.parse(await readInput(incoming, 1024).catch(() => undefined));
      const continues = await control.stop({ now });
      const stopping: ServerStopping = { ...control.status(), continues };
      return reply(response, 200, { result: stopping });
    }
    if (control?.secrets && incoming.method === "POST" && name === "server/secrets") {
      let request: ServerSecretsRequest;
      try {
        request = SecretsRequestSchema.parse(await readInput(incoming, 64 * 1024));
      } catch {
        // What was sent may hold a secret, so it is not quoted.
        return refuse(response, 400, "invalid-request", "server/secrets: the request is not valid.");
      }
      try {
        return reply(response, 200, { result: await control.secrets(request) });
      } catch (cause) {
        log("server/secrets failed");
        return refuse(response, 500, "failed", errorMessage(cause));
      }
    }
    const route = incoming.method === "POST" ? routes.get(name) : undefined;
    if (!route)
      return refuse(response, 404, "unknown-route", `No route ${String(incoming.method)} /${name}.`);
    let call: ServerCall;
    try {
      const input = await readInput(incoming, options.maxRequestBytes);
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
      if (hasErrorCode(cause, "directory-missing"))
        return refuse(response, 410, "directory-missing", errorMessage(cause));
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
  return await startListening(
    server,
    (listening) => options.listen(server, listening),
    log,
    () => {
      for (const end of Array.from(openStreams)) end();
    },
  );
}

/**
 * Serves a client port on a Unix socket only this user can open. The caller holds the home's runtime
 * ownership, so whatever is at this path without a program answering on it is replaced.
 */
export async function listenForClients(
  port: NoesisClientPort,
  socketPath: string,
  log: (line: string) => void,
  control?: ServerControl,
): Promise<ClientServer> {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES)
    throw new Error(`The path ${socketPath} is too long for a socket. Use a shorter --home.`);
  const directory = dirname(socketPath);
  await mkdir(directory, { recursive: true });
  await chmod(directory, 0o700);
  if (await isListening(socketPath)) throw new Error(`Another program is listening on ${socketPath}.`);
  await rm(socketPath, { force: true });
  const server = await serveClients(port, {
    log,
    control,
    maxRequestBytes: MAX_REQUEST_BYTES,
    listen: (http, listening) => void http.listen(socketPath, listening),
  });
  await chmod(socketPath, 0o600);
  return server;
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
/** How a `Host` header names this place, with the default port left out as clients do. */
export const authority = (host: string, port: number | string): string | undefined => {
  const url = `http://${isIPv6(host) ? `[${host}]` : host}:${String(port)}`;
  return URL.canParse(url) ? new URL(url).host : undefined;
};

/**
 * Serves clients on other devices. Any device on the tailnet can reach the port, so every request
 * needs the token. So can any web page open on one of them: browsers send `Origin` with such a
 * request, and a name that was pointed at this address shows up in `Host`, so both are refused.
 */
export async function listenForDevices(
  port: NoesisClientPort,
  network: NetworkAddress,
  log: (line: string) => void,
): Promise<ClientServer & { readonly url: string }> {
  const expected = digest(`Bearer ${network.token}`);
  const hosts = new Set<string | undefined>();
  let bound = network.port;
  const everyAddress = ["0.0.0.0", "::"].includes(network.address);
  const isOurs = (host: string): boolean => {
    const url = URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined;
    if (!url) return false;
    // Listening everywhere, any address may be ours, but a name somebody pointed here is not.
    const address = url.hostname.replace(/^\[|\]$/gu, "");
    return hosts.has(url.host) || (everyAddress && isIP(address) !== 0);
  };
  const server = await serveClients(remotePort(port), {
    log,
    maxRequestBytes: MAX_REMOTE_REQUEST_BYTES,
    listen: (http, listening) => {
      // A device that left without a word is noticed, so what it was holding is let go.
      http.on("connection", (socket) => socket.setKeepAlive(true, KEEP_ALIVE_MS));
      http.listen(network.port, network.address, () => {
        const listened = http.address();
        if (listened !== null && typeof listened === "object") bound = listened.port;
        for (const host of [network.host, network.address]) hosts.add(authority(host, bound));
        listening();
      });
    },
    refuses({ headers }) {
      const forbidden = (message: string) => ({ status: 403, code: "failed" as const, message });
      if (headers.origin !== undefined) return forbidden("This is for Noesis itself, not for web pages.");
      if (!isOurs(headers.host ?? ""))
        return forbidden("Use the address this server was started with, as `noesis server status` shows it.");
      return timingSafeEqual(digest(headers.authorization ?? ""), expected)
        ? undefined
        : {
            status: 401,
            code: "unauthorized",
            message: "The Noesis server doesn't accept this token.",
          };
    },
  });
  return Object.freeze({ ...server, url: `http://${authority(network.host, bound) ?? ""}` });
}
