-- Who put an item in a session's queue. The other two sources come with later event sources.
ALTER TABLE user_intents ADD COLUMN source TEXT NOT NULL DEFAULT 'client'
CHECK (source IN ('client', 'trigger', 'agent', 'webhook'));
CREATE INDEX user_intents_triggered ON user_intents(status, created_at) WHERE source = 'trigger';

-- What happened to each trigger last. Its settings and prompt are only in its file. An item that
-- neither has a result nor waits or runs any more was stopped.
CREATE TABLE trigger_runs (
  trigger_name TEXT PRIMARY KEY,
  -- No time at or before this one fires again.
  scheduled_at TEXT NOT NULL,
  intent_id TEXT,
  session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
  fired_at TEXT,
  result TEXT CHECK (result IN ('completed', 'failed')),
  detail TEXT,
  finished_at TEXT,
  skipped_at TEXT,
  skip_reason TEXT,
  CHECK ((intent_id IS NULL) = (fired_at IS NULL)),
  CHECK ((result IS NULL) = (finished_at IS NULL)),
  CHECK ((skipped_at IS NULL) = (skip_reason IS NULL))
) STRICT;

-- The last result of each session that nobody has opened since.
CREATE TABLE unread_results (
  session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  trigger_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'failed')),
  preview TEXT NOT NULL,
  finished_at TEXT NOT NULL
) STRICT;

-- One row while all unattended work is paused.
CREATE TABLE unattended_pause (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  reason TEXT NOT NULL,
  paused_at TEXT NOT NULL
) STRICT;

-- What unattended work spent in the last hour. A model without a known price counts by tokens.
CREATE TABLE unattended_spend (
  spent_at TEXT NOT NULL,
  dollars REAL NOT NULL CHECK (dollars >= 0),
  unpriced_tokens INTEGER NOT NULL CHECK (unpriced_tokens >= 0)
) STRICT;
