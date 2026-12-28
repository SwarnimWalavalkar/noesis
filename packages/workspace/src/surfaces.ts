import { createConditionalObject } from "@noesis/domain";
import { z } from "zod";
import { type DatabaseRow, optionalString, requiredString, type WorkspaceDatabase } from "./database.ts";
import type { OperationalRepositories, SurfaceItemRecord, SurfaceMessageRecord } from "./types.ts";

function decodeMessage(row: DatabaseRow): SurfaceMessageRecord {
  const turnId = optionalString(row, "turn_id");
  const conversation = optionalString(row, "conversation");
  const requestId = optionalString(row, "request_id");
  const platformId = optionalString(row, "platform_id");
  const error = optionalString(row, "error");
  const settledAt = optionalString(row, "settled_at");
  return Object.freeze(
    createConditionalObject({
      messageId: requiredString(row, "message_id"),
      surface: requiredString(row, "surface"),
      sessionId: requiredString(row, "session_id"),
      text: requiredString(row, "text"),
      status: z.enum(["pending", "delivered", "failed"]).parse(requiredString(row, "status")),
      createdAt: requiredString(row, "created_at"),
    })
      .addOptional(turnId === undefined ? undefined : { turnId })
      .addOptional(conversation === undefined ? undefined : { conversation })
      .addOptional(requestId === undefined ? undefined : { requestId })
      .addOptional(platformId === undefined ? undefined : { platformId })
      .addOptional(error === undefined ? undefined : { error })
      .addOptional(settledAt === undefined ? undefined : { settledAt })
      .finish(),
  );
}

function decodeItem(row: DatabaseRow): SurfaceItemRecord {
  const turnId = optionalString(row, "target_turn_id");
  return Object.freeze(
    createConditionalObject({
      intentId: requiredString(row, "intent_id"),
      sessionId: requiredString(row, "session_id"),
      surface: requiredString(row, "surface"),
      conversation: requiredString(row, "surface_conversation"),
      waits: requiredString(row, "status") === "pending",
    })
      .addOptional(turnId === undefined ? undefined : { turnId })
      .finish(),
  );
}

/** The id of the message that carries the answer of a turn, so that a turn answers once. */
export const surfaceReplyId = (turnId: string): string => `reply:${turnId}`;

/** A session that was deleted is kept for its records, and counts as none here. */
const OPEN_SESSION = "json_type(sessions.metadata_json, '$.deletedAt') IS NULL";

