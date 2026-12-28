-- A surface is a program of an installed integration that reaches the user somewhere else, such as a
-- chat. The core knows no platform: what it keeps about surfaces is here, and all of it goes out
-- through one queue.

-- The one account on each surface that is the user. Only the user sets it, with `noesis surfaces owner`.
CREATE TABLE surface_owners (
  surface TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  set_at TEXT NOT NULL
) STRICT;

-- Every message for the owner of a surface: the answer of a turn that a message from the surface
-- started, what the agent sends with surfaces.send, and an action that waits for approval. Together
-- with its parts and the inbox items below, this is the only record of where a session is reachable.
CREATE TABLE surface_messages (
  -- Made from what caused the message, a turn, a tool call, or a request, so the same cause queues once.
  message_id TEXT PRIMARY KEY,
  surface TEXT NOT NULL,
  -- The account that it was queued for. Only a message for the owner of now says where a session is
  -- reachable, so that nothing goes to a place that an owner before established. NULL: there was none.
  owner TEXT,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  turn_id TEXT,
  -- Where it is shown: a chat, a thread, a topic, in the surface's own words. NULL until the surface
  -- chose a place and said so.
  conversation TEXT,
  text TEXT NOT NULL,
  -- The action that the message asks the owner to approve or deny.
  request_id TEXT,
  -- pending: the surface has not said yet what became of it, so it gets it again when it returns.
  -- failed: the platform refused it for good, or its owner or its request is gone. It is not sent again.
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
  error TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT,
  CHECK ((status = 'pending') = (settled_at IS NULL)),
  CHECK (status != 'delivered' OR conversation IS NOT NULL),
  CHECK (status = 'failed' OR owner IS NOT NULL),
  CHECK ((status = 'failed') = (error IS NOT NULL))
) STRICT;
-- One request never asks twice.
CREATE UNIQUE INDEX surface_messages_request ON surface_messages(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX surface_messages_queue ON surface_messages(surface, status);
CREATE INDEX surface_messages_place ON surface_messages(surface, conversation);

-- What a delivered message was shown as on the platform. A long text is shown in several parts, and an
-- answer to any of them finds the session of the message. Surface and conversation are those of the
-- message, which do not change once it is delivered, repeated here for that lookup.
CREATE TABLE surface_message_parts (
  message_id TEXT NOT NULL REFERENCES surface_messages(message_id) ON DELETE CASCADE,
  surface TEXT NOT NULL,
  conversation TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  PRIMARY KEY (message_id, platform_id)
) STRICT;
CREATE INDEX surface_message_parts_place ON surface_message_parts(surface, conversation, platform_id);

-- The surface and the conversation that an inbox item came from, and the account that wrote it, which
-- was the owner then. Its turn answers there while that account still is.
ALTER TABLE user_intents ADD COLUMN surface TEXT;
ALTER TABLE user_intents ADD COLUMN surface_conversation TEXT
  CHECK ((surface IS NULL) = (surface_conversation IS NULL));
ALTER TABLE user_intents ADD COLUMN surface_sender TEXT
  CHECK ((surface IS NULL) = (surface_sender IS NULL));
CREATE INDEX user_intents_surface ON user_intents(surface, surface_conversation) WHERE surface IS NOT NULL;
