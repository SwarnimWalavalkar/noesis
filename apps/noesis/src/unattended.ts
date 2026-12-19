import type { AgentUsage } from "@noesis/agent-types";
import { createConditionalObject } from "@noesis/domain";
import type {
  InteractionSnapshot,
  NoesisClientPort,
  TriggerSummary,
  UnattendedState,
} from "@noesis/protocol";
import type { TurnInputOrigin, TurnInteractionController } from "@noesis/runtime";
import type { NoesisWorkspaceStore, TriggerRunRecord } from "@noesis/workspace";
import { createTriggerFolder, nextDue, scheduleInWords, type TriggerFile } from "./trigger-files.ts";

/** How many turns may run that nobody started by hand. A turn a person started never waits for them. */
const MAX_RUNNING = 2;
const CHECK_MS = 1_000;
/** A due time noticed later than this passed while the computer slept, so it counts as missed. */
const LATE_MS = 60_000;
const HOUR_MS = 60 * 60_000;
const PREVIEW_CHARACTERS = 300;
/** What a turn says to say nothing. The prompt of every triggered turn names it. */
const SILENT = "[silent]";

const ITEM_PREFIX = "trigger:";
/** Names one due time of one trigger, so the inbox takes it only once. */
const itemId = (trigger: string, due: string): string => `${ITEM_PREFIX}${trigger}@${due}`;
const triggerOf = (intentId: string): string => intentId.slice(ITEM_PREFIX.length, intentId.lastIndexOf("@"));

/** Added to the system prompt of a turn that a trigger started. */
export const TRIGGERED_TURN_PROMPT = `# This turn was started by a trigger

The message below is the prompt of a trigger file. Its schedule started this turn, and nobody is waiting for the answer. Do the work without asking questions. An action that needs the user's approval waits until they decide.

End with a short message that starts with what matters most, because the user sees its first line as a notice. When there is nothing worth telling them, end with exactly ${SILENT} as the whole last message, and they are not disturbed.`;

export interface UnattendedWorkOptions {
  /** Where the trigger files are. */
  readonly directory: string;
  readonly now: () => Date;
  readonly checkMs?: number | undefined;
  readonly records: NoesisWorkspaceStore["operational"]["triggers"];
  readonly limits: () => { readonly maxDollarsPerHour: number; readonly maxTokensPerHour: number };
  /** Opens the session a run goes to: the one the trigger keeps under `session`, or a new one. */
  readonly openSession: (request: {
    readonly trigger: string;
    readonly session?: string;
    readonly project?: string;
  }) => Promise<string>;
  /** Loads a session that may not be in memory and reads its queue. */
  readonly inspect: (sessionId: string) => Promise<InteractionSnapshot>;
  readonly queue: Pick<TurnInteractionController, "dispatch" | "withdraw">;
  /** Whether agents that the session started still work. */
  readonly hasSubAgents: (sessionId: string) => Promise<boolean>;
  readonly stopSubAgents: (sessionId: string) => Promise<void>;
  /** Whether a client shows the session now, so its user sees the result without a notice. */
  readonly followed: (sessionId: string) => boolean;
  /** The sessions whose turn waits for a person. They leave their place to other work. */
  readonly waiting: () => Promise<ReadonlySet<string>>;
}

/**
 * The work nobody started by hand: it fires triggers on time, runs their turns a few at a time,
 * counts what they spend, and stops all of it on request.
 *
 * A trigger's file is the only place that says what the trigger is. SQLite holds what happened.
 */
