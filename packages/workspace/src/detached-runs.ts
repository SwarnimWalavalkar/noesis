import { createConditionalObject } from "@noesis/domain";
import { z } from "zod";
import {
  type DatabaseRow,
  optionalString,
  parseJson,
  requiredNumber,
  requiredString,
  type WorkspaceDatabase,
} from "./database.ts";
import type { DetachedRunRecord, OperationalRepositories, RunWake } from "./types.ts";

const WakeSchema = z.discriminatedUnion("reason", [
  z.strictObject({ reason: z.literal("time") }),
  z.strictObject({ reason: z.literal("signal"), name: z.string(), value: z.json(), at: z.string() }),
]);
/** How many signals a run keeps that no phase took yet. */
const MAX_KEPT_SIGNALS = 1_000;

function decodeDetachedRun(row: DatabaseRow): DetachedRunRecord {
  const until = optionalString(row, "wait_until");
  const signal = optionalString(row, "wait_signal");
  const turnId = optionalString(row, "turn_id");
  const error = optionalString(row, "error");
  const prompt = optionalString(row, "prompt");
  const correction = optionalString(row, "correction_json");
  const wake = optionalString(row, "wake_json");
  const wakePhase = row["wake_phase"] == null ? undefined : requiredNumber(row, "wake_phase");
  return Object.freeze(
    createConditionalObject({
      runId: requiredString(row, "run_id"),
      sessionId: requiredString(row, "session_id"),
      projectId: requiredString(row, "project_id"),
      program: requiredString(row, "workflow_name"),
      state: z.enum(["ready", "waiting", "stopped", "told"]).parse(requiredString(row, "state")),
      status: z
        .enum(["running", "paused", "completed", "failed", "cancelled"])
        .parse(requiredString(row, "status")),
      again: requiredNumber(row, "again") === 1,
      cuts: requiredNumber(row, "cuts"),
      createdAt: requiredString(row, "created_at"),
      updatedAt: requiredString(row, "updated_at"),
    })
      .addOptional(turnId === undefined ? undefined : { turnId })
      .addOptional(until === undefined ? undefined : { until })
      .addOptional(signal === undefined ? undefined : { signal })
      .addOptional(error === undefined ? undefined : { error })
      .addOptional(prompt === undefined ? undefined : { prompt })
      .addOptional(correction === undefined ? undefined : { correction: parseJson(correction) })
      .addOptional(
        wake === undefined || wakePhase === undefined
          ? undefined
          : { wake: WakeSchema.parse(parseJson(wake)), wakePhase },
      )
      .finish(),
  );
}

const DETACHED = `SELECT detached.*, runs.session_id, runs.turn_id, runs.project_id, runs.workflow_name,
    runs.status, runs.error, runs.created_at, runs.updated_at
  FROM detached_runs AS detached JOIN workflow_runs AS runs USING (run_id)`;

