# Noesis as a persistent agent with separate server and clients

Status: approved for building on 2026-12-19. Work proceeds phase by phase in the order below. This plan records the research, the target design, the order of work, and the decisions that still need an owner.

## Goal

Noesis today is one terminal program. It runs only while the TUI is open, and it acts only when the user types.

The new direction has two parts.

1. Noesis becomes a persistent personal agent. It keeps running and reacts to events: a message from the user, a cron schedule, a webhook from Slack, GitHub, or any other sender, and a message from another agent or another Noesis instance.
2. Noesis splits into a server and clients. The server owns sessions, state, tools, and authority. The TUI becomes one client. Other clients, including ones other people build, use the same contract.

The product thesis already allows this. It says Noesis "is not defined by the TUI" and that the agent should carry context and methods across sessions. A persistent agent extends that promise to the time between sessions.

## What the research says

Sources are listed at the end. Notion had no pages on this topic. The Readwise library had about thirty relevant saved articles and no highlights on any of them.

### Where the sources agree

- **The server owns a durable record and the loop is replaceable.** Anthropic's Managed Agents, Cursor's cloud agents, "The Log Is the Agent", Exo, and Lobu all keep the session record outside the process that runs the model loop. Cursor reports that this change took reliability from about 90% to above 99%.
- **Every input is an inbox item.** OpenCode v2, OpenClaw, and Hermes each ended up with a durable inbox per session. A user prompt, a cron run, and a webhook all enter the same way. Submitting returns when the item is stored, not when the agent finishes.
- **One process owns all channels.** OpenClaw and Hermes run one gateway process. Each channel is an adapter that turns its messages into one common shape. The turn code does not know which channel it serves. Hermes treats "webhook" and "API server" as two more channels.
- **Each session runs one turn at a time, and sessions run in parallel.** Scheduled work gets its own lane and its own session, so a cron run never blocks a conversation or fills it with noise.
- **A pending approval is stored state, not a callback.** OpenCode exposes permission requests and forms as resources that any client can list and answer once. Lobu and Muse do the same. Claude Code loses a pending prompt when its process dies, and "The Log Is the Agent" names this as a defect.
- **Credentials stay out of the place where untrusted code and content run.** Enforcement happens at the token or at the network edge. It does not happen in the prompt.
- **Content from outside is data.** Claude Code wraps a trigger payload in a labelled block and the saved prompt must opt in to acting on it. OpenClaw wraps hook content the same way. Only saved prompts carry instructions.

### Where they disagree

- **Protocol transport.** OpenCode uses HTTP with server-sent events. OpenClaw uses a WebSocket with a signed device handshake. Pi uses framed CBOR over a Unix socket. ACP uses JSON-RPC over stdio and has no stable remote transport yet.
- **Durable execution.** Cursor adopted Temporal. Armin Ronacher argues that one SQL file with step checkpoints is enough. Two sources say durable code-driven orchestration is still unsolved.
- **Permission checks.** Mario Zechner calls them theater and tells users to run Pi in a container. Meta's Muse and Anthropic build hard boundaries around credentials and outbound traffic. Both sides agree that a prompt is not a defense.
- **Many agents.** Cognition warns against agents that act in parallel and share only messages. Ramp, Cursor, and OpenClaw spawn sessions freely. They agree that a child should return a summary or a typed result.

### Lessons from OpenCode specifically

OpenCode is the closest model for the split, and its history is useful.

- Version 2 broke the server API, the client, and the plugin API. The whole API is still labelled experimental. We should put a protocol version in the handshake from the first release.
- Version 1 mixed a live event stream with replay, and users reported it as a bug. Version 2 declares the live stream lossy and adds a separate per-session log read with `after=<seq>`. We should build the numbered log first and make the live stream a tail of it.
- OpenCode has four security advisories of one kind, the latest on 2026-12-12. Each one involves a localhost HTTP API with shell and file routes, a web page on the same origin, and Basic auth that the browser attaches by itself. We should not expose control routes to a browser by default.
- The good parts to copy: one contract with a generated client, an in-process host with the same surface for tests and embedding, an idempotency key on every prompt, a `steer` or `queue` delivery choice, and ACP offered as an adapter over the core API.

### Two later sources: LangChain and Elo

Both are vendor posts from December 2026, and their figures are self-reported. The design takes four things from them: the agent writes its own triggers, a daily pass that reviews past work, a stop command, and a spend cap. The spend cap was built and then removed on 2026-12-25: the owner decided that limits get in the way of the users this is for, and that showing what was spent is more useful. Where this plan names the cap below, that decision replaces it.

**LangChain, "Building Persistent Agents".** It defines a persistent agent by four traits: it works toward a goal that outlasts one run, it is always on, it improves over time, and it serves several people on several surfaces. It then describes the runtime such an agent needs. Most of that runtime matches this plan: one API that user messages, webhooks, and finished subagents all call; a cron API where a scheduled run uses a fresh or an existing thread; streaming that a client can leave and rejoin; and approvals stored outside the process so a waiting run uses no compute. It adds points this plan did not have:

- **Run priority.** Interactive work starts ahead of background work, even during a spike.
- **Self-scheduling.** The agent creates its own one-time or recurring schedules during a conversation. A schedule made in a conversation inherits that person's identity and posts its follow-up back to the same place.
- **Stopping an always-on agent.** Cancelling one run is not enough, because the next trigger wakes it again. A stop must halt running and queued work and keep triggers from firing. An hourly spend cap would act as an automatic stop for a retry loop. Noesis has none since 2026-12-25.
- **Approvals for unattended runs.** An approval that goes "to the caller" reaches nobody when the caller is a schedule. It must go to a named reviewer.
- **Delayed outcomes.** A result such as a merged pull request or an edited draft may arrive days later and is attached to the run's record then.
- **Approval in chat does not scale.** Their sales agent needed a separate review screen because approving items one at a time in Slack was too slow for bulk review.
- **Scheduled review of past runs.** A nightly job reads recent traces and updates memory. Memory also needs pruning of stale and conflicting entries.

