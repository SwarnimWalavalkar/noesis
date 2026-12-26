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
  TriggerRunRecord,
  UnreadResultRecord,
} from "./types.ts";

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
