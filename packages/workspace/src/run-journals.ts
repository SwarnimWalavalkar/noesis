import type { DatabaseSync } from "node:sqlite";
import { parseJson, requiredNumber, requiredString, type WorkspaceDatabase } from "./database.ts";
import type { OperationalRepositories } from "./types.ts";

/** Deletes what a run kept to go on after a crash. The caller settles the run in the same transaction. */
export function closeRun(
  db: DatabaseSync,
  run: { readonly turnId: string } | { readonly taskId: string; readonly agentId: string },
  closedAt: string,
): void {
  const [runId, asker, askerId] =
    "turnId" in run
      ? // A subagent of the turn asks for itself and may outlive it.
        [run.turnId, "turn_id = ? AND subagent_id IS NULL", run.turnId]
      : [run.taskId, "subagent_id = ?", run.agentId];
  db.prepare("DELETE FROM run_journals WHERE run_id = ?").run(runId);
  db.prepare(`UPDATE action_reviews SET user_decision = 'cancelled', user_decided_at = ?
     WHERE ${asker} AND verdict = 'flag' AND user_decision IS NULL`).run(closedAt, askerId);
}

/** The recovery state of running turns and subagent tasks. See the migration for what it is and is not. */
export function createRunJournalStore(database: WorkspaceDatabase): OperationalRepositories["runJournals"] {
  const db = database.connection;
  const insertEntry = db.prepare(`INSERT INTO run_journal_entries(run_id, position, writes)
     SELECT run_id, (SELECT COALESCE(MAX(position), 0) + 1 FROM run_journal_entries WHERE run_id = ?), ?
     FROM run_journals WHERE run_id = ?`);
  const touch = db.prepare("UPDATE run_journals SET written_at = ? WHERE run_id = ?");
  return Object.freeze({
    open: async ({ runId, header, writes, writtenAt }) =>
      database.transaction(() => {
        db.prepare("INSERT INTO run_journals(run_id, header, written_at) VALUES (?, ?, ?)").run(
          runId,
          JSON.stringify(header),
          writtenAt,
        );
        insertEntry.run(runId, JSON.stringify(writes), runId);
      }),
    append: async ({ runId, writes, writtenAt }) =>
      database.transaction(() => {
        insertEntry.run(runId, JSON.stringify(writes), runId);
        touch.run(writtenAt, runId);
      }),
    read: async (runId) => {
      const row = db.prepare("SELECT * FROM run_journals WHERE run_id = ?").get(runId);
      if (row === undefined) return undefined;
      return Object.freeze({
        header: parseJson(requiredString(row, "header")),
        writtenAt: requiredString(row, "written_at"),
        entries: Object.freeze(
          db
            .prepare("SELECT writes FROM run_journal_entries WHERE run_id = ? ORDER BY position")
            .all(runId)
            .map((entry) => parseJson(requiredString(entry, "writes"))),
        ),
      });
    },
    countResume: async (runId) =>
      requiredNumber(
        db
          .prepare("UPDATE run_journals SET resumes = resumes + 1 WHERE run_id = ? RETURNING resumes")
          .get(runId),
        "resumes",
      ),
    delete: async (runId) => void db.prepare("DELETE FROM run_journals WHERE run_id = ?").run(runId),
    listTurns: async () =>
      db
        .prepare(`SELECT turns.turn_id, turns.session_id FROM run_journals AS journals
           JOIN foreground_turns AS turns ON turns.turn_id = journals.run_id AND turns.status = 'running'
           ORDER BY turns.admitted_at, turns.turn_id`)
        .all()
        .map((row) =>
          Object.freeze({
            turnId: requiredString(row, "turn_id"),
            sessionId: requiredString(row, "session_id"),
          }),
        ),
  });
}