It states that goal alignment is not solved. An agent given a measurable target can reach it the wrong way, such as deleting code to remove bugs.

**Elo, "The future is proactive".** Elo is an engineering agent built at Mintlify. Its main claim is that people will soon respond to agents more often than they prompt them, and that the missing ability is noticing, not doing.

- **User-built triggers failed.** Mintlify first shipped a workflow builder where the user chose a trigger, pasted a prompt, and granted access. Adoption peaked at 15% of customers and setup often needed a support call. They replaced it with an always-on agent that connects to tools and works out by itself when to act. They report 80% adoption within a month and 75% of proposed changes accepted, with fewer settings than the builder had.
- **Two roles.** A "dreamer" runs daily. It scans connected tools and run logs, then writes or changes skills, memory files, and triggers. A "runner" starts when a trigger fires and has the run history as context. What the runner finds feeds the next daily pass. If a trigger proves noisy, the dreamer changes its prompt or schedule.
- **The first message is a proposal.** Elo reports what it found and asks whether to act, with buttons such as "Open a PR" and "Not now". A person still approves and merges.
- **A limit.** "One dreaming agent pass can only effectively monitor a handful of active triggers well." Elo handles growth with a tree of dreamers, one per part of the organization. A personal agent should not need the tree, but the limit still applies.

The post gives no permission model and no cost figures.

## What Noesis has today

These points come from reading the code. File references are to the current tree.

Parts that already fit the new design:

- `NoesisTuiRuntime` in `packages/tui/src/runtime-port.ts` is a narrow port with values that are mostly plain data. The TUI imports almost nothing else from the runtime. This is the natural client contract.
- User input is already durable. `user_intents` stores queued, held, and steer items, and `TurnInteractionController.wake(sessionId)` already starts a turn with no user present. Subagent replies use it today.
- The `jobs` table has leases, heartbeats, and scheduler grants with a budget. Only reflection and session review use it. It is a general scheduler with two job kinds.
- `AuthorityBoundary` already has a `scheduler` principal, and grants cannot widen themselves. Reservations are written to SQLite before an effect runs.
- `agent_messages` and `AgentAddress` are a working mailbox between agents inside one process.
- `runtime_owner` already enforces one owning process per home. A server is that one owner.
- Capability gate requests are already durable rows that the user resolves later.

Parts that assume one user in one terminal:

- One event observer per process. A second client would replace the first one's stream (`turn-interaction.ts`).
- One project per process, taken from the working directory. The permission manifest is tied to that project root. The database is shared across projects, but `sessions` has no project column.
- Every session is loaded into memory at startup, and `getTrail` reads only that copy.
- Startup recovery marks every running turn, tool call, and workflow as aborted.
- Form prompts and provider sign-in wait in memory for a TUI to attach.
- "Foreground user intent" is not checked in code. A turn started by an event would get the `foreground` principal and the full manifest, including `shell:*` and `url:https://*`. The design below accepts this and adds a review of each action instead.
- Reflection waits for the user's next message or ten idle minutes. An unattended turn has no user reaction.
- A Program runs only inside a turn. Nothing can run one in response to an event.
- The client contract lives inside the TUI package, and the app imports it from there.

There is no server mode, print mode, or `run` command. The root `package.json` depends on `@earendil-works/pi-server` and `hono`, and no source file imports either.

## Direction set by the owner

These choices were made on 2026-12-19 and shape everything below.

1. **One user.** Noesis serves a single person for now. The design has no accounts, no shared sessions, and no access control between people.
2. **The agent is allowed to act.** Most actions run without asking. A second model reviews each action before it runs and flags the ones it judges dangerous. A flagged action waits for the user, who approves or denies it on a fixed screen. The review covers interactive turns too, and the reviewer is a small fast model.
3. **Simplicity first.** When two designs both work, take the one with fewer parts. This plan adds no new principals, permission profiles, trust marks, or publishing rules.
4. **Triggers are plain files** that the user can read and edit, like Capabilities and Programs, without revision or approval machinery around them.
5. **Reflection moves from every turn to a regular interval.** One scheduled reflection pass reads many turns at once. The change is also the chance to fix known weaknesses in learning.
6. **The server runs on the laptop.** Webhooks reach it there through Tailscale Funnel.
7. **One server for everything.** The server is not tied to a project or to any similar grouping. Every project, session, and client belongs to the one server for a home, and clients on other devices connect to that same server.
8. **Tailscale for networking.** Devices reach the server over the user's own tailnet. The plan does not build its own tunnel, relay, or account system.

## Target design

```
 sources                      server (one process per home)                 clients
 ───────                      ─────────────────────────────                 ───────
 user message  ──┐                                                       ┌─ TUI
 cron schedule ──┤   ingest ─► inbox ─► turn ─► action review ─► log ────┼─ web or desktop
 webhook       ──┤   verify    item     Pi      allow or flag    seq     ├─ chat channel
 agent message ──┘   dedup                                               └─ custom client

                      SQLite is the one authority for all of it
```

### 1. One server process per home

`noesis serve` runs the composition that the TUI builds today, without the TUI. It holds the `runtime_owner` row. `noesis` with no arguments finds a running server or starts one, then attaches as a client. Tests run the same host in process, so CI stays free of sockets and credentials.

