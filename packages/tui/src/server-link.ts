import { hasErrorCode } from "@noesis/protocol";
import { errorMessage } from "./retry.ts";

/** How the server is: it answers, it said that it stops, or it went away without a word. */
export type ServerPresence = "connected" | "stopped" | "lost";

/** The server behind a TUI that runs in another process, and how that TUI gets one back. */
export interface TuiServer {
  /** Says how the server is now, and again after every change, until the returned function is called. */
  readonly followPresence: (listener: (presence: ServerPresence) => void) => () => void;
  /**
   * Finds the server of this home, or starts one as the launch did. Left out when this terminal may
   * not start it, because it runs on another device.
   */
  readonly start?: () => Promise<void>;
}

/** A server that keeps going away right after its start is not started again without being asked. */
const UNASKED_START_INTERVAL_MS = 30_000;

export interface ServerLink {
  readonly isGone: () => boolean;
  /**
   * Settles once there is a server to ask. Undefined when there is nothing to wait for: the server is
   * there, or this terminal may not start it and the request itself says what is wrong.
   */
  readonly ready: () => Promise<void> | undefined;
  readonly canStart: () => boolean;
  readonly dispose: () => void;
}

/**
 * Watches the server and starts it again. One that went away without a word comes back by itself. One
 * that was told to stop comes back with the next message, or `noesis server stop` could never win
 * against an open terminal.
 */
export function createServerLink(options: {
  readonly server: TuiServer | undefined;
  /** What the status line says while there is no server, or undefined when there is one. */
  readonly show: (text: string | undefined) => void;
  /** Reads the visible session again and follows it. */
  readonly attach: () => Promise<void>;
  readonly report: (text: string) => void;
}): ServerLink {
  const { server } = options;
  let presence: ServerPresence = "connected";
  let starting: Promise<void> | undefined;
  let startedUnaskedAt = Number.NEGATIVE_INFINITY;
  let disposed = false;

  const describe = (): string | undefined => {
    if (presence === "connected") return undefined;
    if (starting) return "starting it again…";
    if (!server?.start)
      return presence === "stopped"
        ? "it stopped, waiting for it to come back"
        : "it isn't answering, trying again";
    return presence === "stopped"
      ? "it stopped, your next message starts it again"
      : "it isn't answering, your next message starts it again";
  };
  const show = (): void => {
    if (!disposed) options.show(describe());
  };
  const startAgain = (start: () => Promise<void>): Promise<void> => {
    starting ??= (async () => {
      await start();
      if (!disposed) await options.attach();
    })().finally(() => {
      starting = undefined;
      show();
    });
    show();
    return starting;
  };

  const stopFollowing = server?.followPresence((next) => {
    if (disposed || next === presence) return;
    presence = next;
    const now = Date.now();
    if (next === "lost" && server.start && !starting && now - startedUnaskedAt > UNASKED_START_INTERVAL_MS) {
      startedUnaskedAt = now;
      startAgain(server.start).catch((cause: unknown) => {
        if (!disposed) options.report(`Can't start Noesis again. ${errorMessage(cause)}`);
      });
      return;
    }
    show();
    // Another terminal started it. A start of this terminal attaches by itself.
    if (next === "connected" && !starting) void options.attach();
  });

  return {
    isGone: () => presence !== "connected",
    canStart: () => server?.start !== undefined,
    ready: () => (presence !== "connected" && server?.start ? startAgain(server.start) : starting),
    dispose: () => {
      disposed = true;
      stopFollowing?.();
    },
  };
}

/** Whether a request may have been lost on the way, so that only the same request may be sent again. */
export const wasUnanswered = (cause: unknown): boolean => hasErrorCode(cause, "unreachable");
