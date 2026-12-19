-- A session whose directory was moved or renamed can go on in another one. Each move is recorded here
-- first, and is the only thing that lets a session's project change.
CREATE TABLE session_project_moves (
  move_id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  from_root TEXT NOT NULL CHECK (length(from_root) > 0),
  to_root TEXT NOT NULL CHECK (length(to_root) > 0 AND to_root <> from_root),
  moved_at TEXT NOT NULL
) STRICT;
CREATE INDEX session_project_moves_session ON session_project_moves(session_id, move_id);

CREATE TRIGGER session_project_moves_immutable
BEFORE UPDATE ON session_project_moves
BEGIN
  SELECT RAISE(ABORT, 'Session project moves are immutable');
END;

DROP TRIGGER session_project_immutable;
CREATE TRIGGER session_project_needs_move
BEFORE UPDATE OF project_root
ON sessions
WHEN OLD.project_root IS NOT NEW.project_root
  AND NOT EXISTS (
    SELECT 1 FROM session_project_moves AS move
    WHERE move.move_id = (SELECT MAX(move_id) FROM session_project_moves WHERE session_id = OLD.session_id)
      AND move.from_root IS OLD.project_root
      AND move.to_root IS NEW.project_root
  )
BEGIN
  SELECT RAISE(ABORT, 'Session project changes only with a recorded move');
END;
