# Noesis product experience

## The core loop

Noesis follows one broad loop, but it does not force every session through every step:

1. Understand what the user wants to achieve and how they want to work together.
2. Think together when the problem is unclear. Act directly when the request is clear.
3. Return something useful now, such as an artifact, decision, explanation, sharper question, or program.
4. Settle a durable turn trace with the messages, actions, outcome, and exact revisions involved.
5. Reflect on all turns since the last reflection, once a day, without interrupting the conversation.
6. Change nothing, or create, revise, pause, restore, or retarget exact Capabilities.
7. Activate ordinary Capability revisions immediately. A revision contributes its instructions and may attach one exact saved Program revision.
8. Pause only credential export, recovery or audit control, and irreversible external actions without foreground user intent for an explicit decision.
9. Select globally eligible Capabilities by semantic relevance on later turns, unless the user has made one always active. Keep every reason and exact revision inspectable.

The current interaction must be useful on its own. Development over time is an added benefit, not a cost charged to every conversation.

An explicit project change does not wait for this loop. Noesis may publish and use a project or global Program in script or workflow mode at once through `execute`. Reflection may later consolidate its lessons into a Capability.

Deliberate self-improvement does not wait for the daily reflection either. While working with the user, the foreground agent can inspect current Capabilities, gather evidence, and author one complete create, revise, pause, restore, or binding-change decision. Protected code supplies the admitted turn and evidence, records exact immutable materials, checks the expected binding, and applies the same gate that reflection uses. It does not make a second model call to reinterpret the foreground decision. The resulting revision is eligible from a later frozen turn.

## How Noesis works with the user

Noesis has two default collaboration approaches. It infers them from the conversation. The user does not need to configure a mode.

| Approach     | When to use it                                                        | What Noesis does                                                                                                           |
| ------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Work with me | The task is unclear, exploratory, educational, or calls for judgment. | Surface assumptions, develop the question, preserve uncertainty, offer alternatives, and keep the user's reasoning active. |
| Do for me    | The user asks for a clear outcome within a clear scope.               | Act directly, make reasonable decisions, report important tradeoffs, and return the finished result.                       |

The user's words take priority. Phrases such as "just do it," "think this through with me," or "teach me instead of solving it" should change how Noesis works without a setting or command.

The approach can change during a session. A build can expose something the user needs to learn. Reflection can turn into execution. An open discussion can end with a concrete task. Noesis should preserve why the change happened.

### Slash commands and literal text

Only recognized command syntax is handled by the TUI. Unknown slash prefixes, paths such as `/tmp/report.txt`, and slash mentions within prose remain ordinary message text. No-argument commands match the whole message, so `/help explain this` is text rather than a help invocation. To discuss an exact command literally, quote it or put it in a sentence.

Inspection commands and their feedback stay outside the model's conversation. They remain available during active turns and session changes, even when draft attachments are still preparing. A later prompt does not cancel a pending inspection result; switching sessions discards results belonging to the old session.

Turn controls keep their own semantics. `/steer MESSAGE` delivers its payload to the active turn, and bare `/steer` promotes queued input. Skill invocations, including `/skill:NAME` and `/refine`, go to the runtime rather than being consumed as local commands. Session-changing commands remain serialized and explain when the user must wait or interrupt. `/queue resume` cannot release a queue while a session command owns it.

### Composer attachments

`Ctrl+V` attaches local copied files or a clipboard image; `/attach <path>` attaches an image or file. A compact strip above the editor shows a small image preview where supported and numbered text labels everywhere else. `/detach` removes items. Original files travel with the durable message through the queue, restoration, and session replay. Failed admission retains the draft. See [composer attachments](composer-attachments.md) for terminal support, clipboard helpers, limits, and model behavior.

### Session continuity

You can continue a long conversation without carrying its full transcript into every model request. Noesis records notes from older work once, keeps recent messages in full, and retrieves original evidence when needed. This avoids repeatedly rewriting earlier notes and limits how much history each future request includes. The [compaction guide](session-compaction.md) explains the user controls and cost tradeoffs.

