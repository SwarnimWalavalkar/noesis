import { createConditionalObject } from "@noesis/domain";
import { z } from "zod";
import {
  type DatabaseRow,
  optionalString,
  requiredNumber,
  requiredString,
  type WorkspaceDatabase,
} from "./database.ts";
import { decodeToolCall } from "./decoders.ts";
import {
  type OperationalRepositories,
  PER_TURN_REFLECTION_KEY,
  REFLECTION_TRIGGER,
  type SettledTurnRecord,
  type TurnWindow,
} from "./types.ts";

const PASS_SESSION = `json_extract(sessions.metadata_json, '$.trigger.name') IS '${REFLECTION_TRIGGER}'`;
/** A turn that the reflection trigger started. Any other turn in the session of a pass is not one. */
export const PASS_TURN = `(${PASS_SESSION} AND NOT EXISTS (
  SELECT 1 FROM messages AS prompt
  WHERE prompt.message_id = turns.turn_id || ':user' AND json_extract(prompt.metadata_json, '$.origin') IS NOT 'trigger'))`;
/** The job of reflection after each turn, for the mode that has it. */
const PER_TURN_JOB = `jobs.idempotency_key
  = '${PER_TURN_REFLECTION_KEY}:' || turns.session_id || ':' || turns.turn_id`;
/** A pass leaves out what that mode already learned from. A look back since a time does not. */
const NOT_LEARNED = `NOT EXISTS (SELECT 1 FROM jobs WHERE ${PER_TURN_JOB} AND jobs.status = 'completed')`;
/**
 * A turn that the trigger itself started, in a session of its own or in one that it wakes. A run that
 * read those would find its own work new each time. The recorded run says which trigger it was, because
 * another one may wake the same session. The session says it only when that record is gone.
 */
const STARTED_BY_TRIGGER = `COALESCE(
  (SELECT runs.trigger_name FROM messages AS prompt
    JOIN trigger_runs AS runs ON runs.intent_id = json_extract(prompt.metadata_json, '$.sourceIntentId')
    WHERE prompt.message_id = turns.turn_id || ':user'),
  CASE WHEN EXISTS (
    SELECT 1 FROM messages AS prompt
    WHERE prompt.message_id = turns.turn_id || ':user' AND json_extract(prompt.metadata_json, '$.origin') IS NOT 'trigger')
  THEN NULL ELSE json_extract(sessions.metadata_json, '$.trigger.name') END) IS ?`;

/** A turn that only started a Program in place of the model says nothing to learn from. */
const SPOKE = "NOT EXISTS (SELECT 1 FROM tool_calls WHERE tool_call_id = turns.turn_id || ':program')";

/** Settled turns after a place in their order, of sessions that still exist. An index finds them. */
const windowQuery = ({ after = 0, since, project, sessionId, reader }: TurnWindow) => {
  const conditions: (readonly [string, ...string[]])[] = [
    ...(since === undefined ? [] : [["turns.settled_at >= ?", since] as const]),
    ...(project === undefined ? [] : [["sessions.project_root = ?", project] as const]),
    ...(sessionId === undefined ? [] : [["turns.session_id = ?", sessionId] as const]),
    ...(reader === undefined ? [] : [[`NOT (${STARTED_BY_TRIGGER})`, reader] as const]),
    ...(reader === REFLECTION_TRIGGER && since === undefined ? [[NOT_LEARNED] as const] : []),
  ];
  return {
    from: `foreground_turns AS turns JOIN sessions ON sessions.session_id = turns.session_id
      WHERE turns.settled_sequence > ? AND json_type(sessions.metadata_json, '$.deletedAt') IS NULL
      AND ${SPOKE}
      ${conditions.map(([condition]) => `AND ${condition}`).join(" ")}`,
    bind: [after, ...conditions.flatMap(([, ...values]) => values)],
  };
};

const decodeTurn = (row: DatabaseRow): SettledTurnRecord =>
  Object.freeze(
    createConditionalObject({
      turnId: requiredString(row, "turn_id"),
      sessionId: requiredString(row, "session_id"),
      sequence: requiredNumber(row, "settled_sequence"),
      settledAt: requiredString(row, "settled_at"),
      status: z.enum(["completed", "aborted", "failed"]).parse(requiredString(row, "status")),
    })
      .addOptional(
        optionalString(row, "outcome_id") === undefined
          ? undefined
          : { outcomeId: requiredString(row, "outcome_id") },
      )
      .finish(),
  );

