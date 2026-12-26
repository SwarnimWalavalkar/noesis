/** One trigger file of the home, with what happened to it last. */
export interface TriggerSummary {
  /** The file's name without `.md`. */
  readonly name: string;
  /** Where the file is on the runtime's machine. */
  readonly path: string;
  /** What is wrong with the file. Such a trigger does not run, and the settings below are missing. */
  readonly error?: string;
  readonly enabled: boolean;
  /** When it fires, as the file says it and in words. */
  readonly schedule?: { readonly expression: string; readonly timezone: string; readonly words: string };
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
  /** The last due time it did not run at, when that is later than its last run. */
  readonly skipped?: { readonly at: string; readonly reason: string };
}

/** The last result of work nobody was attached to, in a session nobody has opened since. */
export interface UnreadResult {
  readonly sessionId: string;
  readonly trigger: string;
  readonly outcome: "completed" | "failed";
  /** The start of what it said, or why it failed. */
  readonly preview: string;
  readonly finishedAt: string;
}

/** The turns that triggers start, and what they left for the user. */
export interface UnattendedState {
  /** Set while nothing starts on its own. */
  readonly paused?: { readonly reason: string; readonly at: string };
  /** Newest first. */
  readonly unread: readonly UnreadResult[];
}
