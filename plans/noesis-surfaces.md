# Surfaces: reaching the user outside the terminal

Status: proposed 2026-12-28, revised the same day after a review. Being built.

## The problem

Noesis runs all the time and acts on its own, but it can only talk to the user in its terminal client. A turn that a trigger started has nowhere to say what it found, and an action that waits for approval waits until the user opens a terminal.

The user should be reachable where they are: Telegram, Slack, Discord, an editor. The agent chooses the place that suits what it has to say. The code for each platform must stay out of the core and be maintained on its own.

## What the research settled

Five research passes (our own protocol, the Agent Client Protocol, other always-on agents, the three chat platforms, and cross-platform libraries) agree on these points:

- **Our own protocol stays the main interface.** The Agent Client Protocol cannot let an agent open a conversation, does not deliver to a client that is away, and has no notion of which place a message is for. It becomes one adapter among the others, for editors.
- **A surface is a separate program that is an ordinary client.** Relaying a message, following the reply, and answering an approval already work for any client today.
- **No public address is needed.** Telegram long polling, Slack Socket Mode, and the Discord Gateway all connect outward.
- **The costly mistakes of other projects were implicit rules.** Replies that went to the "last used" chat reached the wrong person. Anyone allowed to chat could run commands. So the destination is always explicit and only the owner counts as the user.

## Design

### A surface is a program the server starts

A surface is a new part of an integration folder, next to its skills, MCP servers, and Programs. It is one file at the top of the folder:

```json
// surface.json
{
  "description": "Direct messages with the user on Telegram. Good for short notes and for approvals when they are away from their computer.",
  "command": "node",
  "args": ["surface.mjs"],
  "secrets": { "TELEGRAM_BOT_TOKEN": "telegram-bot-token" }
}
```

- The surface has the name of its integration. An integration has at most one.
- The server starts the command when it starts and when the integration is installed, turned on, or changed. It starts it again when it ends, with a growing pause, and stops it when the server stops or the integration is turned off or removed.
- Only a global integration can bring a surface. One in a project folder never starts a program.
- `secrets` maps environment variables to named secrets of the home. The values go into the environment of that one process and nowhere else. A surface whose secret is missing does not start, and its state says which one is missing.
- The process also gets the path of the server's socket, its own name, and the integration's settings as JSON. When the settings, the files, or the owner change, it is started again.
- Its output goes to `<home>/logs/surface-<name>.log`.

Installing the integration is the consent to run the program, as it already is for a local MCP server. The program runs as the user and can do what any local client can. Rights that are limited per surface matter once a surface runs on another machine, and are left for then.

### What the core adds

The core learns nothing about any platform. Everything it keeps about surfaces is in SQLite, and all of it is delivered through one queue.

**1. The owner.** Only one account on each surface is the user. `surface_owners(surface, owner, set_at)` holds its stable id on that platform, and only the user sets it, with `noesis surfaces owner <name> <id>` on the computer that runs Noesis. It is not a setting of the integration, because the agent may change settings and a setting enforces nothing. No tool changes it, and the reviewer is told that the command is one of Noesis's own controls. The agent can only ask: `settings.request` names the setting and carries no value, and opens an input at the user's terminal where they enter their id themselves. It is refused in a turn that a surface or a trigger started. `surfaces.notify` is picked in the same input. These two are the whole list, and the review settings are not on it.

- While no owner is set, the bot answers a direct message with the sender's id and that command, and nothing is stored or sent.
- The server refuses a message whose sender is not the owner, whatever the surface program says, and a button click is checked the same way.
- Changing the owner fails every message that still waits for the old one and starts the surface again, which makes its old buttons worthless.
- Group chats and channels are left out of the first version. Text that the owner forwards or quotes from somebody else is marked as that by the adapter.

**2. One queue of messages out.**

