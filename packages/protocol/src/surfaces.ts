/**
 * A surface is a program that the server starts and that reaches the user somewhere else, such as a
 * chat. It is an ordinary client. These are the few calls that only a surface makes.
 */

/** One surface that an installed global integration brings. */
export interface SurfaceSummary {
  /** The name of its integration. */
  readonly name: string;
  /** One line for the agent about what this place suits. */
  readonly description: string;
  /**
   * `running`: its program runs. `waiting`: it ended and is started again after a pause. `stopped`:
   * it is not started until its files, its settings, or its owner change, and `problem` says why.
   */
  readonly state: "running" | "waiting" | "stopped";
  /** Its program follows its queue now, so a message goes out at once. */
  readonly connected: boolean;
  /** The account on that platform that is the user, as only the user sets it. */
  readonly owner: string | null;
  readonly problem: string | null;
}

/** What somebody wrote to the surface. `conversation` and the ids are text of the surface's choosing. */
export interface SurfaceInbound {
  /** Where it was written: a chat, a thread, a topic. Messages out name the same. */
  readonly conversation: string;
  /** Names the message within its conversation, so that receiving it twice has one effect. */
  readonly messageId: string;
  /** The stable id of the account that wrote it. Only the owner's messages are taken. */
  readonly sender: string;
  readonly text: string;
  /** One of the `platformIds` of the message this one answers, when the platform says so. */
  readonly replyTo?: string;
}

export type SurfaceReceipt =
  | { readonly status: "accepted"; readonly sessionId: string }
  /** Nothing was stored. `no-owner`: the user has not said yet which account is theirs. */
  | { readonly status: "refused"; readonly reason: "no-owner" | "not-owner" };

/** One message that waits to be shown to the owner. */
export interface SurfaceOutbound {
  readonly messageId: string;
  readonly sessionId: string;
  /** Where to show it. Without one the surface chooses, by default a new thread with the owner. */
  readonly conversation?: string;
  readonly text: string;
  /**
   * The action that this message asks the owner to approve or deny, in the words of `text`. The
   * surface adds the two choices and answers the request with what the owner picked.
   */
  readonly requestId?: string;
  readonly createdAt: string;
}

export type SurfaceFrame =
  /** First, and again whenever it changes. Without an owner nothing is received or sent. */
  | { readonly type: "owner"; readonly owner: string | null }
  /** Those that wait come first, oldest first, and then each new one. */
  | { readonly type: "message"; readonly message: SurfaceOutbound };

export type SurfaceSettlement =
  /**
   * `platformIds` names every part that was shown there, at least one, because a long text is shown as
   * several messages. An answer to any of them finds its session.
   */
  | {
      readonly status: "delivered";
      readonly conversation: string;
      readonly platformIds: readonly string[];
    }
  /** The platform refused it for good. It is not sent again. */
  | { readonly status: "failed"; readonly error: string };

/** A surface that cannot work as it is installed ends with this, and is not started again as it is. */
export const SURFACE_UNUSABLE_EXIT_CODE = 78;
/** What the server puts in the environment of a surface's program. */
export const SURFACE_ENVIRONMENT = Object.freeze({
  socket: "NOESIS_SOCKET",
  name: "NOESIS_SURFACE",
  /** The settings of its integration as one JSON object. */
  settings: "NOESIS_SURFACE_SETTINGS",
});