The server serves many projects. A session records its project. A personal session that belongs to no repository runs in a home workspace directory.

### 2. One contract, defined outside any client

A new package, `packages/protocol`, holds the client contract. `NoesisTuiRuntime` moves there and loses its TUI name. The TUI, the server, and every other client depend on this package. None of them depend on each other.

The contract has four parts.

- **Commands.** Start, resume, fork, and delete a session. Submit an inbox item. Interrupt a turn. Manage Capabilities, Programs, MCP servers, and configuration.
- **A per-session event log.** Each event has a sequence number. A client reads with `after=<seq>` and then follows live. This replaces the single `onEvent` callback, so many clients can watch one session. The numbers are kept in memory as a delivery buffer, because the rows have no per-session order of change and tool events are published before their rows are written. SQLite stays the authority: a client that asks for events no longer held is told to read the session again. Streaming text deltas stay live-only.
- **Requests.** A flagged action, a form, and a sign-in are requests with a status. Any attached client can list them and answer once. Forms and sign-ins stay in memory, because their answers can hold secrets and the code that asked dies with the process. A flagged action is stored in SQLite.
- **A handshake.** It carries the protocol version.

### 3. Transport

The first transport is HTTP with server-sent events on a Unix socket in a private runtime directory.

- Anyone can write a client with an HTTP library.
- A Unix socket is not reachable from a web page. This removes the kind of bug behind the four OpenCode advisories at no cost.
- It is plain `node:http`. There are about 40 routes of one shape, so a router would add an adapter and save nothing.

Clients on other devices use the same routes over TCP. `noesis serve --listen <address>` adds a TCP listener, meant to be bound to the machine's Tailscale address, and a client on another device runs `noesis --server <url>`. Tailscale supplies the encryption and decides which devices can reach the port. Two cheap checks are still needed, because any device or shared user on the tailnet, and any web page open in a browser on one of those devices, can reach that port: every request carries a token that the server keeps in the home, and a request with a browser `Origin` header is refused. The Unix socket stays the default for clients on the same machine and needs no token.

The server reads the home's secrets key once at start and holds it. `noesis secrets set`, `list`, `remove`, `status`, and `key export` go through `POST /server/secrets`, which exists only on the Unix socket, like `server/stop`, so a secret never travels over the TCP listener. Without a running server the command uses the key's provider itself.

A client on another device has no access to the server's files. Projects are directories on the server's machine, so a remote client picks a project the server knows instead of using its own working directory. Attachments are sent as bytes.

Webhooks arrive on a separate `node:http` listener with the one route `POST /hooks/<trigger-name>`. It is off by default. `webhooks.listen` in the configuration or `noesis serve --webhooks HOST:PORT` gives its address. The documented way to reach it from the internet is Tailscale Funnel pointing at that local port. Noesis builds no tunnel and does not call Tailscale. Every request needs a valid signature, so the listener may bind any address, and the docs recommend loopback. An unknown name, a disabled trigger, a trigger of another kind, a missing secret, and a wrong method all get the same 404. A wrong signature gets a 401, which helps to find a mistake at the sender. It also lets anyone who reaches the address find out whether a name they guess is a webhook that is on. This was accepted.

We do not adopt `@earendil-works/pi-server` as the server. It is experimental and has no compatibility guarantees. The dependency stays in `package.json`, because Pi's coding agent package imports it without declaring it.

### 4. The inbox

`user_intents` becomes the general inbox. Each item records:

- a caller-supplied id, so that sending the same item twice has no second effect
- the source: a client, a trigger, or another agent
- the session it goes to
- how it is delivered, as before: queued, or sent into the running turn
- the prompt text
- a status and, once a turn has taken it, the turn id

The server stores the item before it acknowledges. Each session runs one turn at a time, and sessions run in parallel. A turn the user is waiting on starts ahead of unattended turns: in each session, items from a client are taken first, whenever they came. An item that no client sent needs one of the places for unattended work. There were two at first. Since 2026-12-25 the number is the setting `unattended.maxConcurrent`, 10 by default, read each time a place is counted, so a change applies without a restart and a lower number stops no run. The place is given back after each turn, and the item that waits longest in any session gets it next. `/steer` without text and taking a message back see only what a client sent.

### 5. Triggers

A trigger is one Markdown file, `<home>/triggers/<name>.md`. There are no trigger folders in projects, so a repository cannot schedule prompts on a machine by being cloned. The front matter holds the settings and the body is the prompt.

```markdown
---
source: cron
schedule: "0 9 * * 1-5"
timezone: Asia/Kolkata
session: fresh
project: /Users/me/work/app
enabled: true
---

Check my open pull requests. For each one with a failing check, find the cause
and fix it if the fix is small. Tell me about the rest.
```

The settings are:

- `source`: `cron`, `once`, or `webhook`
- `schedule`, for `cron`: five cron fields
- `at`, for `once`: a day and a time, local or with an offset
- `timezone`, for `cron` and `once`: an IANA name, by default the server's
- `scheme`, for `webhook`: `github`, `slack`, or `standard`
- `secret`, for `webhook`: the name of the signing secret, one of the home's named secrets. The value is in the sealed `secrets.json` of the home (see `plans/noesis-secret-store-research.md`) or in `NOESIS_SECRET_<NAME>`, and `noesis secrets set <name>` or the tool `secrets.request` asks for it
- `filter` (optional, for `webhook`): places in the JSON body or `header.<name>`, each with one value or a list of allowed values. All must match exactly. A condition compares one scalar value and never matches a list or an object in the body. Header names count in any case
- `ignore` (optional, for `webhook`): the same, and any match drops the event
- `session`: `fresh` for a new session on each event, the ID of an existing session to wake (built 2026-12-25; a session that is gone gives a new one whose first line says so), or the name of one session that this trigger keeps
- `once` (optional, for `webhook`): `true` runs it for the first delivery and then it is done, recorded in `trigger_runs` like a trigger for one time
- `at` (optional, with `once: true`): until when it waits. Then it runs once without a delivery
- `project` (optional): the absolute directory the turn works in, by default the home workspace
- `description` (optional): one line about what the trigger is for
- `notify`: `always`, the default, `failures`, or `never`. It says which runs leave an unread result. The history holds every run
- `enabled`: by default true

