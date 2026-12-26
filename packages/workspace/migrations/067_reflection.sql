-- A message from another session waits to be read like a result does, and a trigger that cannot open
-- its session has something to tell without one.
CREATE TABLE unread_results_v2 (
  session_id TEXT UNIQUE REFERENCES sessions(session_id) ON DELETE CASCADE,
  trigger_name TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'failed', 'message')),
  preview TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  CHECK (session_id IS NOT NULL OR trigger_name IS NOT NULL)
) STRICT;
INSERT INTO unread_results_v2(session_id, trigger_name, outcome, preview, finished_at)
SELECT session_id, trigger_name, outcome, preview, finished_at FROM unread_results;
DROP TABLE unread_results;
ALTER TABLE unread_results_v2 RENAME TO unread_results;
CREATE UNIQUE INDEX unread_results_without_session ON unread_results(trigger_name) WHERE session_id IS NULL;

-- One row once the home got its reflection trigger. It says how far the last completed pass read.
CREATE TABLE reflection_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  -- The file is written once. Who deletes it since then is not given another.
  seeded_at TEXT NOT NULL,
  -- The last settled turn a completed pass covered, in the order of these two columns.
  covered_settled_at TEXT,
  covered_turn_id TEXT,
  pass_turn_id TEXT,
  pass_covered_turns INTEGER CHECK (pass_covered_turns >= 0),
  pass_finished_at TEXT,
  CHECK ((covered_settled_at IS NULL) = (covered_turn_id IS NULL)),
  CHECK ((pass_turn_id IS NULL) = (pass_finished_at IS NULL)),
  CHECK ((pass_turn_id IS NULL) = (pass_covered_turns IS NULL))
) STRICT;
CREATE INDEX foreground_turns_settled ON foreground_turns(settled_at, turn_id) WHERE settled_at IS NOT NULL;

-- One row for each turn whose model was given a Capability revision in full: from the start, or when
-- it loaded the skill.
CREATE TABLE capability_loads (
  capability_revision_id TEXT NOT NULL REFERENCES capability_revisions(capability_revision_id),
  turn_id TEXT NOT NULL,
  loaded_at TEXT NOT NULL,
  PRIMARY KEY (capability_revision_id, turn_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX capability_loads_turn ON capability_loads(turn_id);
-- The turns from before this table, read once from what they froze and what they loaded.
INSERT OR IGNORE INTO capability_loads(capability_revision_id, turn_id, loaded_at)
SELECT json_extract(selection.value, '$.revision.capabilityRevisionId'), plan.turn_id, plan.created_at
FROM frozen_turn_plans AS plan, json_each(plan.plan_json, '$.selectedCapabilities') AS selection
WHERE json_extract(selection.value, '$.revision.capabilityRevisionId')
    IN (SELECT capability_revision_id FROM capability_revisions)
  AND (
    json_extract(selection.value, '$.delivery') = 'prompt'
    OR EXISTS (
      SELECT 1 FROM tool_calls AS call
      WHERE call.session_id = plan.session_id AND call.turn_id = plan.turn_id
        AND call.tool_name = 'skills.load' AND call.status = 'completed'
        AND json_valid(call.response_json)
        AND json_extract(call.response_json, '$.output.revision.revisionId')
          = json_extract(selection.value, '$.effects[0].material.revision.revisionId')
    )
  );
