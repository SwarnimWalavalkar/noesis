import type { ClientPortErrorCode } from "./errors.ts";
import type { ClientPortFrame } from "./port.ts";

/**
 * Every call names the instance the client shook hands with. A server that is another instance
 * answers `server-restarted` before it does anything, so the client can shake hands again and repeat
 * the call.
 */
export const INSTANCE_HEADER = "noesis-instance";

/** The server says something at least this often on an open stream, so silence means a lost connection. */
export const KEEP_ALIVE_MS = 15_000;

/**
 * The most attachment bytes one message may carry to a server on another device. There they travel in
 * the request, while a client on the same machine only names the file.
 */
export const MAX_REMOTE_ATTACHMENT_BYTES = 32 * 1024 * 1024;

/** What `GET /server` tells a program on the same machine, whatever protocol version it speaks. */
export interface ServerStatus {
  readonly pid: number;
  /** The Noesis release it runs. */
  readonly version: string;
  readonly startedAt: string;
  /** Where clients on other devices reach it, when it listens for them. */
  readonly url?: string;
  /** Where webhooks arrive, when it listens for them. */
  readonly webhooksUrl?: string;
}

/**
 * How the client port travels over HTTP. `GET /handshake` returns the handshake. Every other member
 * is `POST /<member>` with its arguments as a JSON array, without the trailing ones left out.
 *
 * A request gets one `WireReply`. A stream gets `text/event-stream`, one JSON frame per `data:`
 * line, and the response ends after a last frame. A comment line in between only says the server is
 * still there. A client stops a stream by closing it.
 *
 * A server that listens on the network takes the same calls with an `Authorization: Bearer` token.
 */
export type WireReply<Result> =
  /** A call that returned nothing has no `result`. */
  { readonly result: Result } | { readonly error: WireError };

export interface WireError {
  readonly code: WireErrorCode;
  readonly message: string;
}

export type WireErrorCode =
  | Extract<
      ClientPortErrorCode,
      "not-found" | "directory-missing" | "invalid-request" | "unauthorized" | "failed"
    >
  | "unknown-route"
  | "server-restarted";

/** Whether a stream has nothing more to say after this frame. */
export const isLastFrame = (frame: ClientPortFrame): boolean =>
  "type" in frame &&
  (frame.type === "reset" || frame.type === "ended" || frame.type === "settled" || frame.type === "released");
