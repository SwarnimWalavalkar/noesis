import type { NoesisWorkspaceStore, DetachedRunRecord } from "@noesis/workspace";

const CHECK_MS = 1_000;
/** After this many ends of the process during one phase, the phase is likely what ends it. */
const MAX_CUTS = 3;
/** A run that could not start its phase, for example because an MCP server is away, tries again. */
const RETRY_MS = 60_000;
const MAX_RETRIES = 10;
const CUT_TOO_OFTEN = "Noesis ended too often while this phase ran, so it does not run again.";

export interface DetachedProgramsOptions {
  readonly runs: NoesisWorkspaceStore["operational"]["detachedRuns"];
  readonly workflows: NoesisWorkspaceStore["operational"]["workflows"];
  readonly now: () => Date;
  readonly checkMs?: number | undefined;
  readonly isPaused: () => boolean;
  /** A phase counts as unattended work. A run that waits does not. */
  readonly takePlace: (runId: string, sessionId: string) => Promise<boolean>;
  readonly leavePlace: (runId: string) => void;
  /** Goes on with a run until it waits, ends, or fails. */
  readonly advance: (
    run: DetachedRunRecord,
    signal: AbortSignal,
    call: <Result>(call: () => Promise<Result>) => Promise<Result>,
  ) => Promise<void>;
  /** Tells the session how a run ended or why it stopped, once for each end. False when it is not the time yet. */
  readonly report: (run: DetachedRunRecord) => Promise<boolean>;
}

interface ActiveRun {
  readonly run: DetachedRunRecord;
  readonly controller: AbortController;
  /** The calls to tools that run now. */
  calls: number;
  readonly ended: Promise<void>;
}

const isOver = ({ status }: DetachedRunRecord): boolean => status !== "running" && status !== "paused";

/**
 * Runs the phases of Programs that go on without a turn. SQLite says which ones there are and what they
 * wait for. This only makes them go on.
 */
