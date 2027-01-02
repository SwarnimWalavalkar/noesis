import { isNumber } from "./json.ts";

/** One of the two choices under a message that asks for approval. */
export interface SurfaceButton {
  readonly label: string;
  /** What a click on it gives back. The kit made it at random, and it says nothing by itself. */
  readonly token: string;
  readonly kind: "approve" | "deny";
}

/** What somebody wrote to the bot. The kit decides whether it is taken. */
export interface PlatformMessage {
  /** The chat, thread, or topic it was written in, in the platform's own form. */
  readonly conversation: string;
  /** Names the message within its conversation. */
  readonly messageId: string;
  /** The stable id of the account that wrote it. */
  readonly sender: string;
  /** The sender's own words. Empty when there are none. */
  readonly text: string;
  /** Text of somebody else that the sender forwarded or quoted. The agent gets it marked as that. */
  readonly others?: string | undefined;
  /** The platform's id of the message this one answers. */
  readonly replyTo?: string | undefined;
  /** One line for the sender about a part that was not taken, such as an attached file. */
  readonly leftOut?: string | undefined;
}

/** A click on a button that `post` showed. */
export interface PlatformClick {
  readonly sender: string;
  readonly token: string;
  /** Where the message with the button is. */
  readonly conversation: string;
  readonly platformId: string;
}

export interface PlatformHandlers {
  readonly message: (message: PlatformMessage) => Promise<void>;
  /** Resolves to one short line for the person who clicked. */
  readonly click: (click: PlatformClick) => Promise<string>;
}

/** How one message is posted. */
export interface PostOptions {
  /** The two choices to show under the text. */
  readonly buttons?: readonly SurfaceButton[] | undefined;
  /**
   * The text is shown exactly as it is, and nothing in it is read as Markdown or any other markup.
   * The kit asks for this whenever a message is about an action that waits for approval.
   */
  readonly literal?: boolean | undefined;
}

/**
 * What the kit needs from one chat platform. A call that fails throws a `surfaceError` that is `permanent` when
 * trying again cannot help and `temporary` when it can. The kit tries anything else again too.
 */
export interface SurfacePlatform {
  /** The most characters one posted message may have. The kit splits longer text. */
  readonly maxLength: number;
  /** The same for literal text, when making text literal can make it longer. By default `maxLength`. */
  readonly maxLiteralLength?: number;
  /**
   * Receives until the signal says stop, and resolves then. It hands over one message or click at a
   * time and waits for the handler. It leaves out what is not a direct chat with one person.
   */
  readonly receive: (handlers: PlatformHandlers, signal: AbortSignal) => Promise<void>;
  /** Posts text, which is Markdown unless `literal` is set, and resolves to the platform's id of the new message. */
  readonly post: (conversation: string, text: string, options?: PostOptions) => Promise<string>;
  /**
   * Chooses where a message that has no conversation yet goes: a new thread or topic with the owner
   * where the platform has them, else the direct chat. `text` is the message, to name a thread from.
   */
  readonly open: (owner: string, text: string) => Promise<string>;
  /**
   * The conversation that a message is in once it is posted, for a platform where a posted message
   * starts one, such as a thread under it. It gets where the message was posted and the id that
   * `post` gave. Without it a message stays in the conversation it was posted to.
   */
  readonly conversationOf?: (conversation: string, platformId: string) => string;
  /** Takes the buttons of a posted message away and leaves the note in their place. The text stays as it was shown. */
  readonly clearButtons: (conversation: string, platformId: string, note: string) => Promise<void>;
  /** Shows for a few seconds that the agent is working. The kit repeats it. */
  readonly showWorking: (conversation: string) => Promise<void>;
}

/**
 * Why a surface's call failed. `permanent`: the platform refused for good, so the same call will
 * never work. `temporary`: it could not do it now, for example because of the network or a rate
 * limit. `unusable`: the surface cannot work as it is installed, for example because a secret is
 * missing or wrong.
 */
export type SurfaceFailure = "permanent" | "temporary" | "unusable";

/** An error that says which kind of failure it is. `retryAfterMs` is how long the platform asked to wait. */
export const surfaceError = (message: string, failure: SurfaceFailure, retryAfterMs?: number): Error =>
  Object.assign(new Error(message), { failure, retryAfterMs });

export const hasFailure = (cause: unknown, failure: SurfaceFailure): boolean =>
  cause instanceof Error && "failure" in cause && cause.failure === failure;

/** The wait that a temporary failure asked for, when it asked for one that can be waited. */
export const retryAfterOf = (cause: unknown): number | undefined =>
  cause instanceof Error && "retryAfterMs" in cause && isNumber(cause.retryAfterMs) && cause.retryAfterMs > 0
    ? cause.retryAfterMs
    : undefined;
