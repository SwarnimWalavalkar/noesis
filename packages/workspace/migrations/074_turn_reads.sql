-- How far the runs of each trigger read the turns of this home. Reflection is one of these triggers.
-- A run that reads one project has a place of its own for it. No project is ''.
CREATE TABLE turn_reads (
  trigger_name TEXT NOT NULL,
  project_root TEXT NOT NULL,
  -- The last settled turn that a completed run was shown, or the one before the start of the first run.
  -- 0 is before every turn.
  read_to INTEGER NOT NULL CHECK (read_to >= 0),
  -- The run that read last, how many turns it read, and when it ended. Missing before the first one.
  turn_id TEXT,
  turns INTEGER CHECK (turns >= 0),
  finished_at TEXT,
  PRIMARY KEY (trigger_name, project_root),
  CHECK ((turn_id IS NULL) = (finished_at IS NULL)),
  CHECK ((turn_id IS NULL) = (turns IS NULL))
) STRICT, WITHOUT ROWID;
INSERT INTO turn_reads
SELECT 'reflect', '', covered_sequence, pass_turn_id, pass_covered_turns, pass_finished_at
FROM reflection_state;

-- What is left says only that the home got its reflection trigger.
CREATE TABLE reflection_state_v3 (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  -- The file is written once. Who deletes it since then is not given another.
  seeded_at TEXT NOT NULL
) STRICT;
INSERT INTO reflection_state_v3 SELECT singleton, seeded_at FROM reflection_state;
DROP TABLE reflection_state;
ALTER TABLE reflection_state_v3 RENAME TO reflection_state;
