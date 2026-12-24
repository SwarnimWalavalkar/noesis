-- A session that an older Noesis made in this home has no project recorded. Filling that in is not a
-- move, so it needs no recorded one. Every other change of a session's project still does.
DROP TRIGGER session_project_needs_move;
CREATE TRIGGER session_project_needs_move
BEFORE UPDATE OF project_root
ON sessions
WHEN OLD.project_root IS NOT NULL
  AND OLD.project_root IS NOT NEW.project_root
  AND NOT EXISTS (
    SELECT 1 FROM session_project_moves AS move
    WHERE move.move_id = (SELECT MAX(move_id) FROM session_project_moves WHERE session_id = OLD.session_id)
      AND move.from_root IS OLD.project_root
      AND move.to_root IS NEW.project_root
  )
BEGIN
  SELECT RAISE(ABORT, 'Session project changes only with a recorded move');
END;
