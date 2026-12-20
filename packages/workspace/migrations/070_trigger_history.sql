-- Every run of a trigger and every time it did not run, where there was one row for the last of each.
-- The newest row of a trigger also says which due time was handled last.
CREATE TABLE trigger_runs_v2 (
  run_id INTEGER PRIMARY KEY,
  trigger_name TEXT NOT NULL,
  started_by TEXT NOT NULL CHECK (started_by IN ('schedule', 'webhook', 'user')),
  -- No time at or before this one fires again.
  scheduled_at TEXT NOT NULL,
  intent_id TEXT UNIQUE,
  session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
  fired_at TEXT,
  result TEXT CHECK (result IN ('completed', 'failed')),
  -- The turn that said how it ended. What it said is in that turn's messages.
  turn_id TEXT,
  detail TEXT,
  finished_at TEXT,
  -- Also set on a run whose item was taken back before it started.
  skipped_at TEXT,
  skip_reason TEXT,
  CHECK ((intent_id IS NULL) = (fired_at IS NULL)),
  CHECK ((result IS NULL) = (finished_at IS NULL)),
  CHECK ((skipped_at IS NULL) = (skip_reason IS NULL)),
  CHECK (fired_at IS NOT NULL OR skipped_at IS NOT NULL)
) STRICT;

-- The inbox kept an item for every run, and the turns and deliveries say how those went.
INSERT INTO trigger_runs_v2(
  trigger_name, started_by, scheduled_at, intent_id, session_id, fired_at,
  result, turn_id, detail, finished_at, skipped_at, skip_reason
)
SELECT trigger_name, started_by, scheduled_at, intent_id, session_id, fired_at,
  result, turn_id, detail, finished_at, skipped_at, skip_reason
FROM (
  SELECT
    item.trigger_name,
    CASE
      WHEN item.by_hand THEN 'user'
      WHEN delivery.intent_id IS NOT NULL THEN 'webhook'
      ELSE 'schedule'
    END AS started_by,
    item.created_at AS scheduled_at,
    item.intent_id,
    item.session_id,
    item.created_at AS fired_at,
    CASE turn.status WHEN 'completed' THEN 'completed' WHEN 'failed' THEN 'failed' END AS result,
    turn.turn_id,
    CASE WHEN turn.status = 'failed' THEN COALESCE(last.detail, outcome.summary) ELSE last.detail END AS detail,
    CASE WHEN turn.status IN ('completed', 'failed') THEN turn.settled_at END AS finished_at,
    NULL AS skipped_at,
    NULL AS skip_reason,
    item.created_at AS happened_at
  FROM (
    SELECT intent_id, session_id, created_at, target_turn_id,
      intent_id LIKE 'trigger:now:%' AS by_hand,
      CASE WHEN intent_id LIKE 'trigger:now:%'
        THEN substr(intent_id, 13, instr(substr(intent_id, 13), '@') - 1)
        ELSE substr(intent_id, 9, instr(substr(intent_id, 9), '@') - 1)
      END AS trigger_name
    FROM user_intents
    WHERE source = 'trigger' AND intent_id LIKE 'trigger:%@%'
  ) AS item
  JOIN sessions ON sessions.session_id = item.session_id
  LEFT JOIN webhook_deliveries AS delivery ON delivery.intent_id = item.intent_id
  LEFT JOIN foreground_turns AS turn ON turn.turn_id = item.target_turn_id
  LEFT JOIN outcomes AS outcome ON outcome.outcome_id = turn.outcome_id
  LEFT JOIN trigger_runs AS last ON last.intent_id = item.intent_id
  -- A dry run of reflection never counted as a run.
  WHERE json_type(sessions.metadata_json, '$.trigger.dryRun') IS NULL
  UNION ALL
  SELECT trigger_name,
    CASE WHEN EXISTS (
      SELECT 1 FROM webhook_deliveries AS delivery WHERE delivery.trigger_name = trigger_runs.trigger_name
    ) THEN 'webhook' ELSE 'schedule' END,
    skipped_at, NULL, NULL, NULL, NULL, NULL, NULL, NULL, skipped_at, skip_reason, skipped_at
  FROM trigger_runs WHERE skipped_at IS NOT NULL
)
ORDER BY happened_at, fired_at IS NULL;

DROP TABLE trigger_runs;
ALTER TABLE trigger_runs_v2 RENAME TO trigger_runs;
CREATE INDEX trigger_runs_by_trigger ON trigger_runs(trigger_name, run_id, fired_at, skipped_at);
CREATE INDEX trigger_runs_by_session ON trigger_runs(session_id, run_id);

-- What was sent to a webhook and not taken, so that its sender can be set right. Anyone can send
-- something, so there is one row for each reason and nothing of what was sent.
CREATE TABLE webhook_refusals (
  trigger_name TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('signature', 'timestamp', 'id', 'size')),
  refusals INTEGER NOT NULL CHECK (refusals > 0),
  refused_at TEXT NOT NULL,
  PRIMARY KEY (trigger_name, reason)
) STRICT;
