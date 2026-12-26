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
} from "./types.ts";

const PASS_SESSION = `json_extract(sessions.metadata_json, '$.trigger.name') IS '${REFLECTION_TRIGGER}'`;
/** A turn that the reflection trigger started. Any other turn in the session of a pass is not one. */
export const PASS_TURN = `(${PASS_SESSION} AND NOT EXISTS (
  SELECT 1 FROM messages AS prompt
  WHERE prompt.message_id = turns.turn_id || ':user' AND json_extract(prompt.metadata_json, '$.origin') IS NOT 'trigger'))`;
/** Settled turns after a cursor, of sessions that still exist. The index on the sequence finds them. */
const REFLECTED_TURNS = `foreground_turns AS turns JOIN sessions ON sessions.session_id = turns.session_id
  WHERE turns.settled_sequence > ?
    AND json_type(sessions.metadata_json, '$.deletedAt') IS NULL
    AND NOT ${PASS_TURN}`;
/** The job of reflection after each turn, for the mode that has it. */
const PER_TURN_JOB = `jobs.idempotency_key
  = '${PER_TURN_REFLECTION_KEY}:' || turns.session_id || ':' || turns.turn_id`;
/** A pass leaves out what that mode already learned from. A look back since a time does not. */
const NOT_LEARNED = `AND NOT EXISTS (SELECT 1 FROM jobs WHERE ${PER_TURN_JOB} AND jobs.status = 'completed')`;

const windowQuery = ({ since }: { readonly since?: string | undefined }) =>
  since === undefined
    ? { where: `${REFLECTED_TURNS} ${NOT_LEARNED}`, bind: [] }
    : { where: `${REFLECTED_TURNS} AND turns.settled_at >= ?`, bind: [since] };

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

/** How far reflection read. What it changed is recorded where every other change is. */
export function createReflectionStateStore(
  database: WorkspaceDatabase,
): OperationalRepositories["reflection"] {
  const db = database.connection;
  return Object.freeze({
    get: async () => {
      const row = db.prepare("SELECT * FROM reflection_state").get();
      if (row === undefined) return undefined;
      const passTurnId = optionalString(row, "pass_turn_id");
      return Object.freeze(
        createConditionalObject({
          seededAt: requiredString(row, "seeded_at"),
          covered: requiredNumber(row, "covered_sequence"),
        })
          .addOptional(
            passTurnId === undefined
              ? undefined
              : {
                  lastPass: {
                    turnId: passTurnId,
                    turns: requiredNumber(row, "pass_covered_turns"),
                    finishedAt: requiredString(row, "pass_finished_at"),
                  },
                },
          )
          .finish(),
      );
    },
    seed: async (seededAt) => {
      db.prepare(`INSERT INTO reflection_state(singleton, seeded_at, covered_sequence) VALUES (1, ?, COALESCE(
          (SELECT MIN(turns.settled_sequence) - 1 FROM jobs JOIN foreground_turns AS turns ON ${PER_TURN_JOB}
            WHERE jobs.status <> 'completed'),
          (SELECT MAX(settled_sequence) FROM foreground_turns),
          0))`).run(seededAt);
    },
    listTurns: async ({ after = 0, since, limit }) => {
      const { where, bind } = windowQuery({ since });
      return db
        .prepare(`SELECT turns.* FROM ${where} ORDER BY turns.settled_sequence LIMIT ?`)
        .all(after, ...bind, limit)
        .map(decodeTurn);
    },
    countTurns: async ({ after = 0, since }) => {
      const { where, bind } = windowQuery({ since });
      return requiredNumber(
        db.prepare(`SELECT COUNT(*) AS count FROM ${where}`).get(after, ...bind),
        "count",
      );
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
    // CROSS JOIN keeps this order, which starts with the few new turns and not with every call.
    listPassCalls: async ({ tool, after = 0 }) =>
      db
        .prepare(`SELECT calls.* FROM foreground_turns AS turns
          CROSS JOIN sessions ON sessions.session_id = turns.session_id
          CROSS JOIN tool_calls AS calls ON calls.session_id = turns.session_id AND calls.turn_id = turns.turn_id
          WHERE turns.settled_sequence > ? AND ${PASS_TURN}
            AND json_type(sessions.metadata_json, '$.trigger.dryRun') IS NULL
            AND calls.tool_name = ? AND calls.status = 'completed'
          ORDER BY turns.settled_sequence, calls.action_sequence`)
        .all(after, tool)
        .map(decodeToolCall),
    completePass: async ({ turnId, covered, turns, finishedAt }) => {
      db.prepare(`UPDATE reflection_state SET
          covered_sequence = ?, pass_turn_id = ?, pass_covered_turns = ?, pass_finished_at = ?`).run(
        covered,
        turnId,
        turns,
        finishedAt,
      );
    },
  } satisfies OperationalRepositories["reflection"]);
}