There are no settings for the model, the budget, permissions, or overlapping runs.

The file is the whole trigger. The server reads the folder again when a file changes. There are no revisions and no `triggers.*` tools. The agent creates and changes triggers with its ordinary file write tool, and the built-in `noesis` skill teaches it the format. The user edits the same files in any editor. A file that does not parse, or that has the same setting twice, is listed with its error and does not run. The file tools reach this folder from a session of any project, and through any path that leads to it, but no other part of the home.

SQLite holds only what happened: one row for each run or skipped due time of the last 30 days and how it ended, the results nobody has read, which webhook deliveries came, and how many requests were refused and why. The last run of a trigger stays for as long as its file does. The inbox item keeps the prompt text that was used, so the history of a run stays true after the file is edited.

Elo's numbers are the reason the agent writes most triggers: 15% adoption when users built triggers by hand, and 80% when the agent chose its own.

Handling one event takes three steps.

1. **Ingest.** Verify the signature, store the event under the sender's own delivery id, and acknowledge. Slack allows 3 seconds and GitHub allows 10, so no model call happens before the acknowledgement. A repeated delivery id is dropped, unless the delivery never ran: one that was skipped or could not start is replaced by the new one. The body is kept as an artifact file. When 100 deliveries of one trigger wait, the next one gets a 503. During a pause a delivery is acknowledged, recorded as skipped, and not run.
2. **Admit.** Create an inbox item from the trigger's prompt and the payload. The payload is shown to the model inside a labelled block that says it is data from outside, up to 32,000 characters, with the path of the file that has all of it.
3. **Run.** An ordinary turn takes the item. Its result stays in the session, attached clients are notified, and the agent uses its normal tools if it wants to reply in Slack or on GitHub.

A cron fire is the same with no ingest step. Its item id is the trigger name plus the scheduled time, so one tick cannot run twice. Runs missed while the server was down, while the computer slept, or during a pause are skipped, except a missed reflection pass, which runs once afterwards, and so is one that is due while the last run of the same trigger still goes. Deliveries of a webhook wait for each other instead, and none is skipped for a run that still goes. When a trigger is turned off or deleted, its waiting items are taken back and its deliveries recorded as skipped. A run that somebody asked for stays, because it may run with the file off.

A trigger for one time (built 2026-12-24) is due from `at` on until that exact time has a row in `trigger_runs` or an item in the inbox. So it runs late after downtime, sleep, or a pause, and waits for a run that still goes. No migration was needed. The start of the server records the run of an item whose process ended between the two writes. The old runs that are deleted after 30 days leave the last one of the schedule, so a finished trigger stays finished.

Noesis cannot tell which events the agent's own actions caused. `ignore` and `filter` are the tool against a trigger that wakes itself, for example `ignore` on `sender.login`. The pause is the backstop, and the user has to use it. The skill and the docs say so.

A filter on structured fields is validation and stays in code. Whether an event deserves action is a question of meaning, and the model decides it inside the turn. It is free to end the turn having done nothing.

### 6. Action review

This replaces the separate principal, the permission profiles, and the trust marks of the earlier draft.

- **Default.** Every turn runs with the full permission manifest that foreground turns have today. This applies whether the user or a trigger started it.
- **Review.** Before an action runs, a second model reads it and returns `allow` or `flag` with a one-sentence reason. The review sits at the Broker, which all four direct tools and codemode already pass through. One hook covers every action, including those from subagents.
- **Flag.** A flagged action becomes a stored request, and the turn waits. Every attached client shows a notice. The approval screen is drawn by code from the stored action. It shows the exact tool, arguments, saved code, and working directory, and the reviewer's reason. It opens only with a key that means nothing in the composer. It never shows text written by the agent as the description of the action. The user approves or denies. A denial is returned to the agent as a tool error with the reason. When the turn is unattended, the flag also puts an unread notice in place at once, and it goes away with the decision. A reflection pass is the one turn that does not wait: see section 7.
- **What the reviewer sees.** The action, the instruction that started the turn (the user's message or the trigger's prompt), and the recent actions of the turn. It does not see raw outside content such as a webhook body, so text from a stranger cannot argue with it.
- **What counts as dangerous.** This is a judgment, so a model makes it. Its instructions are a short editable file. The starting text covers destruction that is hard to undo, credentials leaving the machine, spending money, and actions that do not follow from the instruction. The user adds personal rules in plain language, such as "always ask before sending email".
- **Reads are not reviewed.** An action whose declared effect class is `read` skips the review. The effect class is a declared fact about a tool, not a guess about meaning.
- **Failure.** If the reviewer errors or times out, the action is flagged.

Two more controls, both small:

- **Stop.** One command halts every running and queued unattended turn and pauses all triggers until the user resumes them. The pause is one flag in SQLite and does not edit the trigger files. Cancelling a single run does not stop an agent that wakes on its next trigger.
- **No spend cap.** The first build had an hourly cap in configuration that paused all unattended work. It was removed on 2026-12-25. SQLite still records what unattended work spent in the last hour, in dollars and, for models without a known price, in tokens, and `noesis server status` shows it. Better ways to watch spending come later.

