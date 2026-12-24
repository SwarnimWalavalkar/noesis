-- What a running turn needs to go on after the process that ran it is gone. The rows are recovery state
-- and nothing else: they are deleted when the turn settles or is interrupted, and no history, search,
-- or learning reads them. Header and writes are opaque here. Only the agent runtime knows their form.
-- run_id is the id of a foreground turn. It is not a reference, so that other kinds of runs fit too.
CREATE TABLE run_journals (
  run_id TEXT PRIMARY KEY,
  header TEXT NOT NULL,
  resumes INTEGER NOT NULL DEFAULT 0 CHECK (resumes >= 0),
  written_at TEXT NOT NULL
) STRICT;
CREATE TABLE run_journal_entries (
  run_id TEXT NOT NULL REFERENCES run_journals(run_id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position > 0),
  writes TEXT NOT NULL,
  PRIMARY KEY (run_id, position)
) STRICT;
