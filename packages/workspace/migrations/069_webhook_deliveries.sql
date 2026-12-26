-- Each webhook delivery that was accepted, under the id its sender gave it, so that it has one effect.
CREATE TABLE webhook_deliveries (
  trigger_name TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  -- 'received' until its item is in the inbox. From then on the item says how far it came.
  state TEXT NOT NULL CHECK (state IN ('received', 'admitted', 'skipped')),
  intent_id TEXT NOT NULL UNIQUE,
  -- What was sent. One that came during a pause keeps nothing.
  artifact_id TEXT REFERENCES artifacts(artifact_id),
  PRIMARY KEY (trigger_name, delivery_id),
  CHECK (state = 'skipped' OR artifact_id IS NOT NULL)
) STRICT;
CREATE INDEX webhook_deliveries_received ON webhook_deliveries(received_at) WHERE state = 'received';