/** The settled turns of the home, and how far the runs of each trigger read them. */
export function createTurnReadStore(database: WorkspaceDatabase): OperationalRepositories["turnReads"] {
  const db = database.connection;
  return Object.freeze({
    list: async ({ limit, ...window }) => {
      const { from, bind } = windowQuery(window);
      return db
        .prepare(`SELECT turns.* FROM ${from} ORDER BY turns.settled_sequence LIMIT ?`)
        .all(...bind, limit)
        .map(decodeTurn);
    },
    count: async (window) => {
      const { from, bind } = windowQuery(window);
      return requiredNumber(db.prepare(`SELECT COUNT(*) AS count FROM ${from}`).get(...bind), "count");
    },
    turnAt: async (sequence) => {
      const row = db.prepare("SELECT * FROM foreground_turns WHERE settled_sequence = ?").get(sequence);
      return row === undefined ? undefined : decodeTurn(row);
    },
    previousTurn: async (turn) => {
      const row = db
        .prepare(`SELECT * FROM foreground_turns WHERE session_id = ? AND settled_sequence < ?
          ORDER BY settled_sequence DESC LIMIT 1`)
        .get(turn.sessionId, turn.sequence);
      return row === undefined ? undefined : decodeTurn(row);
    },
    sequenceOf: async (turnId) => {
      const row = db.prepare("SELECT settled_sequence FROM foreground_turns WHERE turn_id = ?").get(turnId);
      return row?.["settled_sequence"] == null ? undefined : requiredNumber(row, "settled_sequence");
    },
    lastBefore: async (time) =>
      requiredNumber(
        db
          .prepare(`SELECT COALESCE(MAX(settled_sequence), 0) AS sequence FROM foreground_turns
            WHERE settled_at < ?`)
          .get(time),
        "sequence",
      ),
    readTo: async (trigger, project = "") => {
      const row = db
        .prepare("SELECT read_to FROM turn_reads WHERE trigger_name = ? AND project_root = ?")
        .get(trigger, project);
      return row === undefined ? undefined : requiredNumber(row, "read_to");
    },
    startAt: async (trigger, project, readTo) => {
      db.prepare(`INSERT INTO turn_reads(trigger_name, project_root, read_to) VALUES (?, ?, ?)
        ON CONFLICT(trigger_name, project_root) DO NOTHING`).run(trigger, project ?? "", readTo);
    },
    // CROSS JOIN keeps this order, which starts with the few new turns and not with every call.
    listRunCalls: async ({ trigger, tool, after = 0 }) =>
      db
        .prepare(`SELECT calls.* FROM foreground_turns AS turns
          CROSS JOIN sessions ON sessions.session_id = turns.session_id
          CROSS JOIN tool_calls AS calls ON calls.session_id = turns.session_id AND calls.turn_id = turns.turn_id
          WHERE turns.settled_sequence > ? AND ${STARTED_BY_TRIGGER}
            AND json_type(sessions.metadata_json, '$.trigger.dryRun') IS NULL
            AND calls.tool_name = ? AND calls.status = 'completed'
          ORDER BY turns.settled_sequence, calls.action_sequence`)
        .all(after, trigger, tool)
        .map(decodeToolCall),
    // Two runs of a webhook may end in another order than they read.
    complete: async ({ trigger, project = "", readTo, turnId, turns, finishedAt }) => {
      db.prepare(`INSERT INTO turn_reads(trigger_name, project_root, read_to, turn_id, turns, finished_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(trigger_name, project_root) DO UPDATE SET
            read_to = excluded.read_to, turn_id = excluded.turn_id,
            turns = excluded.turns, finished_at = excluded.finished_at
          WHERE excluded.read_to > turn_reads.read_to`).run(
        trigger,
        project,
        readTo,
        turnId,
        turns,
        finishedAt,
      );
    },
    // Reflection can be asked for without its file, so its place stays.
    forget: async (keep) => {
      db.prepare(`DELETE FROM turn_reads
        WHERE trigger_name <> ? AND trigger_name NOT IN (SELECT value FROM json_each(?))`).run(
        REFLECTION_TRIGGER,
        JSON.stringify(keep),
      );
    },
  } satisfies OperationalRepositories["turnReads"]);
}

/** Whether the home got its reflection trigger, and what its last pass read. */
export function createReflectionStateStore(
  database: WorkspaceDatabase,
): OperationalRepositories["reflection"] {
  const db = database.connection;
  return Object.freeze({
    get: async () => {
      const row = db
        .prepare(`SELECT * FROM reflection_state JOIN turn_reads
          ON turn_reads.trigger_name = ? AND turn_reads.project_root = ''`)
        .get(REFLECTION_TRIGGER);
      if (row === undefined) return undefined;
      const turnId = optionalString(row, "turn_id");
      return Object.freeze(
        createConditionalObject({
          seededAt: requiredString(row, "seeded_at"),
          covered: requiredNumber(row, "read_to"),
        })
          .addOptional(
            turnId === undefined
              ? undefined
              : {
                  lastPass: {
                    turnId,
                    turns: requiredNumber(row, "turns"),
                    finishedAt: requiredString(row, "finished_at"),
                  },
                },
          )
          .finish(),
      );
    },
    seed: async (seededAt) =>
      database.transaction(() => {
        db.prepare("INSERT INTO reflection_state(singleton, seeded_at) VALUES (1, ?)").run(seededAt);
        db.prepare(`INSERT INTO turn_reads(trigger_name, project_root, read_to) VALUES (?, '', COALESCE(
            (SELECT MIN(turns.settled_sequence) - 1 FROM jobs JOIN foreground_turns AS turns ON ${PER_TURN_JOB}
              WHERE jobs.status <> 'completed'),
            (SELECT MAX(settled_sequence) FROM foreground_turns),
            0))`).run(REFLECTION_TRIGGER);
      }),
  } satisfies OperationalRepositories["reflection"]);
}
