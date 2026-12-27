import { createConditionalObject } from "@noesis/domain";
import { z } from "zod";
import {
  type DatabaseRow,
  optionalString,
  requiredNumber,
  requiredString,
  type WorkspaceDatabase,
} from "./database.ts";
import type {
  OperationalRepositories,
  ReceivedDeliveryRecord,
  TriggerHistoryRecord,
  TriggerRunRecord,
  UnreadResultRecord,
} from "./types.ts";

const ResultSchema = z.enum(["completed", "failed"]);
const StartedBySchema = z.enum(["schedule", "webhook", "user"]);
const RefusalSchema = z.enum(["signature", "timestamp", "id", "size", "secrets"]);

/** How far a run came, by what it recorded and by what became of its inbox item. */
const runState = (row: DatabaseRow) => {
  const result = optionalString(row, "result");
  if (result !== undefined) return ResultSchema.parse(result);
  const status = optionalString(row, "intent_status");
  return status === "pending"
    ? ("queued" as const)
    : status === "dispatching"
      ? ("running" as const)
      : ("stopped" as const);
};

function decodeRun(row: DatabaseRow): TriggerRunRecord {
  const firedAt = optionalString(row, "fired_at");
  const intentId = optionalString(row, "intent_id");
  const sessionId = optionalString(row, "session_id");
  const detail = optionalString(row, "detail");
  const finishedAt = optionalString(row, "finished_at");
  const skippedAt = optionalString(row, "skipped_at");
  const skipReason = optionalString(row, "skip_reason");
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
                state: runState(row),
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

function decodeHistory(row: DatabaseRow): TriggerHistoryRecord {
  const sessionId = optionalString(row, "open_session_id");
  const startedAt = optionalString(row, "admitted_at");
  const finishedAt = optionalString(row, "finished_at");
  const detail = optionalString(row, "skip_reason") ?? optionalString(row, "detail");
  const reply = optionalString(row, "reply");
  return Object.freeze(
    createConditionalObject({
      runId: requiredNumber(row, "run_id"),
      at: requiredString(row, "happened_at"),
      startedBy: StartedBySchema.parse(requiredString(row, "started_by")),
      state: optionalString(row, "skip_reason") === undefined ? runState(row) : ("skipped" as const),
    })
      .addOptional(sessionId === undefined ? undefined : { sessionId })
      .addOptional(startedAt === undefined ? undefined : { startedAt })
      .addOptional(finishedAt === undefined ? undefined : { finishedAt })
      .addOptional(detail === undefined ? undefined : { detail })
      .addOptional(reply === undefined ? undefined : { reply })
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

/** The last of everything for each trigger: the time it handled, the run, and the time it did not run. */
const LAST_RUNS = `SELECT last.trigger_name, newest.scheduled_at,
    fired.intent_id, fired.session_id, fired.fired_at, fired.result, fired.detail, fired.finished_at,
    skipped.skipped_at, skipped.skip_reason, intents.status AS intent_status
  FROM (
    SELECT trigger_name, MAX(run_id) AS newest,
      MAX(CASE WHEN fired_at IS NOT NULL THEN run_id END) AS fired,
      MAX(CASE WHEN skipped_at IS NOT NULL THEN run_id END) AS skipped
    FROM trigger_runs GROUP BY trigger_name
  ) AS last
  JOIN trigger_runs AS newest ON newest.run_id = last.newest
  LEFT JOIN trigger_runs AS fired ON fired.run_id = last.fired
  LEFT JOIN trigger_runs AS skipped ON skipped.run_id = last.skipped
  LEFT JOIN user_intents AS intents ON intents.intent_id = fired.intent_id
  ORDER BY last.trigger_name`;

/** A turn's messages have its id and then `:assistant`, so they are found by the key of the table. */
const HISTORY = `SELECT runs.*, COALESCE(runs.fired_at, runs.skipped_at) AS happened_at,
    intents.status AS intent_status, turns.admitted_at, sessions.session_id AS open_session_id,
    CASE WHEN runs.result = 'completed' THEN (
      SELECT messages.content FROM messages
      WHERE messages.message_id >= runs.turn_id || ':assistant'
        AND messages.message_id < runs.turn_id || ':assistant;'
        AND json_extract(messages.metadata_json, '$.presentation') IS NOT 'reasoning'
      ORDER BY messages.rowid DESC LIMIT 1
    ) END AS reply
  FROM trigger_runs AS runs
  LEFT JOIN user_intents AS intents ON intents.intent_id = runs.intent_id
  LEFT JOIN foreground_turns AS turns ON turns.turn_id = intents.target_turn_id
  LEFT JOIN sessions ON sessions.session_id = runs.session_id
    AND json_type(sessions.metadata_json, '$.deletedAt') IS NULL
  WHERE runs.trigger_name = ? ORDER BY runs.run_id DESC LIMIT ?`;

const decodeReceivedDelivery = (row: DatabaseRow): ReceivedDeliveryRecord =>
  Object.freeze({
    trigger: requiredString(row, "trigger_name"),
    deliveryId: requiredString(row, "delivery_id"),
    receivedAt: requiredString(row, "received_at"),
    intentId: requiredString(row, "intent_id"),
    body: Object.freeze({
      kind: "artifact_file" as const,
      artifactId: requiredString(row, "artifact_id"),
      path: requiredString(row, "path"),
      mediaType: requiredString(row, "media_type"),
    }),
  });

/** What happened to triggers and to the work they started. None of it repeats what a trigger's file says. */
export function createTriggerStateStore(database: WorkspaceDatabase): OperationalRepositories["triggers"] {
  const db = database.connection;
  const refusesDelivery = (trigger: string, deliveryId: string, maxWaiting: number) => {
    // One that was skipped never ran, so its sender may send it again.
    const known = db
      .prepare(`SELECT 1 FROM webhook_deliveries
         WHERE trigger_name = ? AND delivery_id = ? AND state != 'skipped'`)
      .get(trigger, deliveryId);
    if (known !== undefined) return "repeated";
    const waiting = db
      .prepare(`SELECT COUNT(*) AS waiting FROM webhook_deliveries AS deliveries
         LEFT JOIN user_intents AS intents ON intents.intent_id = deliveries.intent_id
         WHERE deliveries.trigger_name = ?
           AND (deliveries.state = 'received' OR (deliveries.state = 'admitted' AND intents.status = 'pending'))`)
      .get(trigger);
    return requiredNumber(waiting, "waiting") >= maxWaiting ? "full" : undefined;
  };
  return Object.freeze({
    listRuns: async () => db.prepare(LAST_RUNS).all().map(decodeRun),
    listHistory: async (name, limit) => db.prepare(HISTORY).all(name, limit).map(decodeHistory),
    isHandled: async ({ name, scheduledAt, intentId }) =>
      db
        .prepare(`SELECT 1 FROM trigger_runs
             WHERE trigger_name = ? AND started_by = 'schedule' AND scheduled_at = ?
           UNION ALL SELECT 1 FROM user_intents WHERE intent_id = ?`)
        .get(name, scheduledAt, intentId) !== undefined,
    hadDelivery: async (name, scheduledAt) =>
      db
        .prepare(`SELECT 1 FROM trigger_runs
           WHERE trigger_name = ?1 AND started_by = 'webhook' AND fired_at IS NOT NULL
             AND skipped_at IS NULL AND (?2 IS NULL OR scheduled_at = ?2)`)
        .get(name, scheduledAt ?? null) !== undefined,
    recordFire: async ({ name, startedBy, scheduledAt, intentId, sessionId, firedAt }) => {
      db.prepare(`INSERT INTO trigger_runs(
           trigger_name, started_by, scheduled_at, intent_id, session_id, fired_at
         ) SELECT ?1, ?2, ?3, ?4, ?5, ?6
           WHERE NOT EXISTS (SELECT 1 FROM trigger_runs WHERE intent_id = ?4)`).run(
        name,
        startedBy,
        scheduledAt,
        intentId,
        sessionId,
        firedAt,
      );
    },
    recordSkip: async ({ name, startedBy, scheduledAt, reason }) => {
      db.prepare(`INSERT INTO trigger_runs(trigger_name, started_by, scheduled_at, skipped_at, skip_reason)
         VALUES (?, ?, ?, ?, ?)`).run(name, startedBy, scheduledAt, scheduledAt, reason);
    },
    recordTakenBack: async ({ intentId, at, reason }) => {
      db.prepare("UPDATE trigger_runs SET skipped_at = ?, skip_reason = ? WHERE intent_id = ?").run(
        at,
        reason,
        intentId,
      );
    },
    recordResult: async ({ intentId, turnId, result, detail, finishedAt }) =>
      Number(
        db
          .prepare(`UPDATE trigger_runs SET result = ?, turn_id = ?, detail = ?, finished_at = ?
             WHERE intent_id = ?`)
          .run(result, turnId ?? null, detail ?? null, finishedAt, intentId).changes,
      ) > 0,
    recordLaterResult: async ({ sessionId, trigger, turnId, result, detail, finishedAt }) => {
      // The run whose turn this is, else the last one.
      db.prepare(`UPDATE trigger_runs SET result = ?1, turn_id = ?2, detail = ?3, finished_at = ?4
         WHERE run_id = COALESCE(
             (SELECT MAX(run_id) FROM trigger_runs WHERE session_id = ?5 AND turn_id = ?2),
             (SELECT MAX(run_id) FROM trigger_runs WHERE session_id = ?5 AND trigger_name = ?6)
           ) AND result IS NOT NULL`).run(result, turnId, detail, finishedAt, sessionId, trigger);
    },
    rename: async (from, to) =>
      database.transaction(() => {
        db.prepare("UPDATE trigger_runs SET trigger_name = ? WHERE trigger_name = ?").run(to, from);
        // What a deleted trigger of that name left gives way.
        db.prepare("DELETE FROM turn_reads WHERE trigger_name = ?").run(to);
        for (const table of ["webhook_deliveries", "webhook_refusals", "unread_results", "turn_reads"])
          db.prepare(`UPDATE OR REPLACE ${table} SET trigger_name = ? WHERE trigger_name = ?`).run(to, from);
        db.prepare(`UPDATE sessions SET
             title = CASE WHEN title = ?2 THEN ?1 ELSE title END,
             metadata_json = json_set(metadata_json, '$.trigger.name', ?1)
           WHERE json_extract(metadata_json, '$.trigger.name') = ?2`).run(to, from);
      }),
    deleteRuns: async ({ before, keep }) => {
      // The last run and the last skip of a trigger that is still there say what it did last, and
      // that of its schedule also says that a trigger for one time is done.
      db.prepare(`DELETE FROM trigger_runs
         WHERE COALESCE(finished_at, skipped_at, fired_at) < ?
           AND NOT EXISTS(SELECT 1 FROM user_intents WHERE user_intents.intent_id = trigger_runs.intent_id
             AND user_intents.status IN ('pending', 'dispatching'))
           AND NOT (
             trigger_name IN (SELECT value FROM json_each(?))
             AND run_id IN (SELECT MAX(run_id) FROM trigger_runs GROUP BY trigger_name, started_by, fired_at IS NULL)
           )`).run(before, JSON.stringify(keep));
      db.prepare("DELETE FROM webhook_refusals WHERE refused_at < ?").run(before);
    },
    recordRefusal: async ({ trigger, reason, at }) => {
      db.prepare(`INSERT INTO webhook_refusals(trigger_name, reason, refusals, refused_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(trigger_name, reason) DO UPDATE SET
           refusals = refusals + 1, refused_at = excluded.refused_at`).run(trigger, reason, at);
    },
    listRefusals: async () =>
      db
        .prepare("SELECT * FROM webhook_refusals ORDER BY refused_at DESC, trigger_name, reason")
        .all()
        .map((row) =>
          Object.freeze({
            trigger: requiredString(row, "trigger_name"),
            reason: RefusalSchema.parse(requiredString(row, "reason")),
            count: requiredNumber(row, "refusals"),
            at: requiredString(row, "refused_at"),
          }),
        ),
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
    checkDelivery: async ({ trigger, deliveryId, maxWaiting }) =>
      refusesDelivery(trigger, deliveryId, maxWaiting),
    recordDelivery: async ({ trigger, deliveryId, receivedAt, intentId, body, maxWaiting }) =>
      database.transaction(() => {
        const refusal = refusesDelivery(trigger, deliveryId, maxWaiting);
        if (refusal !== undefined) return refusal;
        db.prepare(`INSERT INTO webhook_deliveries(
             trigger_name, delivery_id, received_at, state, intent_id, artifact_id
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(trigger_name, delivery_id) DO UPDATE SET
             received_at = excluded.received_at, state = excluded.state,
             intent_id = excluded.intent_id, artifact_id = excluded.artifact_id`).run(
          trigger,
          deliveryId,
          receivedAt,
          body ? "received" : "skipped",
          intentId,
          body?.artifactId ?? null,
        );
        return undefined;
      }),
    listReceivedDeliveries: async () =>
      database.transaction(() => {
        // The process may have died right after it stored the item.
        db.prepare(`UPDATE webhook_deliveries SET state = 'admitted'
           WHERE state = 'received'
             AND EXISTS (SELECT 1 FROM user_intents WHERE user_intents.intent_id = webhook_deliveries.intent_id)`).run();
        return db
          .prepare(`SELECT deliveries.*, artifacts.path, artifacts.media_type
             FROM webhook_deliveries AS deliveries JOIN artifacts USING (artifact_id)
             WHERE deliveries.state = 'received' ORDER BY deliveries.received_at, deliveries.rowid`)
          .all()
          .map(decodeReceivedDelivery);
      }),
    settleDelivery: async (intentId, state) => {
      db.prepare("UPDATE webhook_deliveries SET state = ? WHERE intent_id = ?").run(state, intentId);
    },
    deleteDeliveries: async (before) => {
      db.prepare("DELETE FROM webhook_deliveries WHERE state != 'received' AND received_at < ?").run(before);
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
      db.prepare("DELETE FROM unattended_pause").run();
    },
    getSpend: async (since) => {
      const row = db
        .prepare(`SELECT TOTAL(dollars) AS dollars, CAST(TOTAL(unpriced_tokens) AS INTEGER) AS tokens
           FROM unattended_spend WHERE spent_at >= ?`)
        .get(since);
      return Object.freeze({
        dollars: requiredNumber(row, "dollars"),
        unpricedTokens: requiredNumber(row, "tokens"),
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
      }),
  } satisfies OperationalRepositories["triggers"]);
}
