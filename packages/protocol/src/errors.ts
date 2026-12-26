/** What a program may do about a failure. The message is for a person. */
export type ClientPortErrorCode =
  /** The session does not exist, or no longer does. Asking again changes nothing. */
  | "not-found"
  /** The directory the session works in is gone. It can go on in another one. */
  | "directory-missing"
  /** The arguments do not have the right shape. */
  | "invalid-request"
  /** The runtime turned the call down or could not complete it. */
  | "failed"
  /** The server asks for a token, and this client has none or the wrong one. */
  | "unauthorized"
  /** Nothing answered. The server may come back. */
  | "unreachable"
  /** The server speaks another version of the protocol. */
  | "version-mismatch";

export const clientPortError = (message: string, code: ClientPortErrorCode): Error =>
  Object.assign(new Error(message), { code });

export const hasErrorCode = (cause: unknown, code: ClientPortErrorCode): boolean =>
  cause instanceof Error && "code" in cause && cause.code === code;