The existing grants, reservations, and Capability gate stay as they are. This plan does not extend them.

### 7. Scheduled reflection

Reflection keeps its name and changes its shape. One scheduled pass replaces both reflection jobs that exist today, and it is also how Noesis decides by itself what to watch.

**What happens today.** Read from the code on 2026-12-19:

- Every settled turn queues one reflection call. It waits for the user's next message or ten idle minutes.
- That call sees one turn and one reaction. The user and assistant text are cut to 3,000 characters each. It never sees a second turn or a second session.
- A session review runs 30 minutes after a session's last turn. It sees only the user's requests, cut to 600 characters each, with no assistant text and no tool calls. It finds earlier sessions by keyword search, and its own prompt says this "does not match by meaning". It has no tools and cannot write a Program.
- Nothing in code merges similar Capabilities, removes unused ones, or counts how often one is loaded. An earlier audit in `plans/noesis-learning-redesign.md` found 27 narrow, overlapping Capabilities, none ever paused, and most reflection calls returning `no_change`.

**The new design.** Reflection is a built-in trigger file like any other. Its turn is an ordinary agent turn with the full tool set.

- **Schedule.** Once a day by default, at a quiet hour. The user changes the schedule by editing the file, and `/reflect` runs a pass at once.
- **Cursor.** One row records the last turn the previous pass covered. If no turn has settled since then, the pass ends without a model call. The order is a number that SQLite gives each turn when it settles, because a clock can be set back. The cursor moves only over turns that the model of the pass was shown in full: a page that `execute` cut, or of which the pass took only a part, does not count. Only the turns that a pass started itself are left out, so a correction that the user types into its session is read by the next one. Turns that per-turn reflection already learned from are left out, and turns it did not get to before the switch are read.
- **Unfinished passes.** A pass that stops halfway leaves its changes in place and its turns unread. The first page for the next pass lists those changes from the recorded calls, so it does not publish them twice.
- **Flagged actions.** Nobody is there at four in the morning, and a waiting pass would block every later one. So a flagged action in a pass is refused at once and recorded as undecided, the user gets a notice, and the pass goes on and lists it in its report. Other triggers keep waiting, because their one action is often their whole purpose and the user can still approve it. They only block themselves. The reviewer is told that a turn is a reflection pass, from the source of its inbox item. Otherwise it would flag ordinary Capability changes because nobody asked for them. Only the turn of the reflect trigger's own item is a pass. A turn that a message woke in its session is an ordinary one, so its flagged action waits. A pass must wait for the agents it starts, because it ends with its turn.
- **Dry run.** Its decisions are checked like real ones and not carried out. Its own code runs under Node's permission flag and without `node:sqlite`, which ignores that flag, so it can write no files and start no programs. A turn that a message woke in its session stays part of the dry run. Node 22 cannot block changes to the times and permissions of files, the network, or signals to other processes that way, and the output says so instead of promising that nothing can change.
- **Input.** A digest of every turn since the cursor, grouped by session, in pages that one `execute` result shows whole: the request, how it ended, the user's corrections, which Capabilities were loaded, and which tool calls failed. The digest is a starting point. The agent opens any turn in full with the history tools, and for a large backlog it gives one session each to subagents and reads their summaries.
- **Output.** The agent writes Capabilities through the foreground authoring path that already exists, with its publisher, evidence citations, and revert. It writes and edits trigger files with the file tool. It may also save a Program. No second publishing path is added, and the separate reflector and session reviewer code can be removed.
- **Report.** Each pass is its own session and ends with a short message: what it changed and why, or that it changed nothing. The user opens that session to ask about a change or to undo one. Changing nothing stays the normal result.

**What a wider view makes possible.** These are the improvements worth taking now, because each one falls out of seeing many turns together.

1. **Repeated corrections across sessions.** The same correction given in three sessions is visible as one pattern. Today each occurrence is judged alone, and the session review can only find the others by keyword.
2. **Judging with hindsight.** Today the only reaction is the next message. A pass that runs later also sees whether the user redid the work, came back to the same problem the next day, or kept using the result. Outcome judgments for the track record come from this fuller view. The auto-pause rule stays in code as it is.
3. **Merging and pruning.** The pass reads the whole library next to how each Capability was used. It merges overlapping ones and pauses those never loaded. This needs one small addition in code: a count of loads per Capability, which the runtime already knows at turn time and does not store.
4. **Repeated work becomes a Program.** The same sequence of tool calls across sessions is a candidate for a saved Program. The reflection turn has tools and can write and test one, which the session reviewer cannot do today.
5. **Contradictions.** Two Capabilities that give opposite guidance, or one that conflicts with something the user said later, show up when both are in view.
6. **Repeated failures.** A command or tool that fails the same way in several sessions becomes guidance on what to do instead.
7. **Tuning triggers.** The pass reads the results of trigger runs. It quiets or removes triggers whose results the user ignores, and adds ones for things the user checks by hand again and again. Its prompt asks for a small number of active triggers, since Elo reports that one pass watches only a handful well.
8. **Cost.** One pass over a day of turns replaces one call per turn, most of which returned `no_change`.

**What is lost, and the answer to it.** Learning is slower. A correction made in the morning is not learned until the next pass. Two things cover this. The foreground agent can already write a Capability on the spot when the user says to remember something, and that path stays. The schedule is a line in a file, so a user who wants faster learning sets a shorter interval.

When an unattended turn finds something worth raising, it writes a message in its session and clients show a notification. No separate proposal object is needed.

### 8. Other agents