/** What makes a workflow run go on without a turn. See the migration for what each state means. */
export function createDetachedRunStore(database: WorkspaceDatabase): OperationalRepositories["detachedRuns"] {
  const db = database.connection;
  const get = (runId: string): DetachedRunRecord | undefined => {
    const row = db.prepare(`${DETACHED} WHERE run_id = ?`).get(runId);
    return row === undefined ? undefined : decodeDetachedRun(row);
  };
  const wake = (run: DetachedRunRecord, reason: RunWake): void => {
    db.prepare(`UPDATE detached_runs SET state = 'ready', wait_until = NULL, wait_signal = NULL,
        wake_json = ?1, wake_phase = (SELECT current_phase FROM workflow_runs WHERE run_id = ?2)
      WHERE run_id = ?2`).run(JSON.stringify(reason), run.runId);
  };
  return Object.freeze({
    get: async (runId) => get(runId),
    detach: async (runId, prompt) => {
      db.prepare("INSERT INTO detached_runs(run_id, state, prompt) VALUES (?, 'ready', ?)").run(
        runId,
        prompt ?? null,
      );
    },
    stop: async (runId, error) =>
      database.transaction(() => {
        db.prepare("UPDATE workflow_runs SET error = ? WHERE run_id = ? AND completed_at IS NULL").run(
          error,
          runId,
        );
        db.prepare(`UPDATE detached_runs SET state = 'stopped', cuts = 0
            WHERE run_id = ? AND state = 'ready'`).run(runId);
      }),
    told: async (runId) => {
      db.prepare("UPDATE detached_runs SET state = 'told' WHERE run_id = ?").run(runId);
    },
    resume: async (runId, correction, at) =>
      database.transaction(() => {
        const { changes } = db
          .prepare(`UPDATE detached_runs SET state = 'ready', cuts = 0, correction_json = ?
            WHERE run_id = ? AND state = 'stopped'`)
          .run(correction === undefined ? null : JSON.stringify(correction), runId);
        if (Number(changes) !== 1) return false;
        // When it stops again before a phase starts, that is another end, which is told too.
        db.prepare("UPDATE workflow_runs SET updated_at = ? WHERE run_id = ?").run(at, runId);
        return true;
      }),
    phaseStarted: async (runId) => {
      db.prepare("UPDATE detached_runs SET again = 0, correction_json = NULL WHERE run_id = ?").run(runId);
    },
    phaseCompleted: async (runId) => {
      db.prepare("UPDATE detached_runs SET cuts = 0 WHERE run_id = ?").run(runId);
    },
    // One transaction, so that a phase is never done without what it waits for.
    wait: async ({ runId, phaseIndex, value, wait, at }) =>
      database.transaction(() => {
        const { until, signal, again } = wait;
        const output = JSON.stringify(value);
        db.prepare(`UPDATE workflow_phase_runs SET status = 'completed', output_json = ?, error = NULL,
            completed_at = ? WHERE run_id = ? AND phase_index = ? AND status = 'running'`).run(
          output,
          at,
          runId,
          phaseIndex,
        );
        db.prepare(`UPDATE workflow_runs SET status = 'paused', current_phase = ?, output_json = ?,
            error = NULL, updated_at = ? WHERE run_id = ?`).run(
          again ? phaseIndex : phaseIndex + 1,
          output,
          at,
          runId,
        );
        db.prepare(`INSERT INTO detached_runs(run_id, state, wait_until, wait_signal, again)
            VALUES (?, 'waiting', ?, ?, ?)
          ON CONFLICT(run_id) DO UPDATE SET state = excluded.state, wait_until = excluded.wait_until,
            wait_signal = excluded.wait_signal, again = excluded.again, wake_json = NULL,
            wake_phase = NULL, cuts = 0`).run(runId, until ?? null, signal ?? null, again ? 1 : 0);
      }),
    wakeDue: async (now) =>
      database.transaction(() => {
        for (const run of db.prepare(`${DETACHED} WHERE detached.state = 'waiting'`).all()) {
          const waiting = decodeDetachedRun(run);
          // One that came after the time is kept for a later wait.
          const signal =
            waiting.signal === undefined
              ? undefined
              : db
                  .prepare(`SELECT * FROM workflow_signals WHERE run_id = ?1 AND name = ?2 AND taken = 0
                    AND (?3 IS NULL OR received_at <= ?3) ORDER BY sequence LIMIT 1`)
                  .get(waiting.runId, waiting.signal, waiting.until ?? null);
          if (signal !== undefined) {
            db.prepare("UPDATE workflow_signals SET taken = 1 WHERE sequence = ?").run(
              requiredNumber(signal, "sequence"),
            );
            wake(waiting, {
              reason: "signal",
              name: requiredString(signal, "name"),
              value: parseJson(requiredString(signal, "value_json")),
              at: requiredString(signal, "received_at"),
            });
          } else if (waiting.until !== undefined && waiting.until <= now) wake(waiting, { reason: "time" });
        }
      }),
    listOpen: async () =>
      db
        .prepare(`${DETACHED} WHERE detached.state != 'told' ORDER BY runs.updated_at, runs.run_id`)
        .all()
        .map(decodeDetachedRun),
    signal: async ({ runId, name, signalId, value, receivedAt }) =>
      database.transaction(() => {
        const run = get(runId);
        if (!run) return "unknown";
        if (
          db
            .prepare("SELECT 1 FROM workflow_signals WHERE run_id = ? AND name = ? AND signal_id = ?")
            .get(runId, name, signalId)
        )
          return "repeated";
        if (run.status !== "running" && run.status !== "paused") return "over";
        const kept = db
          .prepare("SELECT COUNT(*) AS kept FROM workflow_signals WHERE run_id = ? AND taken = 0")
          .get(runId);
        if (requiredNumber(kept, "kept") >= MAX_KEPT_SIGNALS) return "full";
        db.prepare(`INSERT INTO workflow_signals(run_id, name, signal_id, value_json, received_at)
            VALUES (?, ?, ?, ?, ?)`).run(runId, name, signalId, JSON.stringify(value), receivedAt);
        return "accepted";
      }),
  } satisfies OperationalRepositories["detachedRuns"]);
}