```
surface_messages(message_id, surface, session_id, turn_id, conversation, reply_to,
                 text, request_id, status, owner, error, created_at, settled_at)
surface_message_parts(message_id, surface, conversation, platform_id)
```

A surface follows its queue with `followSurface(surface)` and reports each message with `settleSurfaceMessage(messageId, { status, conversation, platformIds })`. `platformIds` names every part that was shown, because a surface may split a long text, and `surface_message_parts` keeps them. `conversation` is text of the surface's own choosing (a chat, a thread, a topic). Three things put messages in the queue:

- **The reply to a message that came from the surface.** When such a turn ends, the server queues its final answer for the conversation the message came from, or one line that says the turn failed. Nothing in between is sent. The surface does not follow the session for this, so a reply cannot be missed because a turn was fast or the surface ended. While the turn runs, the surface shows that the agent is working by asking the server whether the session is busy.
- **`surfaces.send({ surface, text })`**, the tool with which the agent reaches the user by its own choice. It returns once the surface says the message arrived, or after a few seconds with `queued` when the surface is not connected. Its effect is `network` on `surface:<name>`, so the reviewer sees it like any other action that leaves the computer. The message has the identity of its tool call, so a turn that goes on after a restart does not send it twice.
- **An action that waits for approval**, described below.

A message for a session that already has a conversation on that surface goes there. Otherwise the surface chooses where it goes, by default a new thread or topic with the owner, and reports it.

Delivery is at least once: a surface that ends between sending and reporting sends the message again when it returns, because a message to the owner that arrives twice is better than one that is lost. A message that the platform refuses for good is `failed` with the reason and is not tried again.

`surfaces.list` gives each surface with its description, whether it is connected, and whether it has an owner. Each integration's skill says when its surface suits and how to write for it. The user's preferences ("only use Telegram for things that cannot wait") are instructions in plain text. The model decides, and no code ranks surfaces.

**3. Messages in.** One call for a surface:

```
receiveFromSurface(surface, { conversation, messageId, sender, text, replyTo? }) -> { sessionId }
```

The server decides which session the message is for, from what it recorded and in this order:

1. the session that sent the message this one replies to (`replyTo` is the `platform_id` of any of its parts);
2. the session that last sent or received something in this conversation;
3. a new session in the home's own workspace.

So on a platform with threads each thread is a session, and on one without, the user answers a particular session by replying to its message, and anything else goes to the session of the chat. A session that was deleted counts as none. The text becomes an inbox item with the source `client`, so it counts as the user's words, under an id made from the surface, the conversation, and the platform's message id, so the same message twice has one effect. The item records the surface and the conversation, and the turn tells the model where the message came from.

`surface_messages` together with the inbox items is the only record of where a session is reachable. There is no separate table of conversations.

**4. Approvals.** When an action waits for a person, the server chooses one place for it and queues a message with the request's id:

- for a turn that a message from a surface started, the conversation that message came from;
- for unattended work, the surface that `surfaces.notify` in `config.json` names. Nothing is forwarded until the user sets it, also with one surface installed, because installing a surface is not consent to send it private notices. Without it the notice stays in the terminal as today.

The message holds what will run, exactly and in full: the tool, the reviewer's reason, the working directory, the arguments, and the code of a Program. The surface adds Approve and Deny buttons. When that does not fit into one message, the message says so and has no buttons, and the terminal is the place to decide. A button carries a random token that the surface made, never the request id or anything a model wrote, and only a click by the owner counts. When the request is settled anywhere, the surface takes the buttons away.

A surface watches requests without a client id. So Noesis never counts it as a client that can show a form, and it never says that it cannot show one. A secret, a sign-in, or a form is not answered in a chat. The tool that wants a secret already fails when no terminal is attached and tells the agent what to tell the user.

### The surface program's side