`/context` opens a compact inspector with one input-budget bar, estimated usage, and a token count for each section. Empty sections start collapsed. Enter opens a section's content preview. Tools appear as separate names and descriptions; `s` shows or hides their indented parameter schemas. The Skill catalog shows highlighted names and readable descriptions, with XML escapes decoded. Truncated skill catalogs still format complete entries and preserve unfinished or unrecognized material as captured text. Truncated or unrecognized tool previews remain visible as captured text. The `?` view shows the model window, input budget, output reserve, and accounting details.

The header also shows the last request's cache hit rate, calculated as cache-read tokens divided by total input tokens. Cache writes count toward input but not hits. Output tokens do not enter the calculation. This uses Pi's normalized usage accounting, independently of the component estimates. With valid nonzero input usage, zero cache reads displays `0%`. Missing or invalid input usage displays `—`. Pi normalizes omitted cache counters to zero, so this metric describes cache reads reported through Pi. A new request clears the previous cache report until its response arrives.

After a request, the inspector shows the last request captured after tool-result projection. Before a request is available in this process, it shows a labelled startup or resumed-session preview. This preview includes the base system prompt, skill metadata, the actual four foreground tool definitions, and retained conversation. Preview and execution share the tool contracts and Pi adapters, so inspection needs no model call or executable tool handlers. Capability selection resolves when a turn is admitted. Installed skill bodies do not count until loaded. Component estimates exclude provider-specific framing and do not claim to reproduce billing.

`/capabilities` opens the existing `/learning` explorer filtered to active Capabilities. The all-activity filter still provides access to paused Capabilities and historical records.

Long sessions may compact older settled turns into independent, immutable continuity notes while keeping recent transcript messages raw. A bounded session notebook keeps the most recent note windows resident; omitted windows remain searchable from the current session through their original messages and tool traces. Repeated compaction never summarizes prior notes again. Compaction never deletes or rewrites the visible transcript. Resume and search still use the complete original conversation. Only future model context becomes smaller.

Automatic compaction is enabled by default. `context.autoCompact: false` disables the automatic trigger, not manual `/compact` or existing notebooks. Over-budget turns then stop with guidance. Startup and resumed-session context previews show the same assembled notebook used for turn admission.

When Noesis stops or crashes during a turn, the turn goes on where it was as soon as Noesis runs again, with nothing done twice. The session shows a short line, "Continued after a restart", at that place. An action that waited for the user's approval is shown again. A command that was cut in the middle is not run again: the model is told that it was cut and checks what it changed. Escape ends a turn for good. A turn that cannot go on exactly as it was, for example because an update changed a tool, ends there, and the session says why. The agents that Noesis started go on by the same rules, and each of their results reaches the conversation once.

The visible user and assistant messages from a failed or aborted turn remain in later context and are labelled as unfinished. They are not queued again or retried automatically. A later request such as "keep going" can therefore refer to the same current-session history the user sees.

If the user submits a prompt while a turn or a session command is still running, Noesis queues it and delivers it in order. Commands that change the session run one at a time, so later prompts always reach the resulting session.

Explicit steering stays inside the active turn and reaches the model at the earliest safe boundary. Until delivery, the queue surface shows the exact steering message as waiting for that boundary. A tool call that has already started finishes normally. If the same assistant response proposed more tool calls, Noesis records the not-yet-started calls as skipped and delivers all pending steering messages before the next model request. An active `execute` call remains one atomic tool call, including its nested work.

The main chat renders provider-visible thinking as a distinct, subdued trace before the corresponding answer. Thinking remains inspectable after resume but never becomes conversation history or a model instruction. While a turn is active, one fixed-width status glyph animates without moving the surrounding footer; it stops as soon as the work settles.

Quitting disables new input and shows an animated closing state through application cleanup, before relinquishing the terminal. Pi sessions release provider-owned connections and timers when they close, including when the installed package contains separate Pi dependency instances.