Another Noesis instance or another agent sends a message the same way any client does: it submits an inbox item. `AgentAddress` gains a `peer` kind so the session can show who sent it and the agent can reply. A2A and ACP adapters are left until there is a specific agent or editor to connect.

### 9. Extension points

There is no in-process plugin API. Noesis is extended in four ways:

1. **The client contract.** Any program can be a client. A Slack bot, a web page, and a phone app are all clients.
2. **Trigger files and Programs.** A new reaction is a new file. A Program handles logic that must be exact.
3. **MCP.** Tools already come this way.
4. **The generic webhook route.** Standard Webhooks, GitHub, and Slack signature schemes cover most senders.

### 10. Durability

SQLite stays the one authority for operational state. No workflow engine is added.

A turn that a crash or a stop cuts off goes on at the next start, as the same turn. Built 2026-12-24, with the durability ideas of Pi Durable and without its package.

- **The journal.** Migration 72 adds `run_journals`, one row for each running turn, and `run_journal_entries`, which is append-only. `packages/runtime-pi/src/journal-storage.ts` implements Pi's `Storage` over them: a commit is durable first and in memory after. Streamed pieces of an answer are not kept, because a request that was cut is sent again. The rows are deleted in the transaction that settles the turn, and when the user interrupts it.
- **Going on.** The turn keeps its id, frozen plan, catalog, permissions, inbox item, origin, and place in the queue, and settles in the ordinary way. The journal's header holds digests of the prompt, tools, model, and skills, and the Noesis release. When one differs, or the project folder is gone, the turn ends as aborted and the session says why. After an update it says that Noesis was updated. After three times it ends as failed. The pause and the limits of unattended work are checked before a turn goes on.
- **Tool calls.** `apps/noesis/src/interrupted-execution.ts` and the Broker decide what a cut call becomes. The rule is in `AGENTS.md`. A direct action that waits for approval is asked again without a new review, and a `secrets.request` that the model called directly is asked again too. The same calls inside `execute` cannot go on, because the code that made them is gone. The model learns which they were.
- **Stopping.** `noesis server stop`, `restart`, SIGTERM, and one Ctrl+C on `noesis serve` close the webhook listener, start nothing new, and wait at most 30 seconds until each turn is at a safe point. Pi's `before_request` and `before_tool` hooks hold it there, before Pi records that the next step begins, so its messages are those of a turn that never stopped. `--now` or a second Ctrl+C skips the wait. Quitting `noesis --standalone` waits at most 5 seconds. The launchd and systemd files allow 60 seconds.
- **Starting.** Turns go on once the server answers, those of the user first.
- **Updating.** `noesis update` stops the server of the home, installs, and lets the installed program start it again with `noesis server start`, so that no process runs old code over new files and an installed server comes back through launchd or systemd. A turn or a subagent task cannot go on in another release. So the update changes nothing while the server works, unless `--now` is given. A failed installation starts the old server again. `noesis server status` and the TUI say in one line when the server and the program are of different releases, also for a server on another device, which states its release in `readServerState`. They never restart it by themselves.

- **Subagents.** Their tasks go on in the same way, with the same journal keyed by the task id. `packages/runtime-pi/src/run-resume.ts` has what both kinds of run share. The supervisor schedules unfinished tasks at the start, those that ran first, within the ordinary limit of eight. A task settles in one transaction with its journal and the notice for its requester. A message counts as read once it is in the journal of the run that reads it, and otherwise waits again. The code of an `execute` that waited for a child is gone, so its result says that the wait was cut and the child goes on, and the child's result comes as a notice.
- **Waiting.** A trigger with `source: once` is the durable form of it. A turn that wants to look again tomorrow writes one and ends.

One gap stays: a turn whose process dies in the short time between taking its item and the first write of its journal ends as aborted, and a trigger's run then as failed.

## Order of work

Each phase ships by itself and leaves the product working.

**Phase 1. Extract the contract (built 2026-12-19, under review fixes).** Create `packages/protocol` and move the client port into it. Replace the single observer with a per-session numbered event log and many subscribers. Turn forms and sign-in prompts into stored requests. Build the in-process host and run the TUI on it. No user-visible change.

**Phase 2. The server (built 2026-12-19).** Every member of the port is a request or a stream of plain data. One server serves every project of a home. Each session records its project directory in `sessions.project_root`, and the permission manifest, skills, and project MCP servers are kept per project. Global MCP servers are one connection for the whole server, with one credential and one refresh at a time. Sessions load when they are first used and are unloaded after five idle minutes, and a project is closed with its last loaded session. A session whose directory is gone can be moved to another one, which `session_project_moves` records.

`noesis` and `noesis run` start a detached server when none runs, and `--standalone` keeps everything in one process. First-run setup happens in the terminal's own process before the server starts. `noesis serve --listen` adds the TCP listener for the tailnet: a bearer token on every request, no `Origin`, a matching `Host`, and only Tailscale or loopback addresses unless told otherwise. `apps/noesis/src/remote-port.ts` lists what it refuses: trusting a project, attachments by path, MCP servers that run a command, and MCP sign-in, whose browser has to return to the server's machine.

`server.listen` in the configuration gives every server start, also one in the background, the address for other devices.

**Phase 3. Action review (built 2026-12-19).** `apps/noesis/src/action-review.ts` holds the rules, the fixed rule, and the reviewer call. The Broker calls it before each effect. The direct `execute` tool does not pass the Broker, so its source is reviewed at the same hook function before it runs. Verdicts are in `action_reviews`. Still to do on real sessions: measure the delay and the rate of wrong flags. The original scope was: add the reviewer hook at the Broker, the rules file, the stored request for a flagged action, and the fixed approval screen in the TUI. Measure the reviewer's delay and its rate of wrong flags on real sessions. This phase is useful in the TUI before any trigger exists, and it must be in place before unattended turns are.

