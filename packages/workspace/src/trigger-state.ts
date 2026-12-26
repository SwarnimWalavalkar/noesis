import { createConditionalObject } from "@noesis/domain";
import { z } from "zod";
import {
  type DatabaseRow,
  optionalString,
  requiredNumber,
  requiredString,
  type WorkspaceDatabase,
} from "./database.ts";
import type { OperationalRepositories, TriggerRunRecord, UnreadResultRecord } from "./types.ts";

const ResultSchema = z.enum(["completed", "failed"]);

function decodeRun(row: DatabaseRow): TriggerRunRecord {
  const firedAt = optionalString(row, "fired_at");
  const intentId = optionalString(row, "intent_id");
  const sessionId = optionalString(row, "session_id");
  const result = optionalString(row, "result");
  const detail = optionalString(row, "detail");
  const finishedAt = optionalString(row, "finished_at");
  const skippedAt = optionalString(row, "skipped_at");
  const skipReason = optionalString(row, "skip_reason");
  const status = optionalString(row, "intent_status");
  return Object.freeze(
    createConditionalObject({
      name: requiredString(row, "trigger_name"),
      scheduledAt: requiredString(row, "scheduled_at"),
    })
      .addOptional(
        firedAt === undefined || intentId === undefined
          ? undefined
          : {
              fired: createConditionalObject({
                at: firedAt,
                intentId,
                state: result
                  ? ResultSchema.parse(result)
                  : status === "pending"
                    ? ("queued" as const)
                    : status === "dispatching"
                      ? ("running" as const)
                      : ("stopped" as const),
              })
                .addOptional(sessionId === undefined ? undefined : { sessionId })
                .addOptional(detail === undefined ? undefined : { detail })
                .addOptional(finishedAt === undefined ? undefined : { finishedAt })
                .finish(),
            },
      )
      .addOptional(
        skippedAt === undefined || skipReason === undefined
          ? undefined
          : { skipped: { at: skippedAt, reason: skipReason } },
      )
      .finish(),
  );
}

const decodeUnread = (row: DatabaseRow): UnreadResultRecord => {
  const sessionId = optionalString(row, "session_id");
  const sessionTitle = optionalString(row, "title");
  const trigger = optionalString(row, "trigger_name");
  return Object.freeze(
    createConditionalObject({
      outcome: z.enum([...ResultSchema.options, "message", "approval"]).parse(requiredString(row, "outcome")),
      preview: requiredString(row, "preview"),
      finishedAt: requiredString(row, "finished_at"),
    })
      .addOptional(sessionId === undefined ? undefined : { sessionId })
      .addOptional(sessionTitle === undefined ? undefined : { sessionTitle })
      .addOptional(trigger === undefined ? undefined : { trigger })
      .finish(),
  );
};

const RUNS = `SELECT runs.*, intents.status AS intent_status FROM trigger_runs AS runs
  LEFT JOIN user_intents AS intents ON intents.intent_id = runs.intent_id`;