Bare `/reasoning` opens a picker and `/reasoning LEVEL` changes effort inline for the current session. `/model` opens a fuzzy-searchable picker for the current provider, while `/model ID` offers live current-provider model completions as a fast path. The model picker finishes by choosing one of the model's supported reasoning levels. `/provider` instead opens a connection-focused provider picker: it shows connection sources, selects a provider without opening the model list, and can disconnect stored OAuth or API-key credentials after confirmation. Environment-owned credentials are labelled and remain externally managed. Selecting a disconnected provider opens its OAuth or masked API-key flow first; only successful authentication allows catalog refresh and creation of a new session on the provider's default model. Authentication input remains ephemeral UI state and never becomes a transcript message or model input. Cancelling authentication preserves the current session. Selecting an authenticated different provider or model starts a fresh session, preserves the previous session for later resume, and never replays its transcript through the new route. The current model catalog renders immediately, refreshes compatible metadata from `pi.dev` in the background, and retains existing choices if refresh fails. Catalog refresh affects only later selections; it does not rewrite the active route, prompt, transcript, or tool schema. If a model request receives HTTP 401 before visible output while using stored OAuth, Noesis refreshes the credential atomically and retries once across foreground, background-role, subagent, and MCP sampling calls. It never replays a request after visible output; repeated rejection, refresh failure, and API-key rejection all return reconnect guidance. `/resume` opens the saved-session picker and restores the selected session through the same resumability path used at startup. The picker can delete an idle, non-current session from resumable and searchable history after confirmation; exact learning and audit evidence remains intact. Sessions with no conversation or recoverable queued work are purged instead of becoming saved-session clutter. Selecting the current model with a different reasoning level updates only the current session. The picker and the settled TUI say which case applies so prompt-cache isolation is a visible product guarantee, not an implementation surprise.

## Selective learning

### A contract for lasting learning

Every proposed lasting lesson must answer:

- What did Noesis observe?
- Which evidence supports it?
- Where should it apply?
- When should it help again?
- What behavior should change then?
- What would make it outdated, wrong, or harmful?

If Noesis cannot answer these questions well, it should make no lasting change.

New learning is globally eligible and relevant by default. Noesis lists it with its skills by name and "when" text, and the model loads it only for requests where it applies.

The reflector or the user may choose project or session scope. The user may also make a Capability always active. Every scope or mode change creates a binding revision instead of rewriting history.

### Quiet, not compulsory

Reflection runs by itself once a day. One pass reads every turn since the last pass, in all projects, with the user's corrections and with what the user did afterwards. Because it sees many turns together, it notices what one turn cannot show: the same correction in several sessions, two Capabilities that overlap, a command that keeps failing, or a trigger whose results nobody reads. It judges with hindsight whether each Capability helped.

Changing nothing is a normal result, and such a pass says nothing. A pass that changed something leaves a notice and a short report in its own session, with what it changed, why, and how to take it back. The user should not have to run learning commands or manage an experiment pipeline. Who does not want to wait can use `/reflect` for a pass now, or tell Noesis to remember something on the spot. The schedule is an ordinary trigger file that the user can change or turn off. Reflection is one use of parts that are open to the user: any trigger can read what happened since its own last run and learn from it, so a journal, a weekly review, or another way of learning is one more file, and not a feature that Noesis has to have.

`/learning` shows how each Capability has done in the turns that used it, when the last pass ran, and when the next one is due.

The user may nevertheless ask Noesis to improve itself explicitly, or invoke `/refine`. Both load the built-in `noesis` skill, which progressively explains how to choose a lasting form, inspect current state, and publish an exact Capability decision. Program authoring guidance lives in the separate `execute` skill. This guidance is not repeated in the default system prompt.

The TUI shows important outcomes as notifications instead of adding them to the transcript. For example:

```text
Capability active · Preserve review-only constraints
Capability updated · Verify research against primary sources
```

Routine reflection does not interrupt the conversation. Credential export, recovery or audit control, and irreversible external actions without foreground user intent require an explicit decision through protected code.

