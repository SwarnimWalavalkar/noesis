-- What the reviewer said about each action the agent wanted to take, and what the user decided about
-- the flagged ones. It is a record for the user. Nothing reads it to decide whether an action may run.
-- session_id and turn_id are the user's session and turn, also when a subagent wanted the action.
CREATE TABLE action_reviews (
  review_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  subagent_id TEXT,
  tool TEXT NOT NULL,
  arguments TEXT NOT NULL,
  working_directory TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('allow', 'flag')),
  decided_by TEXT NOT NULL CHECK (decided_by IN ('reviewer', 'noesis')),
  reason TEXT NOT NULL,
  reviewer_model TEXT,
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  reviewed_at TEXT NOT NULL,
  user_decision TEXT CHECK (user_decision IN ('approved', 'denied', 'cancelled')),
  user_reason TEXT,
  user_decided_at TEXT,
  CHECK (verdict = 'flag' OR user_decision IS NULL),
  CHECK ((user_decision IS NULL) = (user_decided_at IS NULL))
) STRICT;
CREATE INDEX action_reviews_session ON action_reviews(session_id, reviewed_at);
CREATE INDEX action_reviews_waiting ON action_reviews(review_id) WHERE verdict = 'flag' AND user_decision IS NULL;
