-- The order in which turns settled. The wall clock can be set back, and this number cannot.
ALTER TABLE foreground_turns ADD COLUMN settled_sequence INTEGER;
UPDATE foreground_turns SET settled_sequence = ranked.position
FROM (
  SELECT turn_id, ROW_NUMBER() OVER (ORDER BY settled_at, turn_id) AS position
  FROM foreground_turns WHERE settled_at IS NOT NULL
) AS ranked
WHERE ranked.turn_id = foreground_turns.turn_id;
DROP INDEX foreground_turns_settled;
CREATE UNIQUE INDEX foreground_turns_settled ON foreground_turns(settled_sequence);
CREATE TRIGGER foreground_turns_settled_by_update AFTER UPDATE OF settled_at ON foreground_turns
WHEN NEW.settled_at IS NOT NULL AND NEW.settled_sequence IS NULL
BEGIN
  UPDATE foreground_turns
  SET settled_sequence = (SELECT COALESCE(MAX(settled_sequence), 0) + 1 FROM foreground_turns)
  WHERE turn_id = NEW.turn_id;
END;
CREATE TRIGGER foreground_turns_settled_by_insert AFTER INSERT ON foreground_turns
WHEN NEW.settled_at IS NOT NULL AND NEW.settled_sequence IS NULL
BEGIN
  UPDATE foreground_turns
  SET settled_sequence = (SELECT COALESCE(MAX(settled_sequence), 0) + 1 FROM foreground_turns)
  WHERE turn_id = NEW.turn_id;
END;

-- The cursor is that number. 0 is before every turn.
CREATE TABLE reflection_state_v2 (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  -- The file is written once. Who deletes it since then is not given another.
  seeded_at TEXT NOT NULL,
  -- The last settled turn a completed pass covered.
  covered_sequence INTEGER NOT NULL CHECK (covered_sequence >= 0),
  pass_turn_id TEXT,
  pass_covered_turns INTEGER CHECK (pass_covered_turns >= 0),
  pass_finished_at TEXT,
  CHECK ((pass_turn_id IS NULL) = (pass_finished_at IS NULL)),
  CHECK ((pass_turn_id IS NULL) = (pass_covered_turns IS NULL))
) STRICT;
INSERT INTO reflection_state_v2
SELECT singleton, seeded_at,
  COALESCE((SELECT settled_sequence FROM foreground_turns WHERE turn_id = covered_turn_id), 0),
  pass_turn_id, pass_covered_turns, pass_finished_at
FROM reflection_state;
DROP TABLE reflection_state;
ALTER TABLE reflection_state_v2 RENAME TO reflection_state;

-- An action that needs the user's decision is something to tell them at once.
CREATE TABLE unread_results_v3 (
  session_id TEXT UNIQUE REFERENCES sessions(session_id) ON DELETE CASCADE,
  trigger_name TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'failed', 'message', 'approval')),
  preview TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  CHECK (session_id IS NOT NULL OR trigger_name IS NOT NULL)
) STRICT;
INSERT INTO unread_results_v3(session_id, trigger_name, outcome, preview, finished_at)
SELECT session_id, trigger_name, outcome, preview, finished_at FROM unread_results;
DROP TABLE unread_results;
ALTER TABLE unread_results_v3 RENAME TO unread_results;
CREATE UNIQUE INDEX unread_results_without_session ON unread_results(trigger_name) WHERE session_id IS NULL;
