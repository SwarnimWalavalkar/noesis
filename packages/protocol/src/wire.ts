import type { ClientPortFrame } from "./port.ts";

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
  /** The body is not JSON, or an argument does not have the right shape. */
  | "invalid-request"
  | "unknown-route"
  /** The runtime turned the call down or could not complete it. The message is for a person. */
  | "failed";

/** Whether a stream has nothing more to say after this frame. */
export const isLastFrame = (frame: ClientPortFrame): boolean =>
  "type" in frame && (frame.type === "reset" || frame.type === "ended" || frame.type === "settled");
