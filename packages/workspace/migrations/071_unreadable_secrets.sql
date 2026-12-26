-- A webhook can also be refused because the server could not read its secrets, so that nothing could
-- be verified. The sender is told to try again later.
CREATE TABLE webhook_refusals_v2 (
  trigger_name TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('signature', 'timestamp', 'id', 'size', 'secrets')),
  refusals INTEGER NOT NULL CHECK (refusals > 0),
  refused_at TEXT NOT NULL,
  PRIMARY KEY (trigger_name, reason)
) STRICT;
INSERT INTO webhook_refusals_v2 SELECT trigger_name, reason, refusals, refused_at FROM webhook_refusals;
DROP TABLE webhook_refusals;
ALTER TABLE webhook_refusals_v2 RENAME TO webhook_refusals;
