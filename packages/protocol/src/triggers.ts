/** One trigger file of the home, with what happened to it last. */
export interface TriggerSummary {
  /** The file's name without `.md`. */
  readonly name: string;
  /** Where the file is on the runtime's machine. */
  readonly path: string;
  /**
   * What keeps it from running, such as a mistake in the file or a secret that is not set. The settings
   * below are missing when the file cannot be read.
   */
  readonly error?: string;
  readonly enabled: boolean;
  /** The start of its prompt. */
  readonly prompt?: string;
  /** When it fires, as the file says it and in words. Missing when something else than time starts it. */
  readonly schedule?: { readonly expression: string; readonly timezone: string; readonly words: string };
  /** What starts it, when that is a webhook. */
  readonly webhook?: {
    /** Where deliveries go on the webhook listener. */
    readonly path: string;
    /** How the sender signs them: `github`, `slack`, or `standard`. */
    readonly scheme: string;
    /** The name of the secret, and whether this home has it. */
    readonly secret: string;
    readonly secretIsSet: boolean;
  };
  /** The name of the session it keeps. Without one every run has a session of its own. */
  readonly session?: string;
  /** The directory its turns work in. Without one it is the home's own workspace. */
  readonly project?: string;
  /** Missing while it is off and while unattended work is paused. */
  readonly nextRun?: string;
  readonly lastRun?: {
    readonly at: string;
    readonly state: "queued" | "running" | "completed" | "failed" | "stopped";
    readonly sessionId?: string;
    /** What it said, or why it failed. */
    readonly detail?: string;
  };
  /** The last due time or delivery it did not run for, when that is later than its last run. */
  readonly skipped?: { readonly at: string; readonly reason: string };
}

/** A run of the built-in reflection does not start when there is nothing for it to read. */
export type RunTriggerResult =
  | { readonly status: "started"; readonly sessionId: string }
  | { readonly status: "nothing_new" };

/**
 * What a session has for a user who was not looking: how work that no person started ended, an action
 * of it that needs their decision, or a message that another session sent to it.
 */
export interface UnreadResult {
  /** Missing when a trigger could not even open its session. */
  readonly sessionId?: string;
  readonly sessionTitle?: string;
  /** The trigger behind it. Missing when the work goes back to another agent's message only. */
  readonly trigger?: string;
  readonly outcome: "completed" | "failed" | "message" | "approval";
  /** The start of what it said, why it failed, or which action needs the user. */
  readonly preview: string;
  readonly finishedAt: string;
}

/** The turns that no person starts, and what they left for the user. */
export interface UnattendedState {
  /** Set while nothing starts on its own. */
  readonly paused?: { readonly reason: string; readonly at: string };
  /** Newest first. */
  readonly unread: readonly UnreadResult[];
}