A surface is a small program. It connects with the client library, receives from its platform, calls `receiveFromSurface`, follows its queue, and posts. What the three chat adapters share is a library outside the core, `packages/surface-kit`, grown from the first adapter and corrected by the second: the connection, the queue, splitting long text, the working indicator, and the button tokens. A platform implements a small interface for it (start receiving, post with optional buttons, open a conversation, take buttons away, show working). A surface need not use the kit. The contract is the client protocol.

The protocol version of a surface must equal the server's. A surface that finds another version, or lacks something it needs, ends with the exit code 78. The server does not start a surface again that ended so until its files or settings change, and its state says why.

### The three adapters

Each is a package of its own under `surfaces/`, and builds into one integration folder with a single bundled file. Telegram uses plain HTTP. Slack and Discord start with the `fetch` and `WebSocket` that Node 22 has, because the parts of their APIs that we need are small and a folder without dependencies is simple to install and to audit. If keeping a connection alive proves fragile, an adapter may bundle its platform's library instead, which changes nothing outside that adapter.

|          | Receives by  | A conversation is                                                           | Setup                                   |
| -------- | ------------ | --------------------------------------------------------------------------- | --------------------------------------- |
| Telegram | long polling | the chat, or a topic when the bot has topics on                             | one token from BotFather                |
| Slack    | Socket Mode  | a thread in the direct message                                              | an app from a manifest, two tokens      |
| Discord  | Gateway      | the direct message; a reply to a message continues the session that sent it | a bot token and a shared private server |

### They come with Noesis

The adapters are built from `surfaces/` into `surfaces/dist/<name>/`, one complete integration folder each, and the release build takes that folder along. Noesis offers what is there like its other integrations, so `integrations.install` takes the name. A checkout offers them once `pnpm build:surfaces` ran. Each one's skill has a section on setting it up, which the agent reads right after the install: the steps on the platform that only the user can do, `secrets.request` for the tokens, and `settings.request` for the owner.

### The Agent Client Protocol adapter

`noesis acp` will be a program that an editor starts. It speaks the Agent Client Protocol on its standard input and output and is an ordinary client of the running server. It needs nothing from this plan besides the published client, so it is built after the chat surfaces, as its own change.

## Not in the first version

- Streaming a reply as it is written. Each finished assistant message is posted whole, with a typing indicator in between. The kit can add edits later in one place.
- Files and images, in either direction.
- Group chats and channels.
- Surfaces on another machine, with rights of their own.
- Catching up on messages that came while the machine slept, for Slack and Discord. Telegram keeps them for a day by itself.
- Showing surfaces in the terminal's `/integrations` screen beyond what the list already says.

## Order of work

1. **Core, kit, and Telegram** in one change: the surface part of integrations and its supervision, the owner, the queue, the calls, the two tools, the notice setting, the kit, and the Telegram adapter. Telegram is first because its API is plain HTTP, so one fake server tests the whole path without credentials.
2. **Slack**, using what the first taught, with kit changes where the interface was wrong.
3. **Discord**, the same way.
4. **The Agent Client Protocol adapter**, later.

Each step is its own pull request on top of the one before.

## Testing

- One acceptance test of the core with a small program as the surface and the controlled provider: a message from the owner starts a turn and its answer is queued, one from anybody else is refused, the same message twice has one effect, a message out waits while the surface is away and is delivered once it returns, a reply to a message reaches the session that sent it, an action that waits is approved by the surface, and a surface that ends is started again.
- One test for each adapter against a fake of its platform: a message from the owner reaches the server, one from anybody else does not, a reply is posted, and a button click by the owner answers a request.
- A run by hand with a real bot on each platform. This needs the owner's own bots and tokens, so the owner does it.

## Doctrine to add when this is built

`AGENTS.md` gets one paragraph in the architecture section: what a surface is, that the server starts it, that the core knows no platform, that only the user sets the owner and only the owner's messages are the user's words, that a destination is always named and never inferred, that a secret is never asked for in a chat, and that `surface_messages` is the authority for what was sent and where a session is reachable.