/** The owners of the surfaces and the queue of messages for them. See the migration for the columns. */
export function createSurfaceStore(database: WorkspaceDatabase): OperationalRepositories["surfaces"] {
  const db = database.connection;
  const get = (messageId: string): SurfaceMessageRecord | undefined => {
    const row = db.prepare("SELECT * FROM surface_messages WHERE message_id = ?").get(messageId);
    return row === undefined ? undefined : decodeMessage(row);
  };
  const byRequest = (requestId: string): SurfaceMessageRecord | undefined => {
    const row = db.prepare("SELECT * FROM surface_messages WHERE request_id = ?").get(requestId);
    return row === undefined ? undefined : decodeMessage(row);
  };
  /** One text of the first row, or nothing when there is no row. */
  const textOf = (row: DatabaseRow | undefined, field: string): string | undefined =>
    row === undefined ? undefined : optionalString(row, field);
  const owner = (surface: string): string | undefined =>
    textOf(db.prepare("SELECT owner FROM surface_owners WHERE surface = ?").get(surface), "owner");
  return Object.freeze({
    owner: async (surface) => owner(surface),
    setOwner: async ({ surface, owner: next, at }) =>
      database.transaction(() => {
        if ((owner(surface) ?? null) === next) return false;
        if (next === null) db.prepare("DELETE FROM surface_owners WHERE surface = ?").run(surface);
        else
          db.prepare(`INSERT INTO surface_owners(surface, owner, set_at) VALUES (?, ?, ?)
            ON CONFLICT(surface) DO UPDATE SET owner = excluded.owner, set_at = excluded.set_at`).run(
            surface,
            next,
            at,
          );
        db.prepare(`UPDATE surface_messages SET status = 'failed', settled_at = ?,
            error = 'The owner of this surface changed before it was shown.'
          WHERE surface = ? AND status = 'pending'`).run(at, surface);
        return true;
      }),
    enqueue: async (message) =>
      database.transaction(() => {
        const earlier =
          get(message.messageId) ??
          (message.requestId === undefined ? undefined : byRequest(message.requestId));
        if (earlier !== undefined) return { message: earlier, created: false };
        // Where its session was last shown on this surface, or where the owner last wrote to it.
        const place =
          message.conversation ??
          textOf(
            db
              .prepare(`SELECT conversation, at FROM (
                  SELECT conversation, created_at AS at FROM surface_messages
                    WHERE surface = ?1 AND session_id = ?2 AND conversation IS NOT NULL AND status != 'failed'
                  UNION ALL
                  SELECT surface_conversation AS conversation, created_at AS at FROM user_intents
                    WHERE surface = ?1 AND session_id = ?2
                ) ORDER BY at DESC LIMIT 1`)
              .get(message.surface, message.sessionId),
            "conversation",
          );
        db.prepare(`INSERT INTO surface_messages(message_id, surface, session_id, turn_id, conversation, text,
            request_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
          message.messageId,
          message.surface,
          message.sessionId,
          message.turnId ?? null,
          place ?? null,
          message.text,
          message.requestId ?? null,
          message.createdAt,
        );
        const created = get(message.messageId);
        if (!created) throw new Error(`Surface message ${message.messageId} disappeared after it was queued`);
        return { message: created, created: true };
      }),
    get: async (messageId) => get(messageId),
    waiting: async (surface) =>
      db
        .prepare(`SELECT * FROM surface_messages WHERE surface = ? AND status = 'pending'
          ORDER BY created_at, rowid`)
        .all(surface)
        .map(decodeMessage),
    settle: async ({ messageId, result, at }) =>
      database.transaction(() => {
        if (result.status === "delivered")
          db.prepare(`UPDATE surface_messages SET status = 'delivered', conversation = ?, platform_id = ?,
              settled_at = ? WHERE message_id = ? AND status = 'pending'`).run(
            result.conversation,
            result.platformId,
            at,
            messageId,
          );
        else
          db.prepare(`UPDATE surface_messages SET status = 'failed', error = ?, settled_at = ?
            WHERE message_id = ? AND status = 'pending'`).run(result.error, at, messageId);
        return get(messageId);
      }),
    closeRequests: async ({ requestId, error, at }) => {
      db.prepare(`UPDATE surface_messages SET status = 'failed', error = ?1, settled_at = ?2
        WHERE status = 'pending' AND request_id IS NOT NULL AND (?3 IS NULL OR request_id = ?3)`).run(
        error,
        at,
        requestId ?? null,
      );
    },
    sessionFor: async ({ surface, conversation, replyTo }) => {
      const answered =
        replyTo === undefined
          ? undefined
          : db
              .prepare(`SELECT session_id FROM surface_messages JOIN sessions USING (session_id)
                WHERE surface = ? AND conversation = ? AND platform_id = ? AND ${OPEN_SESSION}
                ORDER BY surface_messages.created_at DESC LIMIT 1`)
              .get(surface, conversation, replyTo);
      const last =
        answered ??
        db
          .prepare(`SELECT session_id FROM (
              SELECT session_id, created_at AS at FROM surface_messages
                WHERE surface = ?1 AND conversation = ?2 AND status != 'failed'
              UNION ALL
              SELECT session_id, created_at AS at FROM user_intents
                WHERE surface = ?1 AND surface_conversation = ?2 AND status != 'withdrawn'
            ) JOIN sessions USING (session_id) WHERE ${OPEN_SESSION} ORDER BY at DESC LIMIT 1`)
          .get(surface, conversation);
      return textOf(last, "session_id");
    },
    item: async (intentId) => {
      const row = db
        .prepare("SELECT * FROM user_intents WHERE intent_id = ? AND surface IS NOT NULL")
        .get(intentId);
      return row === undefined ? undefined : decodeItem(row);
    },
    unanswered: async () =>
      db
        .prepare(`SELECT user_intents.* FROM user_intents
            JOIN foreground_turns ON foreground_turns.turn_id = user_intents.target_turn_id
            JOIN sessions ON sessions.session_id = user_intents.session_id
          WHERE user_intents.surface IS NOT NULL AND foreground_turns.status != 'running' AND ${OPEN_SESSION}
            AND NOT EXISTS (SELECT 1 FROM surface_messages
              WHERE message_id = ? || user_intents.target_turn_id)`)
        .all(surfaceReplyId(""))
        .map(decodeItem),
  } satisfies OperationalRepositories["surfaces"]);
}