/** What happened to triggers and to the work they started. None of it repeats what a trigger's file says. */
export function createTriggerStateStore(database: WorkspaceDatabase): OperationalRepositories["triggers"] {
  const db = database.connection;
  return Object.freeze({
    listRuns: async () => db.prepare(`${RUNS} ORDER BY runs.trigger_name`).all().map(decodeRun),
    recordFire: async ({ name, scheduledAt, intentId, sessionId, firedAt }) => {
      db.prepare(`INSERT INTO trigger_runs(trigger_name, scheduled_at, intent_id, session_id, fired_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(trigger_name) DO UPDATE SET
           scheduled_at = excluded.scheduled_at, intent_id = excluded.intent_id,
           session_id = excluded.session_id, fired_at = excluded.fired_at,
           result = NULL, detail = NULL, finished_at = NULL`).run(
        name,
        scheduledAt,
        intentId,
        sessionId,
        firedAt,
      );
    },
    recordSkip: async ({ name, scheduledAt, reason }) => {
      db.prepare(`INSERT INTO trigger_runs(trigger_name, scheduled_at, skipped_at, skip_reason)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(trigger_name) DO UPDATE SET
           scheduled_at = excluded.scheduled_at, skipped_at = excluded.skipped_at,
           skip_reason = excluded.skip_reason`).run(name, scheduledAt, scheduledAt, reason);
    },
    recordResult: async ({ intentId, result, detail, finishedAt }) => {
      db.prepare("UPDATE trigger_runs SET result = ?, detail = ?, finished_at = ? WHERE intent_id = ?").run(
        result,
        detail ?? null,
        finishedAt,
        intentId,
      );
    },
    listOpenItems: async () =>
      db
        .prepare(`SELECT intent_id, session_id, status FROM user_intents
           WHERE source = 'trigger' AND status IN ('pending', 'dispatching')
           ORDER BY created_at, intent_id`)
        .all()
        .map((row) =>
          Object.freeze({
            intentId: requiredString(row, "intent_id"),
            sessionId: requiredString(row, "session_id"),
            status: z.enum(["pending", "dispatching"]).parse(requiredString(row, "status")),
          }),
        ),
    findSession: async ({ trigger, name, projectRoot }) => {
      const row = db
        .prepare(`SELECT session_id FROM sessions
           WHERE json_extract(metadata_json, '$.trigger.name') = ?
             AND json_extract(metadata_json, '$.trigger.session') = ?
             AND project_root IS ?
             AND json_type(metadata_json, '$.deletedAt') IS NULL
           ORDER BY created_at DESC LIMIT 1`)
        .get(trigger, name, projectRoot ?? null);
      return row === undefined ? undefined : requiredString(row, "session_id");
    },
    listUnread: async () =>
      db
        .prepare(`SELECT unread.*, sessions.title FROM unread_results AS unread
           LEFT JOIN sessions ON sessions.session_id = unread.session_id
           ORDER BY unread.finished_at DESC, unread.session_id, unread.trigger_name`)
        .all()
        .map(decodeUnread),
    putUnread: async ({ sessionId, trigger, outcome, preview, finishedAt }) => {
      db.prepare(`INSERT OR REPLACE INTO unread_results(session_id, trigger_name, outcome, preview, finished_at)
         VALUES (?, ?, ?, ?, ?)`).run(sessionId ?? null, trigger ?? null, outcome, preview, finishedAt);
    },
    clearUnread: async ({ sessionId, trigger }) =>
      Number(
        db
          .prepare("DELETE FROM unread_results WHERE session_id IS ? AND (? IS NULL OR trigger_name = ?)")
          .run(sessionId ?? null, trigger ?? null, trigger ?? null).changes,
      ) > 0,
    getPause: async () => {
      const row = db.prepare("SELECT reason, paused_at FROM unattended_pause").get();
      return row === undefined
        ? undefined
        : Object.freeze({ reason: requiredString(row, "reason"), at: requiredString(row, "paused_at") });
    },
    pause: async ({ reason, at }) => {
      db.prepare(
        "INSERT OR REPLACE INTO unattended_pause(singleton, reason, paused_at) VALUES (1, ?, ?)",
      ).run(reason, at);
    },
    resume: async () => {
      database.transaction(() => {
        db.prepare("DELETE FROM unattended_pause").run();
        db.prepare("DELETE FROM unattended_spend").run();
      });
    },
    recordSpend: async ({ dollars, unpricedTokens, at, since }) =>
      database.transaction(() => {
        db.prepare("DELETE FROM unattended_spend WHERE spent_at < ?").run(since);
        db.prepare("INSERT INTO unattended_spend(spent_at, dollars, unpriced_tokens) VALUES (?, ?, ?)").run(
          at,
          dollars,
          unpricedTokens,
        );
        const row = db
          .prepare("SELECT TOTAL(dollars) AS dollars, SUM(unpriced_tokens) AS tokens FROM unattended_spend")
          .get();
        return Object.freeze({
          dollars: requiredNumber(row, "dollars"),
          unpricedTokens: requiredNumber(row, "tokens"),
        });
      }),
  } satisfies OperationalRepositories["triggers"]);
}