**Phase 4. Triggers and cron (built 2026-12-19).** `apps/noesis/src/trigger-files.ts` reads the files, and `apps/noesis/src/unattended.ts` fires them, limits how many run at once, records what they spend, and pauses them. `user_intents` has a `source` column and accepts a caller's id. `trigger_runs`, `unread_results`, `unattended_pause`, and `unattended_spend` hold what happened. A fire puts an item into the ordinary inbox of a session, and an ordinary turn takes it. `/triggers`, `/pause`, and `/unpause` are in the TUI, and `noesis triggers`, `pause`, and `resume` on the command line. The client port also has `runTrigger`, which runs a trigger at once through the same scheduler, and `markTriggerRead`, which `/triggers` uses when a row is selected. A run can report to another conversation with `agents.send`. A review after this phase made the rule for unattended work total: a turn is attended only when its inbox item has the source `client`.

**Phase 5. Scheduled reflection (built 2026-12-20; the comparison is still to do).** `apps/noesis/src/reflection.ts` holds the trigger file, the digest, the tool that records judgments, and the recorder of a dry run. `apps/noesis/src/reflection-comparison.ts` prints a dry run next to what per-turn reflection recorded. `reflection_state` is the cursor and `capability_loads` the load count. The method of a pass is the Reflection section of the `noesis` skill. `/reflect` and `noesis reflect` start a pass. `reflection.mode` selects `scheduled`, the default, or `per-turn`.

A review after this phase changed what counts as read, what a pass does with a flagged action, what a dry run promises, and the order of turns. Section 7 describes the result. One gap stays: the load counts from before this phase miss Capabilities that the user invoked by name, because the recorded name ends in a hash that SQLite cannot compute.

Still to do: run `noesis reflect --dry-run --since DATE` with a real model over real history that per-turn reflection covered. When the pass finds at least as much, remove the per-turn job, the session review job, and the switch.

**Phase 6. Webhooks (built 2026-12-20).** `apps/noesis/src/webhooks.ts` holds the listener, the three signature checks, `filter` and `ignore`, and the block the model sees. `apps/noesis/src/unattended.ts` stores and admits deliveries, and `webhook_deliveries` records them. `apps/noesis/src/secrets.ts` keeps named secrets, which a webhook trigger reads by name, with `noesis secrets` and the tools `secrets.request` and `secrets.list`. The way in from the internet was decided on 2026-12-20: Tailscale Funnel to the local port. Slack Socket Mode and an always-on host were not chosen.

**Phase 7. Server commands and past results (built 2026-12-20).** `apps/noesis/src/server-commands.ts` holds `noesis server start`, `stop`, `restart`, `status`, `logs`, `install`, `uninstall`, and `invite`. `apps/noesis/src/server-service.ts` writes the launchd agent or the systemd user unit. The service manager starts a server again only after a failure, so a server that was told to stop stays stopped. Loading the service was not tried on a real launchd or systemd.

Migration 70 gives `trigger_runs` one row for each run or skip, and adds `webhook_refusals`. The port has these new members: `readServerState`, `listTriggerRuns`, `updateTrigger`, `checkTrigger`, and `proposeReviewRule`. `markTriggerRead` takes a run, or nothing for all. An approval may carry `keepRule`, and the server then adds the proposed sentence to `review-rules.md`. The reviewer writes that sentence and keeps judging from the text of the file. No code compares actions with rules.

**Later, when there is a need.** Peer agents, and A2A and ACP adapters.

Phases 1 and 2 are the client-server experiment and can be judged before any trigger work starts. Phase 5 does not depend on Phase 3, so the two can be built in either order.

## Rules in AGENTS.md that must change

- "Run reflection ambiently on every settled foreground turn ... once the user's reaction is known." Reflection becomes a scheduled pass over all turns since the last pass, including unattended ones. `no_change` stays the normal result.
- "Each Capability keeps a track record of judged outcomes from turns that used it." It stays, and the judging moves into the pass.
- "Irreversible external actions without foreground user intent ... require an explicit approve, deny, or change decision." The reviewer now decides which actions need the user. The fixed rule goes away for actions, and "foreground user intent" needs no definition in code.
- "Recorded definition revisions resolve to immutable, byte-stable snapshots." Trigger files are the exception: they record no revisions, and the inbox item keeps the prompt that ran.
- "The session reviewer and the foreground agent promote a Program." The session reviewer no longer exists, and the scheduled reflection turn takes its place.
- "The TUI ... renders read models." It stays true, and the read models now arrive through the protocol package.
- New rules: one server process owns a home; every inbox item is stored before it is acknowledged; content from outside is shown to the model as data; a second model reviews every action that is not a read, and a flagged action waits for the user.

Everything else stays: SQLite as the one authority, the four provider-facing tools, the Broker, Pi limited to `packages/runtime-pi`, one learning system with one publisher, and a credential-free CI. `docs/product-thesis.md` and `docs/product-experience.md` need an update for the persistent agent and for scheduled reflection before Phase 4. `plans/noesis-learning-redesign.md` describes the per-turn design and should be marked as replaced when Phase 5 ships.

## Decisions needed

None are open. These were settled last, the first two on 2026-12-19 and the third on 2026-12-20:

- Scheduled reflection runs once a day by default, with `/reflect` for a pass on demand. The user changes the interval in the trigger file.
- Per-turn reflection is removed once the comparison in Phase 5 shows the scheduled pass finds at least what per-turn reflection found. The two loops do not run side by side after that.
- Webhooks reach the laptop through Tailscale Funnel, which points at a listener of their own. Noesis builds no tunnel.

