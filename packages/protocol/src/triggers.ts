/**
 * Which of its runs tell the user something. `failures` leaves out those that completed, and `never`
 * leaves out all of them. A run that waits for the user is told in both of the first two.
 */
export type TriggerNotify = "always" | "failures" | "never";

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
  /** Noesis wrote this file itself, so it keeps its name. */
  readonly builtIn?: true;
  /** The file is gone, and what is here is what its runs left. */
  readonly deleted?: true;
  /** One line about what it is for. */
  readonly description?: string;
  /** Missing when it is `always`. */
  readonly notify?: Exclude<TriggerNotify, "always">;
  /** An action that needs the user is refused, so that no run waits for them. */
  readonly refusesFlagged?: true;
  /** A due time that passed while Noesis could not run it is made up for once. */
  readonly makesUpForMissed?: true;
  /** The start of its prompt. */
  readonly prompt?: string;
  /** When it fires, as the file says it and in words. Missing when something else than time starts it. */
  readonly schedule?: { readonly expression: string; readonly timezone: string; readonly words: string };
  /**
   * It runs once, and whether it did. Without a webhook, `at` is the one time it is for. With one, it
   * runs for the first delivery, or at `at` when none came by then. Done, it does nothing until it gets
   * a new time.
   */
  readonly once?: { readonly at?: string; readonly done: boolean };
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
  /** The Program that runs in place of the model, which gets only what that has to say. */
  readonly program?: string;
  /** The run of a Program that its deliveries go to. They start no turn. */
  readonly signals?: string;
  /** The name of the session it keeps. Without one every run has a session of its own. */
  readonly session?: string;
  /** The session its runs go to, which it did not start. Without a title that session is gone. */
  readonly wakes?: { readonly sessionId: string; readonly title?: string };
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
  /** The last request to its webhook that was not taken, and how many there were for that reason. */
  readonly refused?: {
    readonly at: string;
    readonly reason: "signature" | "timestamp" | "id" | "size" | "secrets";
    readonly count: number;
  };
}

/** One change to a trigger's file. A new name goes to its runs and unread results as well. */
export type TriggerChange =
  | { readonly name: string }
  /** An empty one takes the line out of the file. */
  | { readonly description: string }
  | { readonly notify: TriggerNotify };

/** One time a trigger was due, sent something, or started by hand, and what came of it. */
export interface TriggerRun {
  /** Higher for a later one. */
  readonly runId: number;
  readonly at: string;
  readonly startedBy: "schedule" | "webhook" | "user";
  /** `approval` runs and waits for the user. `stopped` ended without a result. */
  readonly state: "queued" | "running" | "approval" | "completed" | "failed" | "stopped" | "skipped";
  /** Missing when there is no session to open. */
  readonly sessionId?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  /** Its whole last message, why it failed, or why it was skipped. */
  readonly text?: string;
  readonly unread?: true;
}
/** How many runs `listTriggerRuns` gives when it is not told, and at most. */
export const TRIGGER_RUNS_LIMIT = 50;
export const MAX_TRIGGER_RUNS = 500;

/** One step from a trigger's file to a run, in order. After one that failed, the rest is not tried. */
export interface TriggerCheckStep {
  readonly ok: boolean;
  readonly text: string;
  /** The command or the change that puts it right. */
  readonly fix?: string;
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
