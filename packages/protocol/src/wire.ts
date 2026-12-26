import type { ClientPortErrorCode } from "./errors.ts";
import type { ClientPortFrame } from "./port.ts";

/**
 * Every call names the instance the client shook hands with. A server that is another instance
 * answers `server-restarted` before it does anything, so the client can shake hands again and repeat
 * the call.
 */
export const INSTANCE_HEADER = "noesis-instance";

/**
 * How the client port travels over HTTP. `GET /handshake` returns the handshake. Every other member
 * is `POST /<member>` with its arguments as a JSON array, without the trailing ones left out.
 *
 * A request gets one `WireReply`. A stream gets `text/event-stream`, one JSON frame per `data:`
 * line, and the response ends after a last frame. A client stops a stream by closing it.
 */
export type WireReply<Result> =
  /** A call that returned nothing has no `result`. */
  { readonly result: Result } | { readonly error: WireError };

export interface WireError {
  readonly code: WireErrorCode;
  readonly message: string;
}

export type WireErrorCode =
  | Extract<ClientPortErrorCode, "not-found" | "invalid-request" | "failed">
  | "unknown-route"
  | "server-restarted";

/** Whether a stream has nothing more to say after this frame. */
export const isLastFrame = (frame: ClientPortFrame): boolean =>
  "type" in frame &&
  (frame.type === "reset" || frame.type === "ended" || frame.type === "settled" || frame.type === "released");
