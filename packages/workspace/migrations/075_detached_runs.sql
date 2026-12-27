-- A workflow run that outlives the turn that started it. The run and its phases stay in workflow_runs
-- and workflow_phase_runs. This says only what makes it go on without a turn.
CREATE TABLE detached_runs (
  run_id TEXT PRIMARY KEY REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
  -- ready: goes on as soon as it can, also after the process that ran it is gone. waiting: for its time
  -- or its signal. stopped: a phase failed, and only programs.resume goes on. told: it is over, and
  -- its session has the result.
  state TEXT NOT NULL CHECK (state IN ('ready', 'waiting', 'stopped', 'told')),
  wait_until TEXT,
  wait_signal TEXT,
  -- The phase that waited runs another round, instead of the next one.
  again INTEGER NOT NULL DEFAULT 0 CHECK (again IN (0, 1)),
  -- What ended the last wait, and the phase that is told so.
  wake_json TEXT,
  wake_phase INTEGER,
  -- What to do with the output at the end. NULL: its session goes on with it. Empty: it is only shown.
  prompt TEXT,
  -- Another input for the phase that failed, until that phase starts again.
  correction_json TEXT,
  -- How often the process ended during the phase that runs now.
  cuts INTEGER NOT NULL DEFAULT 0 CHECK (cuts >= 0),
  CHECK (state != 'waiting' OR wait_until IS NOT NULL OR wait_signal IS NOT NULL),
  CHECK ((wake_json IS NULL) = (wake_phase IS NULL))
) STRICT;
CREATE INDEX detached_runs_open ON detached_runs(state) WHERE state != 'told';

-- What was sent to a run. It is kept until a phase waits for it, and its id makes a repeat harmless.
CREATE TABLE workflow_signals (
  sequence INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES detached_runs(run_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  signal_id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  taken INTEGER NOT NULL DEFAULT 0 CHECK (taken IN (0, 1)),
  UNIQUE (run_id, name, signal_id)
) STRICT;
-- Those that were taken stay, so that a repeat is known, and are not read again for that.
CREATE INDEX workflow_signals_kept ON workflow_signals(run_id, name, sequence) WHERE taken = 0;

-- A completed phase may now start another round, which is a new attempt with an execution of its own.
DROP TRIGGER workflow_phase_lineage_immutable;
CREATE TRIGGER workflow_phase_lineage_immutable
BEFORE UPDATE OF
  run_id,
  phase_index,
  phase_name,
  attempt,
  logical_execution_id,
  execution_id,
  input_json
ON workflow_phase_runs
WHEN OLD.run_id IS NOT NEW.run_id
  OR OLD.phase_index IS NOT NEW.phase_index
  OR OLD.phase_name IS NOT NEW.phase_name
  OR (
    OLD.logical_execution_id IS NOT NULL
    AND OLD.logical_execution_id IS NOT NEW.logical_execution_id
    AND NOT (
      NEW.status = 'running'
      AND NEW.attempt = OLD.attempt + 1
      AND NEW.logical_execution_id IS NOT NULL
      AND (OLD.status = 'completed' OR (OLD.status = 'failed' AND OLD.input_json IS NOT NEW.input_json))
    )
  )
  OR (
    OLD.logical_execution_id IS NOT NULL
    AND OLD.input_json IS NOT NEW.input_json
    AND OLD.logical_execution_id IS NEW.logical_execution_id
  )
  OR (
    OLD.status = 'completed'
    AND NEW.attempt = OLD.attempt + 1
    AND OLD.logical_execution_id IS NEW.logical_execution_id
  )
  OR NEW.attempt < OLD.attempt
  OR NEW.attempt > OLD.attempt + 1
  OR (
    NEW.attempt = OLD.attempt + 1
    AND NOT (OLD.status IN ('pending', 'failed', 'completed') AND NEW.status = 'running')
  )
  OR (
    NEW.attempt = OLD.attempt
    AND OLD.execution_id IS NOT NULL
    AND OLD.execution_id IS NOT NEW.execution_id
  )
  OR (
    NEW.attempt = OLD.attempt + 1
    AND NEW.execution_id IS OLD.execution_id
    AND NEW.execution_id IS NOT NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'Workflow phase run and execution lineage is immutable');
END;