## When the server goes away

A terminal says at once in its status line that its Noesis server is gone, and what happens next. If the server crashed, the terminal starts it again by itself. If it was told to stop, it stays stopped until the user sends a message, which starts it again. A message sent in between waits for the server and runs once. A terminal that uses a server on another device cannot start it, so it waits and says so.

## Action review

Noesis acts without asking for most things. Before it changes a file, runs a command, or reaches the network, a second, smaller model reads that action and lets it run or flags it. Reading does not need a review.

A flagged action waits for the user. Every open Noesis shows a line that says so, also one that shows another session, and the first answer counts. The line takes no keys. The user opens the action with Ctrl+R and decides with Ctrl+Y or Ctrl+N, which mean nothing in the composer, so typing a message can never approve anything. The screen shows the exact tool, its arguments in full, the saved code it runs if there is any, the working directory, the project, and the trigger or the session it comes from. Approving counts only once all of it was on the screen. Noesis draws it from the stored action, so the agent cannot describe its own action there. The reviewer's reason is marked as the reviewer's opinion. Approving runs the action once. The agent is told when an action was denied, with the reason if the user gave one, and goes on from there. Other actions that need no approval keep running.

The reviewer sees the action, what the user asked for, also earlier in a session that a trigger woke, the agent's last few actions, and what the user denied earlier in the session. It does not see files, web pages, or other results that a tool returned, so text from a stranger cannot argue with it. It is still a model and can be wrong in both directions. If it fails or takes longer than 30 seconds, the action waits for the user.

An action of a trigger has a third choice: approve it and stop asking about this kind of action from this trigger. The reviewer writes that permission as one plain sentence, the user sees all of it and confirms it, and the server adds it to the user's rules. The agent cannot start this, and the sentence is an ordinary rule that the user can change or delete.

What gets flagged is up to the user. The rules are a short text in `review-rules.md` that they can change in their own words, such as "always ask before sending email". A change to that file with the file tool, or to the review's settings, always waits for the user. Other ways to the same end, such as a shell command, are for the reviewer to catch. [Action review settings](configuration.md#review-the-agents-actions) explains both.

## Work nobody started by hand

Noesis can act on a schedule, once at a later time, or when another service such as GitHub or Slack sends a webhook, while the user does something else. The user asks for it in their own words, and Noesis writes a trigger: one Markdown file that says when to start and has a prompt. The file is the whole trigger. The user can read it, change it, or delete it like any other file.

A triggered turn is an ordinary turn. It has the same permissions and the same action review, with the file's prompt as the instruction. The reviewer is told that this prompt comes from a file, which the agent may have written, and not from the user. An action that needs the user waits until they come back, or is refused at once when the file says so. Turns the user starts never wait for triggered ones.

The result stays in the session of the run. Open clients show at most one line for results and one for actions that wait, and the list of sessions marks results nobody has read. A result is news and looks like news. Only a run that failed, an action that waits for the user, and a pause look like a warning. A message that a run sends to another conversation appears there at once, marked as unread, and starts no turn. A run with nothing worth telling says nothing. The user can also ask to hear from a trigger only when it fails, or never. The transcript marks a turn that a trigger started.

An event from a webhook is something others wrote. The agent sees it as data next to the prompt, and the reviewer never sees it. Only signed events count, and the user enters the secret for that in a command, never in the conversation or in the file. A run whose own action causes a new event would start itself again. The file says which events to ignore. Nothing else stops such a loop by itself, so the user pauses it.

The user can always see what is scheduled or waits for events, when it runs next, what is missing for it, and how it last went. `/triggers` shows all of it in one panel, says how to fix a trigger that cannot run, and marks the ones with new results. Selecting a trigger there shows its result and marks it as read. The others stay unread until the user selects them or marks everything as read. Enter shows its past runs with the whole text of each result, also for a trigger whose file is gone. From the same panel the user runs a trigger now, checks what it needs, turns it on or off, renames or describes it, or pauses everything. Making a trigger and changing what it does stay a conversation with Noesis, or an edit of the file.

