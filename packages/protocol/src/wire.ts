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
  /** The listeners it was told to use instead of the configured ones, so that a restart keeps them. */
  readonly startedWith?: ServerListeners;
  /** What protects the home's credential files, as the server holds their key now. */
  readonly secrets?: SecretsProtection;
}

/** What a server says when it is told to stop, once nothing more keeps it. One that is older says less. */
export interface ServerStopping extends ServerStatus {
  /** How many turns and subagent tasks go on when it starts again. */
  readonly continues?: number;
}

/** What protects the credential files of a home, in words for the user. */
export interface SecretsProtection {
  readonly sentence: string;
  /** Why the key cannot be read now, and what to do. */
  readonly problem?: string;
}

/**
 * What `POST /server/secrets` asks of the server. Only its Unix socket takes it, so a secret never
 * travels to it from another device.
 */
export type ServerSecretsRequest =
  | { readonly op: "status" | "list" | "export" }
  | { readonly op: "set"; readonly name: string; readonly value: string }
  | { readonly op: "remove"; readonly name: string };

export interface ServerSecretsReply {
  readonly protection?: SecretsProtection;
  /** The kept names, with the variable of the server's environment that replaces one. */
  readonly secrets?: readonly { readonly name: string; readonly overriddenBy?: string }[];
  /** The key, for `noesis secrets key export` only. */
  readonly key?: string;
}

/** `HOST:PORT` or `off` for each kind of listener. */
export interface ServerListeners {
  readonly listen?: string;
  readonly allowAnyAddress?: boolean;
  readonly webhooks?: string;
}

/** The process behind a port, as far as it is a server. */
export interface ServerProcess extends ServerStatus {
  readonly socket: string;
  readonly log: string;
}

/** What a server does now. */
export interface ServerState {
  readonly home: string;
  readonly process: ServerProcess;
  /** Terminals and other programs that follow it. */
  readonly clients: number;
  /** Sessions in memory. */
  readonly sessions: number;
  readonly running: readonly {
    readonly sessionId: string;
    readonly title: string;
    /** `agent` for a turn that another agent's message started. */
    readonly startedBy: "person" | "trigger" | "agent";
    readonly trigger?: string;
    readonly since: string;
  }[];
  /** Tasks of subagents that have not ended. A server that is older does not say. */
  readonly agentTasks?: number;
  /** Programs that go on by themselves and are not over. A server that is older does not say. */
  readonly programs?: readonly {
    readonly runId: string;
    readonly program: string;
    readonly sessionId: string;
    /** `stopped`: a phase failed, and it goes on only when somebody resumes it. */
    readonly state: "running" | "ready" | "waiting" | "stopped";
    readonly until?: string;
    readonly signal?: string;
    readonly since: string;
  }[];
  /** Runs of triggers that wait for their turn. */
  readonly queued: number;
  /** How many such runs may work at the same time. A server that is older does not say. */
  readonly maxConcurrent?: number;
  readonly paused?: { readonly reason: string; readonly at: string };
  /** What work that nobody started by hand spent in the last hour. */
  readonly spending: {
    readonly dollars: number;
    /** Only of models without a known price. */
    readonly tokens: number;
  };
  /** Actions that wait for the user. */
  readonly approvals: number;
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