export async function createUnattendedWork(options: UnattendedWorkOptions) {
  const { records } = options;
  const folder = createTriggerFolder(options.directory);
  const timestamp = (): string => options.now().toISOString();

  let state: UnattendedState = Object.freeze(
    createConditionalObject({ unread: await records.listUnread() })
      .addOptional(await records.getPause().then((paused) => (paused ? { paused } : undefined)))
      .finish(),
  );
  const listeners = new Set<(state: UnattendedState) => void>();
  const change = (next: UnattendedState): void => {
    state = Object.freeze(next);
    for (const listener of listeners) {
      try {
        listener(state);
      } catch {
        // A client that fails to show the state does not change it.
      }
    }
  };
  const refreshUnread = async (): Promise<void> => change({ ...state, unread: await records.listUnread() });

  /** The sessions whose latest work a trigger caused, with that trigger's name. */
  const unattended = new Map<string, string>();

  let closed = false;
  let last = Promise.resolve();
  /** Runs one step at a time, so a pause never meets a trigger that is half fired. */
  const serialize = async (step: () => Promise<void>): Promise<void> => {
    const result = last.then(step);
    last = result.catch(() => undefined);
    await result;
  };

  /** A run lasts until its turn, the turns that follow from it, and the agents it started are done. */
  const stillGoing = async (name: string, previous: string | undefined): Promise<boolean> => {
    if ((await records.listOpenItems()).some(({ intentId }) => triggerOf(intentId) === name)) return true;
    if (previous === undefined || unattended.get(previous) !== name) return false;
    return (await options.inspect(previous)).phase !== "idle" || (await options.hasSubAgents(previous));
  };

  const fire = async (
    trigger: Extract<TriggerFile, { readonly ok: true }>,
    due: Date,
    previous: string | undefined,
  ): Promise<void> => {
    const { name, settings, prompt } = trigger;
    const scheduledAt = due.toISOString();
    const skip = async (reason: string): Promise<void> =>
      await records.recordSkip({ name, scheduledAt, reason });
    if (options.now().getTime() - due.getTime() > LATE_MS) return await skip("The computer was asleep.");
    try {
      if (await stillGoing(name, previous)) return await skip("The previous run was still going.");
      const sessionId = await options.openSession(
        createConditionalObject({ trigger: name })
          .addOptional(settings.session === "fresh" ? undefined : { session: settings.session })
          .addOptional(settings.project === undefined ? undefined : { project: settings.project })
          .finish(),
      );
      const { phase, queuePaused, pending } = await options.inspect(sessionId);
      if (phase === "idle" && queuePaused && pending.length > 0)
        return await skip("Messages you queued in its session are paused.");
      const intentId = itemId(name, scheduledAt);
      await options.queue.dispatch(sessionId, { type: "enqueue", intentId, text: prompt }, {}, "trigger");
      await records.recordFire({ name, scheduledAt, intentId, sessionId, firedAt: timestamp() });
    } catch (cause) {
      await skip(cause instanceof Error ? cause.message : String(cause));
    }
  };

  /** Starts queued items in the order they came, as far as there is room. */
  const startQueued = async (): Promise<void> => {
    const open = await records.listOpenItems();
    const waiting = await options.waiting();
    let running = open.filter((item) => item.status === "dispatching" && !waiting.has(item.sessionId)).length;
    for (const { intentId, sessionId, status } of open) {
      if (running >= MAX_RUNNING) return;
      if (status !== "pending") continue;
      // One session that cannot be opened must not hold up the others.
      const session = await options.inspect(sessionId).catch(() => undefined);
      if (!session) continue;
      const { phase, pending } = session;
      // A busy session reaches the item by itself. Messages the user paused stay paused.
      if (phase !== "idle" || pending.some((item) => !item.intentId.startsWith(ITEM_PREFIX))) continue;
      if (!pending.some((item) => item.intentId === intentId)) continue;
      await options.queue.dispatch(sessionId, { type: "resume-queue" });
      running += 1;
    }
  };

  let checkedAt = options.now();
  const check = async (): Promise<void> => {
    const now = options.now();
    const after = checkedAt;
    checkedAt = now;
    if (closed || state.paused) return;
    const runs = new Map((await records.listRuns()).map((run) => [run.name, run]));
    for (const trigger of await folder.read()) {
      if (!trigger.ok || !trigger.settings.enabled) continue;
      // A name never fires twice for one time, also when its file was edited, replaced, or made anew.
      const handled = new Date(runs.get(trigger.name)?.scheduledAt ?? 0);
      const from = handled > after ? handled : after;
      let due = nextDue(trigger.settings, from);
      for (let later = due; later && later <= now; later = nextDue(trigger.settings, later)) due = later;
      if (due && due <= now && !state.paused)
        await fire(trigger, due, runs.get(trigger.name)?.fired?.sessionId);
    }
    await startQueued();
  };

  /** A process that died left items marked as running. Those that had begun are over. */
  const recover = async (): Promise<void> => {
    for (const { intentId, sessionId, status } of await records.listOpenItems()) {
      await options.inspect(sessionId);
      if (state.paused) await options.queue.withdraw(sessionId, intentId);
      if (status === "pending") continue;
      if ((await records.listOpenItems()).some((item) => item.intentId === intentId)) continue;
      const detail = "Noesis stopped during this run.";
      const finishedAt = timestamp();
      await records.recordResult({ intentId, result: "failed", detail, finishedAt });
      await records.putUnread({
        sessionId,
        trigger: triggerOf(intentId),
        outcome: "failed",
        preview: detail,
        finishedAt,
      });
    }
    await refreshUnread();
  };

  const stopSession = async (sessionId: string): Promise<void> => {
    const { active } = await options.inspect(sessionId);
    if (active?.origin) await options.queue.dispatch(sessionId, { type: "interrupt", turnId: active.turnId });
    await options.stopSubAgents(sessionId);
  };

  const pause = async (reason: string): Promise<void> => {
    if (!state.paused) {
      const paused = { reason, at: timestamp() };
      // Set first, so nothing starts while the rest stops.
      change({ ...state, paused });
      await records.pause(paused);
    }
    await serialize(async () => {
      for (const { intentId, sessionId, status } of await records.listOpenItems())
        if (status === "pending") await options.queue.withdraw(sessionId, intentId);
      await Promise.all(Array.from(unattended.keys(), stopSession));
    });
  };

  const resume = async (): Promise<void> =>
    await serialize(async () => {
      await records.resume();
      checkedAt = options.now();
      const { unread } = state;
      change({ unread });
    });

  const describe = (trigger: TriggerFile, run: TriggerRunRecord | undefined): TriggerSummary => {
    const { name, path } = trigger;
    const settings = trigger.ok ? trigger.settings : undefined;
    const fired = run?.fired;
    const skipped = run?.skipped;
    return Object.freeze(
      createConditionalObject({ name, path, enabled: settings?.enabled ?? false })
        .addOptional(trigger.ok ? undefined : { error: trigger.error })
        .addOptional(
          settings && {
            schedule: {
              expression: settings.schedule,
              timezone: settings.timezone,
              words: scheduleInWords(settings.schedule),
            },
          },
        )
        .addOptional(settings && settings.session !== "fresh" ? { session: settings.session } : undefined)
        .addOptional(settings?.project === undefined ? undefined : { project: settings.project })
        .addOptional(
          settings?.enabled && !state.paused
            ? { nextRun: nextDue(settings, options.now())?.toISOString() }
            : undefined,
        )
        .addOptional(
          fired && {
            lastRun: createConditionalObject({ at: fired.at, state: fired.state })
              .addOptional(fired.sessionId === undefined ? undefined : { sessionId: fired.sessionId })
              .addOptional(fired.detail === undefined ? undefined : { detail: fired.detail })
              .finish(),
          },
        )
        .addOptional(skipped && (!fired || skipped.at > fired.at) ? { skipped } : undefined)
        .finish(),
    );
  };

  const listTriggers: NoesisClientPort["listTriggers"] = async () => {
    const runs = new Map((await records.listRuns()).map((run) => [run.name, run]));
    return Object.freeze((await folder.read()).map((trigger) => describe(trigger, runs.get(trigger.name))));
  };

  let timer: NodeJS.Timeout | undefined;
  return Object.freeze({
    port: Object.freeze({
      listTriggers,
      setTriggerEnabled: folder.setEnabled,
      pauseUnattended: async () => await pause("You paused it."),
      resumeUnattended: resume,
      followUnattended: (listener) => {
        listeners.add(listener);
        listener(state);
        return () => void listeners.delete(listener);
      },
    } satisfies Partial<NoesisClientPort>),
    /** Starts firing. Without it, triggers can be seen and changed and none runs. */
    start: async (): Promise<void> => {
      await serialize(recover);
      checkedAt = options.now();
      const next = (): void => {
        timer = setTimeout(() => {
          void serialize(check)
            .catch(() => undefined)
            .finally(() => {
              if (!closed) next();
            });
        }, options.checkMs ?? CHECK_MS);
        timer.unref();
      };
      next();
    },
    stop: async (): Promise<void> => {
      closed = true;
      clearTimeout(timer);
      await last;
    },
    /** Says what a turn is for before it runs. False means it must not start. */
    admitTurn: (sessionId: string, intentId: string, origin: TurnInputOrigin | undefined): boolean => {
      if (origin?.kind === "trigger") unattended.set(sessionId, triggerOf(intentId));
      else if (!origin) unattended.delete(sessionId);
      return !(state.paused && unattended.has(sessionId));
    },
    /** One session's agent wrote to another one. The turn that wakes there is the same trigger's work. */
    passOn: (from: string, to: string): void => {
      const trigger = unattended.get(from);
      if (trigger !== undefined && !unattended.has(to)) unattended.set(to, trigger);
    },
    turnFinished: async (
      sessionId: string,
      intentId: string,
      end: { readonly outcome: "completed" | "failed"; readonly text: string },
    ): Promise<void> => {
      const trigger = unattended.get(sessionId);
      if (trigger === undefined) return;
      const text = end.text.trim();
      const silent = end.outcome === "completed" && (text === "" || text === SILENT);
      const detail = silent ? "Nothing to report." : text.replace(/\s+/gu, " ").slice(0, PREVIEW_CHARACTERS);
      const finishedAt = timestamp();
      await records.recordResult({ intentId, result: end.outcome, detail, finishedAt });
      if (silent || options.followed(sessionId)) return;
      await records.putUnread({ sessionId, trigger, outcome: end.outcome, preview: detail, finishedAt });
      await refreshUnread();
    },
    /** The session leaves memory. What its agents still do stays known as unattended work. */
    forget: async (sessionId: string): Promise<void> => {
      if (unattended.has(sessionId) && !(await options.hasSubAgents(sessionId))) unattended.delete(sessionId);
    },
    /** Counts one model call of a session's turn or its helpers, when it is unattended work. */
    spend: async (sessionId: string, usage: AgentUsage): Promise<void> => {
      if (!unattended.has(sessionId)) return;
      const { estimatedCost, totalTokens } = usage;
      const now = options.now();
      const spent = await records.recordSpend({
        dollars: estimatedCost,
        // A model without a known price costs nothing on paper, so its tokens are counted instead.
        unpricedTokens: estimatedCost > 0 ? 0 : totalTokens,
        at: now.toISOString(),
        since: new Date(now.getTime() - HOUR_MS).toISOString(),
      });
      const { maxDollarsPerHour, maxTokensPerHour } = options.limits();
      const reason =
        spent.dollars >= maxDollarsPerHour
          ? `It spent $${spent.dollars.toFixed(2)} within an hour, and unattended.maxDollarsPerHour is ${String(maxDollarsPerHour)}.`
          : spent.unpricedTokens >= maxTokensPerHour
            ? `It used ${spent.unpricedTokens.toLocaleString("en")} tokens of models without a known price within an hour, and unattended.maxTokensPerHour is ${maxTokensPerHour.toLocaleString("en")}.`
            : undefined;
      // Not awaited: it ends the very turn that reports here.
      if (reason !== undefined && !state.paused) void pause(reason).catch(() => undefined);
    },
    /** A client opened the session, or it is gone. */
    markRead: async (sessionId: string): Promise<void> => {
      if (await records.clearUnread(sessionId)) await refreshUnread();
    },
    unreadSessions: (): ReadonlySet<string> => new Set(state.unread.map(({ sessionId }) => sessionId)),
  });
}
export type UnattendedWork = Awaited<ReturnType<typeof createUnattendedWork>>;