export function createDetachedPrograms(options: DetachedProgramsOptions) {
  const { runs, workflows } = options;
  const active = new Map<string, ActiveRun>();
  const retries = new Map<string, { readonly count: number; readonly at: number }>();
  /** The stopped runs whose session may not know it yet. */
  const untold = new Set<string>();
  let resting = false;
  let started = false;
  let timer: NodeJS.Timeout | undefined;
  let last = Promise.resolve();
  const held = new Set<() => void>();

  const isHeld = (): boolean => resting || options.isPaused();
  /** Lets no call start while the work is paused or Noesis stops. One that has started ends first. */
  const countCall =
    (of: ActiveRun) =>
    async <Result>(call: () => Promise<Result>): Promise<Result> => {
      while (isHeld() && !of.controller.signal.aborted)
        await new Promise<void>((resolve) => {
          held.add(resolve);
        });
      of.calls += 1;
      try {
        return await call();
      } finally {
        of.calls -= 1;
      }
    };
  const releaseHeld = (): void => {
    const waiting = Array.from(held);
    held.clear();
    for (const release of waiting) release();
  };

  const tell = async (): Promise<void> => {
    for (const run of await runs.listOpen()) {
      const { runId, state } = run;
      if (active.has(runId) || !(isOver(run) || (state === "stopped" && untold.has(runId)))) continue;
      // One that cannot be told now is tried again, and never keeps the others from going on.
      if (!(await options.report(run).catch(() => false))) continue;
      untold.delete(runId);
      if (isOver(run)) await runs.told(runId);
    }
  };
  /** A phase failed. The run keeps what it did, and goes on only when somebody resumes it. */
  const stop = async (runId: string, problem: string): Promise<void> => {
    await runs.stop(runId, problem);
    untold.add(runId);
  };

  const advance = async (of: ActiveRun): Promise<void> => {
    const { run, controller } = of;
    const { runId } = run;
    let problem: string | undefined;
    try {
      await options.advance(run, controller.signal, countCall(of));
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    // The process ends. The next one goes on with what is stored.
    if (resting && controller.signal.aborted) return;
    const now = await runs.get(runId);
    if (!now) return;
    if (isOver(now) || problem === undefined) return;
    // Nothing of the phase ran, when even its start was not stored.
    const { count } = retries.get(runId) ?? { count: 0 };
    if (now.updatedAt === run.updatedAt && count < MAX_RETRIES) {
      retries.set(runId, { count: count + 1, at: options.now().getTime() + RETRY_MS });
      return;
    }
    retries.delete(runId);
    await stop(runId, problem);
  };

  const start = async (run: DetachedRunRecord): Promise<void> => {
    const { runId, sessionId } = run;
    if (!(await options.takePlace(runId, sessionId))) return;
    const { promise: ended, resolve } = Promise.withResolvers<void>();
    const of: ActiveRun = { run, controller: new AbortController(), calls: 0, ended };
    active.set(runId, of);
    void advance(of)
      .catch(() => undefined)
      .finally(() => {
        active.delete(runId);
        options.leavePlace(runId);
        resolve();
        check();
      });
  };

  const step = async (): Promise<void> => {
    if (resting) return;
    await tell();
    if (isHeld()) return;
    releaseHeld();
    const now = options.now();
    await runs.wakeDue(now.toISOString());
    for (const run of await runs.listOpen()) {
      if (isHeld()) return;
      if (active.has(run.runId) || isOver(run)) continue;
      if (run.state !== "ready" || (retries.get(run.runId)?.at ?? 0) > now.getTime()) continue;
      else if (run.cuts > MAX_CUTS) await stop(run.runId, CUT_TOO_OFTEN);
      else await start(run);
    }
  };
  const check = (): void => {
    if (!started) return;
    last = last.then(step).catch(() => undefined);
  };

  return Object.freeze({
    /** Looks for runs that can go on now, instead of at the next check. */
    check,
    start: async (): Promise<void> => {
      // Told again, in case the process ended before it was stored. That has no second effect.
      for (const { runId, state } of await runs.listOpen()) if (state === "stopped") untold.add(runId);
      started = true;
      check();
      timer = setInterval(check, options.checkMs ?? CHECK_MS);
      timer.unref();
    },
    /** Starts nothing more. A phase that runs stops before its next call. */
    rest: (): void => {
      resting = true;
      clearInterval(timer);
    },
    /** The runs that would lose the result of a call if the process ended now. */
    busy: (): readonly DetachedRunRecord[] =>
      Array.from(active.values()).flatMap(({ run, calls }) => (calls > 0 ? [run] : [])),
    active: (): readonly DetachedRunRecord[] => Array.from(active.values(), ({ run }) => run),
    /** Ends the phases that run. Call it when nothing can be stored any more. */
    stop: async (): Promise<void> => {
      resting = true;
      clearInterval(timer);
      const ending = Array.from(active.values());
      for (const { controller } of ending) controller.abort();
      releaseHeld();
      await Promise.all(ending.map(async ({ ended }) => await ended));
      await last;
    },
    /** Ends a run for good. False when it was over. */
    cancel: async (runId: string): Promise<boolean> => {
      const of = active.get(runId);
      if (of) {
        of.controller.abort();
        releaseHeld();
        await of.ended;
      }
      const run = await workflows.getRun(runId);
      if (run?.status === "running" || run?.status === "paused") {
        const at = options.now().toISOString();
        await workflows.putRun({
          ...run,
          status: "cancelled",
          error: "It was cancelled.",
          updatedAt: at,
          completedAt: at,
        });
      }
      const wasOpen = run !== undefined && (of !== undefined || run.completedAt === undefined);
      await runs.told(runId);
      return wasOpen;
    },
  });
}
export type DetachedPrograms = ReturnType<typeof createDetachedPrograms>;