Opening a run's session leaves the user's conversation, so the screen says whose session it is, and `/back` returns.

Triggers run only while the server does. `noesis server install` starts it at login, and `noesis server status` says what it does now.

One command stops all of it, also what is running now, until the user lets it go on. Every client shows that it is stopped. Nothing limits what this work spends. The server status shows what it spent in the last hour. Runs that were missed are not made up for, except when the file asks for one run that makes up for them, as reflection does, and except work for one time, such as a reminder. That runs late rather than not at all, never twice, and the panel shows it as done afterwards.

The same limits and the same stop hold for everything a person did not start: a triggered turn, the agents it uses, and a turn that another session's message woke. How many such turns run at the same time is a setting, ten unless the user changes it, and they never hold up a turn the user starts. `noesis --continue` and the list of sessions show the sessions the user started. Those of triggers are in a list of their own. A run that had nothing to say is removed after a week.

[Run work on a schedule](configuration.md#run-work-on-a-schedule) and [Run work when a webhook arrives](configuration.md#run-work-when-a-webhook-arrives) have the file format and the limits.

## Self-improvement the user can understand

Improvement may feel effortless, but it should never be hidden.

Each Capability has a history that the user can inspect. A Capability describes an ability, and its exact effects show how that ability is delivered. It connects:

- the observation and exact evidence
- the intended future use and where the change applies
- the old behavior and proposed change
- the exact Capability revision involved with its folder snapshot, and any saved script or workflow revision it attaches
- its immediate activation or pending consequence decision
- the exact version frozen into any turn, derivable from that turn plan
- later feedback and successor revisions
- prior revisions that the user can restore.

The main interaction remains conversational. A user can ask, "Why did you work with me instead of doing it?", "What have you learned about this project?", "Why did you use this ability?", or "Undo that change." Commands and detailed views can offer precise inspection, but they are not the only way to use the system.

`/learning` opens an interactive explorer built with the same terminal components as the rest of Noesis. When there is no Capability to show, it opens on the recent activity. Wide terminals show the activity list and selected record together. Narrow terminals open the selected record as a separate view.

The top line says when the last reflection ran, what it read, and when the next one is due. One key opens its whole report. The default filter shows active and recently revised Capabilities, protected decisions, feedback, and failures. Routine `no_change` reflections appear as a bounded summary. Failed reflections remain in an expandable section.

Each Capability shows the path of its editable file, its guidance, any attached Program and its script or workflow mode, and its track record in turns that used it. The detail pane opens the exact file revision or saved definition behind each effect. It also shows the decision, applicability, binding, revision history, cited evidence, considered inputs, feedback, and related records.

Enter opens the highlighted record. Tab moves among expandable sections inside the record. Escape moves back one level. Evidence sections show readable previews first, then a larger bounded set on demand. The raw view preserves exact IDs for debugging and still redacts sensitive material.

The `/learning` interface renders a read model. It never becomes a second authority for learning state.

Challenging a lesson does not erase history. Noesis records the correction and may narrow or retire the current revision. It keeps the evidence behind the earlier behavior. A revert restores the prior complete version instead of rebuilding it from files that may have changed.

Reflection or the foreground agent may activate an ordinary exact Capability revision immediately. Both use the same publisher, evidence rules, immutable revision format, compare-and-swap binding, and protected consequence gate. The user can inspect its effects, pause it, retarget it, revise it, or restore it from `/learning`.

Subagents may investigate or critique a possible refinement, but they cannot publish it. The foreground agent retains the richer user collaboration context and makes the final semantic decision.

The model creates project or global Programs in script or workflow mode through `execute`. A Capability that uses a Program points to the same immutable definition revision. It never creates a parallel executable definition.

Credential export, recovery or audit control, and irreversible external actions without foreground intent pause for an explicit approve, deny, or natural-language change decision. Protected code retains ownership of workspace integrity and exact restoration.

## Representative user flows

### A consequential question becomes a build

The user arrives with an important but unclear question about what to build or why a direction matters.

Noesis works with the user. It surfaces assumptions, recalls relevant prior thought, develops criteria, and keeps uncertainty visible. When the user asks for a concrete result, Noesis creates or revises the artifact using those criteria.

The question and decision stay linked to the reasons, alternatives, artifact, and remaining uncertainty. On return, Noesis can reopen the reasoning instead of showing only the last output.

### A build exposes a learning need

During execution, the user encounters a concept they cannot yet explain or apply with confidence. They say that they want to understand it instead of only unblocking the task.

Noesis shifts from doing to working together. It uses the real artifact as study material. It helps the user form and test an explanation, then apply that understanding to the current artifact and task. The difficulty and explanation stay linked to the change and any remaining uncertainty.

A later problem can recall the principle and its concrete example. Contrary evidence can revise it. What remains is something the user can apply again, not an isolated answer.

### Repeated friction becomes a Capability

Across related sessions, the user corrects Noesis about the same behavior more than once. The next reflection reads those sessions together, connects the correction to the exact turns, and creates or revises a Capability with a clear future use.

The ordinary revision becomes active immediately, and a notice leads to the report of the pass. Later turns use the exact recorded revision when it is relevant. The user can also make it always active.

The user can ask why the Capability changed, inspect the evidence and reasoning, change its scope or selection mode, pause it, give feedback, or restore a prior revision. That feedback can produce another revision immediately.

### The user deliberately teaches Noesis

The user asks Noesis to preserve a method they just developed, or uses `/refine` with a concrete request. Noesis loads its built-in self-knowledge, inspects overlapping Capabilities and exact predecessor material, and gathers relevant evidence during the same foreground execution.

If a lasting ability is justified, the foreground agent authors the complete Capability and exact effects itself. The runtime validates and publishes that decision without a separate reflector pass. If a reusable Program is part of the ability, Noesis first saves and verifies the ordinary Program in the appropriate mode, then attaches its immutable revision. The final response reports the authoritative publication result. A later reflection sees that recorded action and should normally avoid duplicating it.

### Clear execution remains simple

The user asks for a clear task. Noesis does it and reports important limits. Reflection finds no useful lesson and records no lasting change.

The learning system works best when `no_change` stays out of the way. Not every session needs to create a memory, rule, or Capability.

### Useful execution becomes an inspectable program

The user asks Noesis to investigate a repository, change files, run commands, search the web, or create an artifact. One simple file or shell operation can use a direct tool. Work that requires multiple tool calls or transforms intermediate results normally runs as one coherent JavaScript program through `execute`, rather than one wrapper for each known call. The program plans collection and synthesis together. It checks explicit completeness fields before synthesis: `shell.run` saves oversized output to an ordinary artifact file and returns its path without terminating the command at the artifact storage boundary. A non-truncated in-memory `output` is complete. For a truncated preview, the program inspects a complete artifact with bounded reads or ordinary Unix tools, and narrows or recollects evidence when that artifact is incomplete. Other required evidence marked `truncated: true` is handled the same way, and omitted output is never treated as proof of absence. Session search already combines lexical and semantic retrieval with reranking, so one precise query normally suffices. It opens its strongest evidence before returning and reports an empty or irrelevant result only as a bounded search that found no relevant evidence instead of searching through paraphrases. The progressively loaded `execute` skill carries the turn-frozen Code Mode and SDK guidance; exact tools remain discoverable through the frozen catalog.

Foreground `execute` behaves like a small JavaScript REPL: a final top-level expression is returned automatically, while explicit `return` remains supported. Reusable Program bodies keep explicit function semantics so their typed output stays deliberate.

The conversation gets the final result. The user can still inspect each tool call and revision.

For analysis that benefits from more history than the foreground prompt should carry, `execute` can inspect the complete pre-turn session as a lazy immutable document and pass one selected slice to `agents.spawn`. Spawning returns immediately, so the foreground can continue working, send later corrections, start another session, or end its turn. When the task settles, its result returns to the requester as a system reminder. A running turn sees it at its next step, and an idle session wakes to act on it. The transcript shows the reminder under `AGENTS`, separate from user messages. Code joins a task with `agents.wait` only to use the result in later logic. Work in which one agent's output feeds another runs as a workflow Program. Retained agents may also message one another through the same durable mailbox. This keeps the ordinary prompt bounded without making a synchronous model query the unit of delegation.

A one-line agent strip sits above the composer while any agent is running, in any session of the process. It names each running agent with its elapsed time. When none are running it is hidden unless it was pinned open or navigation has focused it. In the transcript, an `agents.spawn` call renders as a card for the agent it started, showing whether that agent is running, done, failed, or stopped. Other `agents.*` calls name the agent they address. Cards change only when an agent's outcome changes; live activity and ticking time stay in the strip, so scrolled-back transcript rows never repaint.

`Ctrl+O` enters navigation. It starts on the strip while agents run and otherwise on the newest transcript action. Navigation is spatial: Up from the top strip row continues into transcript actions, and Down from the newest action returns to the strip. While focused, the strip lists running agents and this session's finished agents, including agents they started, one row each with elapsed time, current activity, and route when that differs from the session's. Retained agents from other sessions and earlier processes are history: `a` widens the strip to every session and marks those rows. A new session's `Ctrl+O` is never captured by that history. Space pins the expanded strip open, which keeps this session's finished agents visible. Enter on a strip row, card, or `agents.*` row opens that agent. Esc leaves navigation.

An opened agent fills the screen with its own transcript, rendered exactly like the session's: its task, reasoning, assistant text, tool calls, and collaboration messages, followed live as they stream. A read-only agent line replaces the composer, and the user cannot message the agent from its view. The status line shows the agent's route, context use, tokens, and calls. Arrows select actions, Space expands one, and Enter opens the run inspector or a nested agent. Left and Right switch between agents started by the same requester. `s` shows the system prompt. Esc returns to the session, or to the agent a nested agent was opened from, with the composer draft and navigation position intact. Model rounds stay out of the view; their usage is totalled instead. Child internals never enter the foreground transcript.

UI-only notes, such as a route change or command output, record something that happened and stay where they were shown when the transcript reloads. Feedback about the user's last attempt, such as a blocked command, an idle queue, or a draft attachment problem, is not transcript content: it appears in the notification line above the composer and clears on the next key press other than Escape, which keeps the double-Escape interrupt notice, and one-line notifications also clear after a few seconds. An unconfirmed steer is the exception: it stays a transcript note because it records held work.

Session search covers only the current Noesis installation. A development installation with a project-local `.noesis` directory therefore searches its own sessions, not another installation's global history. Trusted local code may still inspect files elsewhere when the task requires it, but that is ordinary filesystem access rather than cross-installation session search.

When a program has a clear use in the project, the user or the agent may save it directly. One reusable computation becomes a typed script. A multi-phase program with durable progress becomes a workflow. A workflow can pause for corrections and resume later.

Skills provide portable instructions. Their compact metadata is visible at turn start; the model loads the selected frozen body through `execute` and `tools.skills.load({ name })`. A skill that is longer than one result shows, from whatever source, comes back as its start with the titles of its sections, and `{ name, section }` loads one of them. That needs headings to go by. Without them, a long skill comes back like any other long result: cut, with all of it in a file. Skills do not install executable access.

Reflection can tell which Capabilities a turn had in full and which it only saw by name, because Noesis records each time a Capability's guidance is loaded into a turn.

Scripts and workflows remain editable files. Once published, they are available through `execute` with the current catalog, Broker, and permissions. Each run records the exact immutable revision it used.

SQLite records the code, nested calls, workflow runs, and phases. After a correction, a workflow can resume from completed phases. Reflection observes the results and may consolidate useful behavior into a globally eligible Capability.