## Risks

- **The reviewer misses something.** It is a model and it will sometimes allow an action it should have flagged. Under this design that is the accepted cost of a capable agent. The reviewer not reading outside content, and the stop command limit the damage. Credentials stay out of prompts, as they do today.
- **A stranger's text steers the agent.** A webhook body or a Slack message can carry instructions. The data label helps, and the reviewer checks each action against the instruction that started the turn.
- **The reviewer flags too much.** Then the agent is slow and the user stops reading the prompts. The rules file and the measurement in Phase 3 are how this gets tuned.
- **One reflection pass changes too much at once.** A per-turn mistake touches one Capability. A bad pass could merge or pause several. The report, per-Capability revert, and a prompt that asks for few changes per pass limit this.
- **A large pass misses small things.** A model reading a day of work may skip a detail that a per-turn call would have caught. The comparison in Phase 5 is the check.
- **A trigger file is edited while it runs.** The running turn keeps the prompt it started with, and the next fire uses the new file.
- **Cost with nobody watching.** Nothing limits this since the spend cap was removed. A retry loop can run overnight. The server status shows what the last hour cost, and the pause stops it.
- **The agent talks too much.** One source calls over-responding the main failure of chat agents. The model must be free to end a turn with no message.
- **The contract changes under clients.** OpenCode's rewrite broke every integration. Keep the contract small and carry a version in the handshake.
- **The composition root.** `apps/noesis/src/runtime-composition.ts` is about 6,700 lines. Phase 2 took the single project out of it and did not split it up.

## Sources

From Readwise:

- Nader Dabit, "You Could've Invented OpenClaw": https://x.com/dabit3/status/2021387483364151451
- Armin Ronacher, "Pi: The Minimal Agent Within OpenClaw": https://lucumr.pocoo.org/2026/1/31/pi/
- Armin Ronacher, "Absurd In Production": https://lucumr.pocoo.org/2026/4/4/absurd-in-production/
- Armin Ronacher, "What is Codemode": https://lucumr.pocoo.org/2026/10/6/codemode/
- Ishaan Sehgal, "The Log Is the Agent": https://x.com/ishaansehgal/status/2065129901427130678
- Burak Emre Kabakcı, "Self-Improving Agents Are Event-Sourced": https://lobu.ai/blog/self-improving-agents-are-event-sourced/
- Ramp, "Why We Built Our Own Background Agent": https://builders.ramp.com/post/why-we-built-our-background-agent
- Cursor, "What we've learned building cloud agents": https://cursor.com/blog/cloud-agent-lessons
- Anthropic, "Scaling Managed Agents": https://www.anthropic.com/engineering/managed-agents
- Meta, "How We Built Safety Into Muse": https://research.meta.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse
- Jeremy Morrell, "Extensible Software in the age of LLMs": https://jeremymorrell.dev/blog/extensible-software-in-the-age-of-llms/
- Matt Carey, "Give your agent a computer": https://mattzcarey.com/blog/agent-computer
- Bilgin Ibryam, "Taxonomy of AI Agents": https://generativeprogrammer.com/p/taxonomy-of-ai-agents-headless-ambient
- Random Labs, "Designing a programmable runtime for agent orchestration": https://randomlabs.ai/blog/onyx
- Walden Yan, "Don't Build Multi-Agents": https://cognition.ai/blog/dont-build-multi-agents
- Mario Zechner, "What I learned building an opinionated and minimal coding agent": https://mariozechner.at/posts/2025-11-30-pi-coding-agent/
- Dan Shipper, "Agent-native Architectures": https://every.to/guides/agent-native
- "Job queues are deceptively tricky": https://typesanitizer.com/blog/job-queues.html
- Dan Farrelly, "Background agents are here": https://x.com/djfarrelly/status/2052779234234380479
- Hermes Agent deep-dive report (compiled by a model, and its own notes mark parts as wrong): https://docs.google.com/document/d/1sZ9Y3xIpoStd1J0ELhhWOwwlxDLzMwPw341woA5Y2-0/mobilebasic

Read directly on request:

- LangChain, "Building Persistent Agents" (2026-12-08): https://www.langchain.com/blog/building-persistent-agents
- Elo, "The future is proactive" (2026-12-14): https://www.elo.ai/blog/the-future-is-proactive

From project documentation and source:

- OpenCode: https://opencode.ai/docs/server, https://opencode.ai/docs/build/plugins, https://opencode.ai/docs/migrate-v1, and `packages/protocol/openapi.json` in `anomalyco/opencode`
- OpenClaw: https://docs.openclaw.ai/concepts/architecture, https://docs.openclaw.ai/concepts/queue, https://docs.openclaw.ai/automation/cron-jobs/webhooks
- Hermes Agent: https://hermesagent.com/docs/developer-guide/gateway-internals
- Agent Client Protocol: https://agentclientprotocol.com/protocol/overview
- A2A: https://a2a-protocol.org/latest/specification/
- Claude Code: https://code.claude.com/docs/en/channels, https://code.claude.com/docs/en/routines
- Standard Webhooks: https://www.standardwebhooks.com
- Slack request signing: https://docs.slack.dev/authentication/verifying-requests-from-slack
- GitHub webhook validation: https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
- Pi server, protocol, and durable packages in the local `pi-mono` reference clone

Facts about OpenClaw, Hermes, ACP, A2A, Claude Code, and the webhook rules came through page summaries. Check exact field names and numbers at the source before writing code against them. The OpenCode facts were read from its repository.
