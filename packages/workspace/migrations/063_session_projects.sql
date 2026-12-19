-- The directory a session works in, on this machine. NULL means the home's own workspace directory.
ALTER TABLE sessions
  ADD COLUMN project_root TEXT CHECK (
    project_root IS NULL OR length(project_root) > 0
  );

-- Until now a session's project was recorded only in the frozen plan of each of its turns.
UPDATE sessions SET project_root = (
  SELECT json_extract(plan.plan_json, '$.project.root')
  FROM frozen_turn_plans AS plan
  WHERE plan.session_id = sessions.session_id
    AND json_extract(plan.plan_json, '$.project.root') <> ''
  ORDER BY plan.created_at DESC, plan.plan_id DESC
  LIMIT 1
);

-- A session that never ran a turn of its own worked where the one it came from did.
WITH RECURSIVE inherited(session_id, project_root) AS (
  SELECT session_id, project_root FROM sessions WHERE project_root IS NOT NULL
  UNION
  SELECT child.session_id, inherited.project_root
  FROM sessions AS child JOIN inherited ON child.parent_session_id = inherited.session_id
  WHERE child.project_root IS NULL
)
UPDATE sessions SET project_root = inherited.project_root
FROM inherited
WHERE inherited.session_id = sessions.session_id AND sessions.project_root IS NULL;

-- The rest belong to the home's only project, when it has only ever had one.
UPDATE sessions SET project_root = (SELECT MIN(project_root) FROM sessions)
WHERE project_root IS NULL
  AND (SELECT COUNT(DISTINCT project_root) FROM sessions) = 1;

CREATE TRIGGER session_project_immutable
BEFORE UPDATE OF project_root
ON sessions
WHEN OLD.project_root IS NOT NEW.project_root
BEGIN
  SELECT RAISE(ABORT, 'Session project is immutable');
END;

CREATE INDEX sessions_project_recency ON sessions(project_root, updated_at DESC, session_id);
CREATE INDEX sessions_recency ON sessions(updated_at DESC, session_id);
