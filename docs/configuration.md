# Configuration and everyday use

Install and launch Noesis with the [README quick start](../README.md#install-noesis). The first launch asks you to choose a model and authenticate.

## Choose a provider

Noesis supports OpenAI Codex, Anthropic, OpenRouter, OpenCode Zen, and OpenCode Go. Use `noesis auth login` to store credentials for your provider.

OpenCode Zen and OpenCode Go use separate provider IDs and keys:

| Provider     | Provider ID   | Environment variable  |
| ------------ | ------------- | --------------------- |
| OpenCode Zen | `opencode`    | `OPENCODE_API_KEY`    |
| OpenCode Go  | `opencode-go` | `OPENCODE_GO_API_KEY` |

Keys stored through `noesis auth login` are kept under those separate provider IDs.

## Configure models and context

Noesis stores local state under `~/.noesis/` by default. Set model options and the context budget in `~/.noesis/config.json`:

```json
{
  "schemaVersion": 1,
  "agent": {},
  "agents": {
    "provider": "openai-codex",
    "model": "gpt-5.6-sol",
    "thinkingLevel": "medium"
  },
  "context": {
    "tokenBudget": 160000,
    "autoCompact": true
  },
  "titles": {
    "enabled": true,
    "thinkingLevel": "off"
  },
  "reflection": {
    "mode": "scheduled",
    "thinkingLevel": "low",
    "idleMinutes": 10
  },
  "review": {
    "enabled": true,
    "thinkingLevel": "low"
  },
  "unattended": {
    "maxConcurrent": 10
  },
  "server": {},
  "webhooks": {},
  "surfaces": {}
}
```

`agent` configures the foreground model. `agents` configures subagents, with omitted fields inherited from `agent`. See [subagent routing](codemode.md#model-routing) for the runtime contract.

`titles` configures automatic session titles. When you send the first message in a new session, Noesis asks a model for a short title in the background, and `/resume` lists the session by that title. Set `provider` and `model` to use a smaller, faster model for titles. Without them, the title model is the session's own. Reasoning defaults to `off`, because a title needs none. Set `"enabled": false` to keep the default titles. A title you or Noesis set with `session.update` is never replaced.

`reflection.mode` selects how Noesis learns from past turns. `scheduled`, the default, reads all turns since the last time once a day. See [Reflection](#reflection). `per-turn` is the older way: one small model call for each turn, when you send your next message or after the session has been idle for `idleMinutes`. The two never run together. The other settings here count only for `per-turn`: `provider` and `model` select a smaller model, and reasoning defaults to `low`. A scheduled pass uses the model in `agent`. Changes apply when Noesis next starts. Reflections that still waited when it starts in `scheduled` mode do not run. The next pass reads their turns instead, and leaves out the ones that `per-turn` already learned from.

`review` configures the model that checks the agent's actions. See [Review the agent's actions](#review-the-agents-actions). `unattended.maxConcurrent` is how many [runs that nobody started by hand](#run-work-on-a-schedule) work at the same time. `server.listen` is the address on which the server answers [your other devices](#use-it-from-your-other-devices). `webhooks.listen` is the one on which it takes [webhooks](#run-work-when-a-webhook-arrives). `surfaces.notify` names the [surface](#surfaces) that is asked about actions of work that nobody started by hand.

Earlier versions also accepted `learning`, `autonomy`, and `experiments` sections. Noesis never applied them. Files that still contain them load normally, and the next configuration change removes them.

### Ask Noesis to change its configuration

You can ask Noesis what it can change about itself, or ask for a specific change, such as "use Claude for subagents" or "lower the context budget to 96k". The bundled `noesis` skill guides the agent. It uses these tools through codemode:

| Tool                     | What it does                                                                                                                                                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.inspect`         | Shows the home directory, the address where the running server takes webhooks, the stored settings, the effective values, where each foreground model value came from, and what each setting does.                         |
| `config.update`          | Validates and writes one change. `null` clears a field: foreground fields fall back to their defaults, subagent fields inherit the foreground route, and title, reflection, and review fields use the session's own model. |
| `providers.list`         | Lists providers and their sign-in status. With a provider, lists its models and reasoning levels.                                                                                                                          |
| `providers.authenticate` | Opens the same sign-in overlay as `/provider` and waits for you to finish.                                                                                                                                                 |
| `providers.logout`       | Removes stored credentials for a provider.                                                                                                                                                                                 |
| `session.inspect`        | Shows the current session's title, the model it runs, the reasoning level the next turn will use, how full its context is, its compaction history, and this turn's permissions.                                            |
| `session.update`         | Changes the current session's reasoning level, from the next turn, or its title. The model, provider, and compaction stay with you: use `/model`, `/provider`, and `/compact`.                                             |

Changes made this way apply without a restart where possible:

- Subagent routes and context settings apply from the next turn. Title settings apply to the next new session.
- Foreground model defaults apply the next time Noesis starts a session without a chosen route, normally the next launch. Use `/provider`, `/model`, or `/reasoning` to change the current session.
- Command-line flags and `NOESIS_*` environment variables still take precedence. Noesis tells you when one of them overrides a change.

A change to `review` applies from the next action and always asks you first.

When Noesis needs you to sign in, it opens the sign-in overlay in the terminal. OAuth providers open your browser. API keys go into a masked field. The key goes directly to protected storage; it never appears in the conversation, tool results, or logs. Subagents cannot change configuration or credentials.

The default context budget is 160,000 tokens. Set `context.tokenBudget` to another positive value to change it. The budget covers the whole model request, not only the transcript. Noesis keeps it below the selected model's context window and reserves room for the model's maximum output.

### Review the agent's actions

Before the agent changes something, runs a command, or reaches the network, a second model reads that action. It lets ordinary work run and flags what looks dangerous. A flagged action waits until you approve or deny it. Every open `noesis` shows a line above the composer that says how many actions wait, and the first answer counts.

Press Ctrl+R to open the oldest one. Nothing you type in the composer can approve it. On its screen, Space reads on, Ctrl+Y approves, Ctrl+N denies and asks for an optional reason that the agent gets, and Escape closes the screen and leaves the action waiting. Approving works only after you have seen every line.

When the action comes from a trigger, the line and the screen name that trigger, and the screen has one more choice. Ctrl+T approves the action and stops the questions about this kind of action from this trigger. The reviewer writes one sentence for it, such as "The trigger `deploys` may restart the staging service without asking." You see the whole sentence first and confirm it with Ctrl+Y. Noesis then adds it to your own rules in `review-rules.md`, where you can change or delete it. Escape goes back without a change. If the reviewer cannot write the sentence, Noesis says so and you can still approve the action once.

You decide what gets flagged. The rules are in `~/.noesis/review-rules.md`, which Noesis creates with its default text before the first review. Edit it in plain language, up to 16,000 characters. Changes apply from the next action. The default rules ask about destruction that is hard to undo, secrets leaving the machine, spending money, messages and posts to other people, changes to the review itself or the server's token, and actions that do not follow from what you asked for.

| Setting                            | What it does                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `review.enabled`                   | `false` turns the review off. Nothing is checked or recorded then. The default is `true`.                                      |
| `review.provider` / `review.model` | The model that reviews. Choose a small, fast one, because the agent waits for it. Without them, it is the session's own model. |
| `review.thinkingLevel`             | The reviewer's reasoning. The default is `low`.                                                                                |

These actions always wait for you, whatever the reviewer thinks, because code checks for them:

- writing `review-rules.md`, `config.json`, or `server-token.json` in the Noesis home with the file tool
- a change to the `review` settings with `config.update`
- an action that is longer than 160,000 characters, or whose review fails, gives no valid answer, or takes longer than 30 seconds

Everything else rests on the reviewer. It is told to flag every other way to change Noesis's own controls, such as editing those files from the shell, `noesis server stop` or `restart`, or a program that connects to the server's socket. It is a model and can miss one. The agent runs as your user, so nothing on this computer keeps it from your files by force.

The reviewer sees your rules, what you asked for, your last 20 messages in a session that a trigger woke, the name of that trigger, your recent denials in the session with their reasons, the last 10 actions, and the whole action. It never sees what tools returned, files you attached, or input you piped into `noesis run`.

A program that the agent runs through `execute` is reviewed as a whole before it starts, and so is each tool call it makes. For a saved Program, the reviewer and you see the exact code of the revision that will run.

`review.provider` and `review.model` belong together. If you set only one, the other comes from `agent`. `config.update` refuses a pair that does not exist.

Every verdict is kept in the `action_reviews` table of `~/.noesis/database/noesis.sqlite` for 30 days, with the tool, shortened arguments, reason, the reviewer's model and delay, and your decision:

```sh
sqlite3 ~/.noesis/database/noesis.sqlite \
  "SELECT verdict, count(*), round(avg(latency_ms)) FROM action_reviews GROUP BY verdict, user_decision"
```

### Compaction controls

Noesis makes room in long sessions by extracting continuity notes from older settled turns and keeping recent messages in full. Each compaction reads only conversation that has not already been compacted. Earlier notes stay unchanged, and future turns receive a bounded notebook assembled from the newest note windows that fit. The original messages and tool traces remain available for resume and search.

| Action                                  | How to use it                                                                      |
| --------------------------------------- | ---------------------------------------------------------------------------------- |
| Inspect context usage and the notebook. | Open `/context` and select a section to preview its contents.                      |
| Compact older work now.                 | Run `/compact` after the active turn settles.                                      |
| Guide what the new notes preserve.      | Run `/compact Preserve the migration constraints and remaining verification work.` |
| Recover an omitted detail.              | Ask Noesis to search this session for the original exchange or tool result.        |

See [long sessions and compaction](session-compaction.md) for the design and its cost tradeoffs.

Automatic compaction is enabled by default. Before a new turn, Noesis uses the same notebook compactor if history exceeds its allocation. To disable automatic compaction, ask Noesis to turn it off, or set `context.autoCompact` to `false` and restart Noesis. Manual `/compact` remains available. With automation disabled, an over-budget turn stops with guidance instead of silently dropping history.

Earlier tool calls keep their results until the results no longer fit the history allocation or the session is compacted. After that only the calls and one line about how each ended remain in context.

The notebook uses at most one quarter of the history allocation, capped at 8,000 estimated tokens. If an existing note exceeds a reduced allocation, increase `context.tokenBudget` or shorten the new request. `/compact` cannot shrink an immutable note, and the selected model still limits the available budget.

## Run work on a schedule

Ask Noesis for it: "every weekday at 9, check my open pull requests". Noesis writes a trigger, which is one Markdown file in `~/.noesis/triggers/`. You can write or change these files yourself in any editor. `morning.md`:

```markdown
---
source: cron
schedule: "0 9 * * 1-5"
timezone: Europe/Berlin
description: Pull requests with failing checks
notify: always
session: fresh
project: /Users/me/work/app
enabled: true
---

Check my open pull requests with `gh`. Start with the ones whose checks fail, and say why.
If no check fails, answer exactly [silent].
```

| Setting       | What it does                                                                                                                                                                                                                                                                                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description` | Optional. One line about what the trigger is for, up to 200 characters. `/triggers` shows it.                                                                                                                                                                                                                                                                        |
| `notify`      | When a run gives you a notice. `always`, the default, is after every run that has something to say. `failures` is only when a run failed, could not start, or waits for your approval. `never` is no notice about results. An action that waits for your approval is always shown, because the run cannot go on without you. The history keeps every run either way. |
| `source`      | `cron`, `once` for [work for one time](#run-work-once), or `webhook` for [work that starts on an event](#run-work-when-a-webhook-arrives).                                                                                                                                                                                                                           |
| `schedule`    | Five cron fields: minute, hour, day of the month, month, day of the week.                                                                                                                                                                                                                                                                                            |
| `timezone`    | An IANA time zone. The default is the one of the computer that runs Noesis.                                                                                                                                                                                                                                                                                          |
| `session`     | `fresh`, the default, gives every run a new session. The ID of one of your sessions [wakes that session](#wait-and-go-on-in-the-same-conversation). Any other name is one session that the runs of this trigger share.                                                                                                                                               |
| `project`     | The absolute directory the run works in. The default is `<home>/workspace`.                                                                                                                                                                                                                                                                                          |
| `missed`      | What becomes of due times when the server was not running, triggers were paused, or the computer slept. `skip`, the default, drops them. `run-once` runs once for all of them as soon as it can. Only for `source: cron`.                                                                                                                                            |
| `flagged`     | What becomes of an action that needs your approval. `wait`, the default, holds the run until you decide. `refuse` turns it down at once, and the run goes on without it. You get a notice either way.                                                                                                                                                                |
| `program`     | A saved Program that runs in place of the model. See [Run a Program without a model](#run-a-program-without-a-model).                                                                                                                                                                                                                                                |
| `input`       | The input of that Program, as JSON on one line. Put a text into two kinds of quotes, as in `'"hello"'`.                                                                                                                                                                                                                                                              |
| `enabled`     | `false` turns the trigger off and takes back its runs that wait. The default is `true`.                                                                                                                                                                                                                                                                              |

The text below is the prompt. A change counts from the next second on. A file with a mistake, such as a setting that is there twice, does not run. You get a notice after a minute, and `/triggers` shows what is wrong. Noesis itself cannot write such a file. Files in a project folder are never triggers, so cloning a repository cannot schedule anything.

| Command                          | What it does                                                                                                                                                                     |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/triggers` or `noesis triggers` | Lists each trigger with its next run or its webhook, its last run and result, its `notify` setting, and its file. `reflect` is marked as built in.                               |
| `noesis triggers runs NAME`      | Prints the last 50 runs, newest first, with how each one started and ended, how long it took, and its result. `-n COUNT` prints more or fewer, and `--json` prints them as data. |
| `noesis triggers check NAME`     | Looks at everything the trigger needs and says how to fix what is missing. For a schedule, it prints the next due times.                                                         |
| `/back`                          | Returns to your own conversation from the session of a trigger.                                                                                                                  |
| `/pause` or `noesis pause`       | Stops everything triggers started, takes their waiting runs back, and starts nothing more.                                                                                       |
| `/unpause` or `noesis resume`    | Lets them run again.                                                                                                                                                             |

In `/triggers`, these keys work on the selected trigger:

| Key   | What it does                                                                                                                                  |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Enter | Shows its past runs with the whole result of the selected one. There, Space reads on, `o` opens the session of the run, and Escape goes back. |
| Space | Turns it on or off.                                                                                                                           |
| `r`   | Runs it now.                                                                                                                                  |
| `c`   | Checks it, as `noesis triggers check` does.                                                                                                   |
| `n`   | Renames it. Its past runs follow the new name. The address of a webhook has the name in it, so change it at the sender too.                   |
| `d`   | Changes its description.                                                                                                                      |
| `a`   | Changes `notify`.                                                                                                                             |
| `e`   | Opens the file in the editor of `$VISUAL` or `$EDITOR`. Not from another device.                                                              |
| `m`   | Marks the results of all triggers as read.                                                                                                    |
| `p`   | Pauses or resumes all triggers.                                                                                                               |

To make a trigger, change when it runs or what it does, or delete it, ask Noesis or edit the file. A trigger cannot be renamed while it runs, and `reflect` keeps its name.

Noesis keeps the history for 30 days, and the last run of each trigger for as long as its file exists. A trigger whose file you deleted stays in the list under "deleted triggers" until its history is gone. Its results no longer count as new.

When you open the session of a trigger, Noesis says so. You can write there. `/back` returns to the conversation you came from.

A run is an ordinary turn with the same permissions and the same [review of its actions](#review-the-agents-actions). Nobody has to be there. An action that needs your approval waits for you, unless the file says `flagged: refuse`, and you get a notice at once. When a run has something to say or fails, every open `noesis` shows it until you select the trigger in `/triggers` or open its session. Set `notify: failures` for a check that runs often, so that you hear from it only when something is wrong. `r` in `/triggers` also runs a trigger that is off. It starts nothing while triggers are paused or while the last run still goes, and a webhook trigger is told that no delivery came with the run. A run that answers `[silent]` gives no notice. A trigger that cannot start, for example because its project is gone, gives one notice and not one at every due time. A run that Noesis's own stop cut off is reported as failed.

`/resume` and `--continue` offer the sessions you started. Press Tab in the list to see those that triggers started, in every project, by the trigger's name and time. The session of a run that had nothing to say is removed 7 days after its last use, when you never wrote there, nothing was forked from it, and it left nothing unread. What learning or the history cites is kept.

A run may send a message to another of your sessions. It appears there at once and marks that session as unread. It starts no turn, and the next turn there reads it.

A due time of a schedule is skipped when the server was not running, the computer slept, triggers were paused, or the last run of the same trigger still goes. Skipped runs are not made up for, unless the file says `missed: run-once`. Then one run makes up for all the times that passed since the file was last changed. A time that comes while the last run still goes is always skipped. When the clocks go forward, the times they jump over come once, at the end of the jump: `30 2 * * *` and `15,45 2 * * *` both run once at 03:00. When they go back, a schedule with one time a day runs once, and one with several minutes or steps also runs in the repeated hour.

At most ten runs work at the same time, and they never hold up a turn you start. `unattended.maxConcurrent` in the configuration changes that number, from 1 to 100. When you ask Noesis to change it, the new number applies at once, without a restart. When you edit the file yourself, it applies when the server next starts. A lower number stops no run that already works: the next ones wait until there is a place. What you send to a session that runs of a trigger share goes ahead of the ones that wait there. Otherwise the run that waits longest is next. The same limits, and `/pause`, hold for every turn that no person started, such as one that a message from another session or from a subagent woke while its session was idle. After a restart of the computer, opening `noesis` starts the background server. `noesis server install` makes it [start at login](#the-background-server) instead.

Noesis does not limit what triggers and the work they cause spend. `noesis server status` shows what they spent in the last hour. Some models have no known price, such as those of a subscription, and the line shows their tokens instead. Calls of the action reviewer and of MCP servers that ask for a model count too, also when they fail.

### Run a Program without a model

A trigger may name a saved Program, with `program: check-queue` and `input: {"limit": 100}`. The Program runs first and without a model. When it has nothing to say, it gives `null`, and the run ends there. Any other output starts a turn with the prompt of the file and that output. Without a prompt, the output is the result you see. A webhook adds its event to the input as `event`, so that input must be an object.

A Program can also go on by itself for days, for example to watch a pull request: "watch this pull request and tell me when a check fails". It waits for a time or an event, goes on after a restart or an update, and starts a turn in your conversation when it has something to say. `noesis server status` lists these Programs, `/pause` holds them, and Noesis ends one when you ask. In a webhook file, `run: RUN_ID` gives each event to one such Program instead of starting a turn. [Codemode](codemode.md#programs-that-go-on-by-themselves) says how they work.

### Run work once

Ask Noesis to do something later: "remind me tomorrow at 9 to call the dentist". It writes a trigger with `source: once` and a time, `at`, in place of `schedule`:

```markdown
---
source: once
at: 2027-03-31 09:00
---

Remind me to call the dentist.
```

`at` is a day and a time to the minute, or with seconds. It counts in `timezone`, which is the time zone of the computer that runs Noesis when you leave it out. You can also write an offset, as in `2027-03-31T09:00+02:00`, or `Z` for UTC. The other settings are the same.

It runs once. When Noesis was not running at that time, the computer slept, or triggers were paused, it runs as soon as it can, and it waits for a run of the same trigger that still goes. So a time that has already passed runs at once. Afterwards the file stays, and `/triggers` shows it as done. Changing something else in the file, or its name, does not run it again. A new time does. A run that could not start, that failed, or that `/pause` stopped or took back also counts as done, and `/triggers` says what happened.

Noesis uses the same for its own waiting. When it has to look at something again later, it writes such a file and ends the turn.

### Wait and go on in the same conversation

A trigger can wake a conversation that already exists. Then Noesis goes on with a task where it stopped, with everything that was said before. Ask for it: "push this, and when CI is done, tag the release". Noesis writes a trigger with the ID of the session it is in, ends the turn, and the trigger starts the next one there:

```markdown
---
source: webhook
scheme: github
secret: github
once: true
at: 2027-03-31 18:00
session: trail_3f0c9a52-6d1e-4b7a-9c35-1e2f4a5b6c7d
filter:
  header.x-github-event: workflow_run
  action: completed
---

You pushed commit 3f2a9c1 of me/app and waited for its CI run. If it passed, tag v2.4.0.
If it failed, or if no event came, tell me what is wrong.
```

| Setting   | What it does                                                                                                                                                                                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session` | A session's ID, which starts with `trail_`. The prompt arrives in that session as a message from the trigger. It works with every `source`. With `source: once` it goes on after a time.                                                                                |
| `once`    | For a webhook only. `true` runs the trigger for the first event that passes `filter` and `ignore`. Then it is done, and later events get the answer `404`, like those for a trigger that is off. It is not the same as `source: once`, which is a trigger for one time. |
| `at`      | Optional, with `once: true`. Until when it waits, written like the `at` of `source: once`, with `timezone` if you like. When no event came by then, it runs once without one, the prompt is followed by a line that says so, and it is done.                            |

The turn that the trigger starts is not yours. It runs like every run of a trigger, with the same [review of its actions](#review-the-agents-actions), and it waits behind a turn that still runs in that session. What you write there goes first. So Noesis writes the trigger before it starts what it waits for, and an event that comes early is not lost.

`/triggers` and `noesis triggers` show which session a trigger wakes, by its title. When that session was deleted, the run happens in a new session, and its first line says that the old one is gone.

A trigger that had its event or its time is done, and `/triggers` shows that. A new `at` starts it again, as for `source: once`. Without `at` it stays done under its name. An event that a `/pause` dropped, or whose run could not start, does not count, so the trigger keeps waiting.

## Run work when a webhook arrives

A trigger can also start when GitHub, Slack, or another service sends an event. Ask Noesis for it: "when a pull request is opened in my app repository, review it". Noesis writes the file. `~/.noesis/triggers/review-pr.md`:

```markdown
---
source: webhook
scheme: github
secret: github
filter:
  header.x-github-event: pull_request
  action: [opened, reopened]
ignore:
  sender.login: my-bot
project: /Users/me/work/app
---

A pull request was opened. Read its diff with `gh` and look for bugs. Post nothing.
If you find none, answer exactly [silent].
```

| Setting  | What it does                                                                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scheme` | How the sender signs: `github`, `slack` (the Events API), or `standard` ([Standard Webhooks](https://www.standardwebhooks.com)).                                                       |
| `secret` | The name under which Noesis keeps the signing secret. Never the secret itself.                                                                                                         |
| `filter` | Optional. Every line must match. The left side is a place in the JSON body, or `header.` and a header's name. The right side is one value or a list of allowed ones, compared exactly. |
| `ignore` | Optional. The same, and any line that matches drops the event.                                                                                                                         |

A line compares one text, number, or true and false. It never matches a list or an object in the event: `labels: skip` does not match `"labels": ["skip"]`. Name a place in the list instead, such as `labels.0`.

`description`, `notify`, `session`, `project`, and `enabled` work as above.

Three steps are left to you:

1. Run `noesis secrets set github` on the computer that runs Noesis, or let Noesis ask you for it in a masked input. It asks for the secret without showing it, or reads it from standard input. Enter the same secret at the sender. Noesis keeps it encrypted in `~/.noesis/secrets.json` (see [Where credentials are kept](#where-credentials-are-kept)). `noesis secrets` lists the names, and `noesis secrets remove github` deletes it. The environment variable `NOESIS_SECRET_GITHUB` of the server counts first, with the name in capitals and `_` for every other character.
2. Run `noesis config set --webhooks 127.0.0.1:7790`, then `noesis server restart`. From then on, the server takes webhooks at that address. `noesis serve --webhooks 127.0.0.1:7790` does it for one server, and `off` turns it off. `noesis server status` shows the address.
3. Make the port reachable with [Tailscale Funnel](https://tailscale.com/kb/1223/funnel): `tailscale funnel 7790`. At the sender, enter `https://YOUR-MACHINE.YOUR-TAILNET.ts.net/hooks/review-pr`. The last part is the name of the file. On GitHub, choose the content type `application/json`.

Then run `noesis triggers check review-pr`. It looks at the file, the secret, and the listener, and sends one signed test event through the listener. The test shows that the signature is accepted. It starts no run and leaves no entry in the history. It does not go through the internet, so it cannot tell whether Funnel and the sender are set up.

When the sender's events do not arrive, look at the trigger in `/triggers` or `noesis triggers`. The line `refused`, such as "last 2m ago, wrong signature", means that they reach Noesis and that it refuses them. Noesis keeps the time, the reason, and the number of refused events for 30 days, and nothing of what was sent.

The listener takes `POST /hooks/NAME` and nothing else. It is not the address for your other devices, and nothing of Noesis can be read or controlled through it. Every request needs a valid signature, so it may listen on any address. Use `127.0.0.1` all the same: Funnel reaches it there and nothing else has to.

| Answer | When                                                                                                                                    |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `202`  | The event is stored and gets a run.                                                                                                     |
| `200`  | Nothing to do: a ping or test of the address, an event that `filter` or `ignore` dropped, one that came before, or triggers are paused. |
| `400`  | The signature is right and the body is not JSON, or has no id.                                                                          |
| `401`  | The signature is wrong. For `slack` and `standard`, also when it is more than 5 minutes old. Nothing of it is stored.                   |
| `404`  | No such trigger, it is turned off, it is done, its file has a mistake, or its secret is not set. `noesis triggers check` says which.    |
| `413`  | The body is larger than 5 MiB.                                                                                                          |
| `503`  | 100 events of this trigger already wait, or the server cannot read its secrets now.                                                     |

The different answers for a wrong signature and a wrong name help you find a mistake at the sender. They also tell anyone who can reach the address whether a name they guess is a webhook that is turned on. They learn nothing else and can start nothing.

Noesis stores an event before it answers, and the run starts after that. An event with an id that came before is dropped, also when you press "Redeliver" on GitHub, because that sends the same id. An event that never ran is the exception: when it came during a pause, when its trigger was turned off before its turn, or when its run could not start, for example because the project was gone, "Redeliver" runs it. A run that started and failed does not count as that. Ids are kept for 30 days. Events wait for their turn under the limit of `unattended.maxConcurrent` runs, and none is skipped because the last run still goes. While triggers are paused, events are dropped and not made up for, and so are those that wait when you turn their trigger off or delete its file.

The agent sees your prompt and, in a block of its own that is marked as data from outside, the first 32,000 characters of the event. The whole event is a file it can read, under `~/.noesis/artifacts/webhooks/`. Others can write what is in an event, such as the title of a pull request. The second model that [reviews the agent's actions](#review-the-agents-actions) sees your prompt and never the event.

**A trigger can start itself.** When a run comments on a pull request, GitHub sends an event for that comment too. Noesis cannot tell that the event came from its own action. Use `ignore` with the account it acts as, such as `sender.login: my-bot`, or a `filter` for events that the run does not cause. Nothing else stops such a loop by itself. `noesis server status` shows what triggers spent in the last hour, and `/pause` stops a loop that runs.

## Let a trigger look back

A run can read what happened in Noesis since the last run of the same trigger, in all projects or in one. So a journal, a weekly review, or your own way of learning from past work is one trigger file. Ask for it: "every Friday at 5, write the weekly review of this project from what we did". Noesis knows how to write the prompt.

Each trigger remembers how far its runs read, so two of them never take turns away from each other. A run that fails or is stopped moves nothing, and the next one reads the same turns again. A run never reads turns that its own trigger started. The first run reads the last 7 days.

Such a run may also create and change Capabilities, when its prompt says so. It must name the turns each change rests on, and those must be turns it read. You see and undo these changes in `/learning` like any others.

You can also ask in a conversation: "what did I work on this week?"

## Reflection

Once a day Noesis looks back over every turn since the last time, in all your projects, and improves what it does next. It looks for corrections you had to give more than once, judges whether each Capability helped, merges those that overlap, and notices what keeps failing. Most passes change nothing and say nothing. A pass that changed something leaves a notice and a report in its own session. Answer there when you disagree: the next pass reads what you wrote.

With `flagged: refuse` a pass does not wait for you. An action that needs your approval is refused at once, you get a notice, and the report says what the pass wanted to do.

It is a trigger that [looks back](#let-a-trigger-look-back), in `~/.noesis/triggers/reflect.md`. What only this one has is a dry run, and that it does not run when nothing is new. Noesis writes this file once:

```markdown
---
source: cron
schedule: "0 4 * * *"
session: fresh
missed: run-once
flagged: refuse
---

Run a reflection pass. Load the `noesis` skill and follow its Reflection section.
```

Change the schedule to have it more or less often, set `enabled: false` to turn it off, or delete the file. Noesis does not write it again. A new schedule counts from its next time on, so changing the file never starts a pass by itself. A pass that is due while Noesis does not run happens once Noesis is back, unless you set `missed: skip`. A file from an older Noesis has neither `missed` nor `flagged`, and means the same as this one. When nothing is new, it makes no model call. A pass that fails or is stopped covers nothing, so the next one reads the same turns, and is told what the stopped one had already changed. One that ends before it read everything covers only what it read.

| Command                                       | What it does                                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/reflect` or `noesis reflect`                | Runs a pass now, also when the file is off or gone, and says where to watch it.                                                                  |
| `noesis reflect --last`                       | Prints the whole report of the last pass: what it changed, and what it decided not to change.                                                    |
| `noesis reflect --dry-run`                    | Runs the same pass without carrying out its decisions. Prints what they were.                                                                    |
| `noesis reflect --dry-run --since 2026-01-31` | The same over all turns since that day.                                                                                                          |
| `/learning` or `noesis learning report`       | Show when the last pass ran, how many turns it read, what it reported, and when the next one is due. In `/learning`, `l` opens the whole report. |

A dry run also prints what reflection after each turn recorded for the same turns, so that you can compare the two. The first part says how many of the turns the pass read. Then it lists its Capability decisions, each with the number of turns it cites, the ones a real pass would have been refused, the trigger files it would have written, and what else it would have done. The second part lists what was recorded at the time. The third compares the judgments of Capabilities: where both judged and differ, and what only one of them judged. Capabilities made since the window began are hidden from the pass, so it decides as if they did not exist. One that was changed since then is shown as it is today. A dry run spends money like a real pass.

None of the decisions of a dry run is carried out, and every other tool that changes something is refused. The pass also runs code of its own. In a dry run that code can write no files and start no programs, because Node.js blocks both. Node.js does not keep it from changing the times and permissions of files, from using the network, or from stopping a process that runs already. There only the [action review](#review-the-agents-actions) judges the code, when that is on. The comparison must be printed before the server restarts.

## Reopen a session

Continue the most recently active session of the directory you are in:

```sh
noesis --continue
```

Choose an older session of that directory from the picker:

```sh
noesis --resume
```

Open a specific session, from any directory:

```sh
noesis --resume SESSION_ID
```

Use `/fork` within a session to create a new session from it. Messages submitted while a turn is running wait in order.

If you renamed or moved a project, go to its new directory and run `noesis --resume SESSION_ID`. Noesis offers to continue the session there. Its past turns keep the directory they ran in.

## Run one prompt

`noesis run` answers one prompt in the current directory and exits, without the terminal interface:

```sh
noesis run "Summarize the open TODOs"
git diff | noesis run
noesis run --continue "Now fix the first one"
noesis run --session SESSION_ID "And the second"
```

The answer goes to standard output and everything else to standard error. With both an argument and piped input, as in `git diff | noesis run "Review this"`, the argument is the prompt and the input goes along as an attached file. The reviewer of the agent's actions takes only the argument as your words.

The exit code is 0 when the turn completed and 1 when it failed, when the server went away, or when your prompt can no longer run because another client took it out of the queue or the queue was paused. It is 130 when you pressed Ctrl+C or the command was told to stop, which also stops the turn.

If the turn needs an answer from a person, an open `noesis` of the same home shows the question. With none open, the turn is told that nobody can answer. An [action that needs your approval](#review-the-agents-actions) waits instead. The command prints how to open the session in another terminal and approve it there. With `--standalone`, and on Windows, no other terminal can join, so the action is denied, the command says so, and the turn goes on.

## The background server

`noesis` and `noesis run` start a server in the background when none is running for their home, and attach to it. A home has one server, which holds all its projects and sessions, so a session goes on when you close its terminal. When the server crashes, an open terminal starts it again. A question from Noesis appears in every attached terminal, and the first answer counts.

| Command                 | What it does                                                                                                                                                                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noesis server start`   | Starts it when none runs, and waits until it answers. Takes `--listen`, `--webhooks`, and `--allow-any-address`, as `serve` does.                                                                                                                                                        |
| `noesis server stop`    | Lets each running turn finish its step, for at most 30 seconds, and stops. `--now` does not wait. The next `noesis`, or the next message in an open one, starts a new one.                                                                                                               |
| `noesis server restart` | Stops it in the same way and starts it again, with the listeners it was started with.                                                                                                                                                                                                    |
| `noesis server status`  | Shows what it does now: its addresses, who is attached, the turns that run, the triggers and how many of their runs may work at the same time, what they spent this hour, and the actions that wait for approval. `--json` prints the same as data. It exits with 1 when no server runs. |
| `noesis server logs`    | Prints the last 50 lines of its log. `-n LINES` prints more or fewer, and `-f` goes on with new lines.                                                                                                                                                                                   |
| `noesis server install` | Starts it at login, and again when it dies. `noesis server uninstall` takes that back.                                                                                                                                                                                                   |
| `noesis serve`          | Runs the server in this terminal instead, until Ctrl+C or SIGTERM. A second Ctrl+C skips the wait for running turns.                                                                                                                                                                     |
| `noesis --standalone`   | Runs everything in this process, without a server. A turn that runs when you quit goes on the next time you open this home.                                                                                                                                                              |

A turn that runs when the server stops or crashes goes on when a server starts again. The session shows "Continued after a restart" at that place. A model request that was cut is sent again. A command that was cut in the middle is not run again, and Noesis is told that it was cut. An action that waited for your approval asks again. When the question came from code that already runs, as every request for a secret does, the server waits up to 30 seconds for your answer before it stops, and afterwards the question is gone and Noesis is told that its code was cut. While the server stops it takes no webhooks, so their senders can try again. Press Esc to end a turn for good. A turn that Noesis stopped during four times ends as failed, and one that can't go on exactly, for example because an update changed a tool, ends with the reason in its session. Subagents go on in the same way and by the same rules, and a turn that waited for one gets its result as a message.

`noesis server install` uses launchd on macOS and a user service of systemd on Linux. Triggers then run after a reboot without anybody opening `noesis`. `noesis server stop` still stops the server, and it stays stopped until you start it or log in again. The service does not see the environment variables of your terminal, and its file holds no secrets, so keep your provider keys with `noesis auth login`. It takes its addresses from `config.json`. A server that an earlier version installed gets less time to stop, which `noesis server install` corrects. On Linux, such services start when you log in. `loginctl enable-linger` makes them start with the computer.

These commands are for the server on this computer. With `--server URL`, only `noesis server status` works.

A session belongs to the directory it was started from. Its files, shell, project Programs, project Capabilities, project skills, and project MCP servers come from there, whichever terminal opens it. Sessions created before Noesis recorded this belong to the directory of their last turn. A session without a directory works in `<home>/workspace`. Older sessions whose directory Noesis can't tell also run there. Open them with `noesis --resume SESSION_ID`.

Global MCP servers are started once and shared by every project. A global server that runs a command starts in `<home>/workspace` unless its entry sets `cwd`.

The server outlives the terminal that started it, so some things come from the server and some from your terminal:

- **Environment variables** come from the terminal that started the server. This includes provider keys and the `PATH` of shell commands. If you export a key later, `noesis` tells you that the server doesn't have it. Run `noesis server restart` in a terminal that has it, or store the key with `noesis auth login`, which a running server picks up.
- **`--provider`, `--model`, `--thinking-level`** and their `NOESIS_*` variables apply to the new sessions of the terminal you set them in.
- **`config.json`** is read by the server once, when it starts. New sessions still follow the `agent` settings in the file as it is when you open `noesis`. Changes you ask Noesis to make apply without a restart, as described above. `skills` and `integrations` are read before each turn. For anything else you edit by hand, run `noesis server restart`.
- **`--trust-workspace`** trusts the directory you start `noesis` in until the server stops. Other directories are not affected.
- **Updates** reach the server when it starts again. `noesis update` does that itself. If you update another way, run `noesis server restart` afterwards. `noesis` and `noesis server status` tell you when the server runs another version than the program you started, also for a server on another device.

The server listens on `<home>/run/noesis.sock`, which only your user can open. It writes starts, stops, and the names of failed calls to `<home>/logs/server.log`, and never what was sent. Servers are not supported on Windows, where `noesis` always runs everything in its own process.

### Use it from your other devices

Your other devices can use the same server over [Tailscale](https://tailscale.com). On the computer that runs Noesis, set the address to listen on and start the server again:

```sh
tailscale ip -4                                    # prints an address such as 100.101.102.103
noesis config set --listen 100.101.102.103:4710
noesis server restart
noesis server invite                               # prints what to run on the other device, and the token
```

Every server start reads this setting, also one in the background. `noesis config set --listen off` removes it. `noesis serve --listen` listens on an address once, without changing the setting.

On the other device, sign in once with the command that `invite` printed, and then use the server:

```sh
noesis server login http://100.101.102.103:4710   # asks for the token, so it is not in the shell's history
noesis --server http://100.101.102.103:4710
```

The token is all it takes to run commands as your user on that computer, so treat it like a password. The server's own token is in `<home>/server-token.json`, and the tokens you entered for other servers are in `<home>/server-tokens.json` on the device you use. Both are encrypted like every credential of the home. Set `NOESIS_SERVER_TOKEN` to use a token without keeping it. To replace the server's token, run `noesis server token --new` on the computer that runs Noesis and start the server again.

The server speaks plain HTTP, and Tailscale encrypts it on the way. Noesis therefore listens only on Tailscale addresses and on the computer itself. `--allow-any-address` lifts this, also for `0.0.0.0` and addresses of your local network. Use it only if you protect the connection yourself. The server refuses every request that a web page sends.

From another device:

- The directory you are in means nothing to the server. `noesis --server` asks which of the server's projects a new session works in, or offers `<home>/workspace`. `noesis --server URL --continue` opens the latest session of any project. `noesis run --server URL` works in `<home>/workspace`, or in an existing session with `--session` or `--continue`. A session can start only in a directory that already has one on the server.
- Files you attach are sent to the server, up to 32 MB per message.
- You can't trust a directory, add or edit an MCP server that runs a command, or sign in to an MCP server. Do this on the computer that runs Noesis. A page that such a sign-in opens is left to a terminal there.

## Where credentials are kept

Noesis keeps every credential in six files of the home: `auth.json` for model providers, `mcp-auth.json` and `mcp-secrets.json` for MCP servers, `secrets.json` for named secrets, and `server-token.json` and `server-tokens.json` for servers. Only your user can read them, and their content is encrypted with one key for the home. The operating system keeps that key:

| Computer                        | Where the key is                                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS                           | The login keychain, as the item `ai.noesis.secrets`.                                                                                         |
| Linux with systemd 256 or later | A systemd user credential in `~/.config/credstore.encrypted/`. Only your user on this computer can decrypt it, also without a login session. |
| Anywhere else                   | The file `<home>/secrets.key`, next to the credentials.                                                                                      |

The first credential that is saved makes the key, and Noesis then keeps using the place it chose. When the keychain or systemd cannot keep it, Noesis uses the key file and says why. A key file protects nothing against someone who can read your files, and a copy of the home can open the credentials. `NOESIS_SECRETS_KEY` gives the key in the environment instead, as 32 bytes in base64, and `NOESIS_SECRETS_PROVIDER=file` chooses the key file on purpose.

`noesis secrets status` says in one sentence how the home's credentials are protected, and `noesis server status` and the top of the server log say the same. The agent's file tools refuse to read the credential files and the key, also through a link. The reviewer is told to flag commands that read them or ask the system for the key. This keeps them out of a conversation by mistake. It does not keep them from an agent that sets out to read them with your user's rights.

Keep the key when you move or back up the home:

- `noesis secrets key export` prints the key. Keep it like a password.
- `noesis secrets key import` reads it from standard input on another computer, or after the keychain item was lost. It refuses a key that does not open the home's files.
- `noesis secrets unseal` writes the credentials back as plain JSON, for an older version of Noesis. This version seals them again at the next server start.

When the key cannot be read, the server still starts. Every model call that needs a credential fails with the reason and what to do, and a webhook gets `503` and counts as refused. Noesis asks for the key again at the next use. A file that was sealed with another key is reported as such and never overwritten. Credential files from an older version are sealed at the first server start. A file that is not what it should hold is left as it is, and the log says so.

When a server runs, `noesis secrets set`, `list`, `remove`, and `status` go through it, and it already holds the key. A command over SSH on a Mac then does not need the keychain, which may be locked there. Stop the server before `key import` or `unseal`.

## Connect MCP servers

Use `/mcp` to add, authenticate, inspect, enable, disable, or remove a local or remote server.

Global servers live in `~/.noesis/mcp.json`. Project servers live in `./.noesis/mcp.json`. A project entry replaces a global entry with the same name while that project is active.

This example configures a remote OAuth server:

```json
{
  "servers": {
    "docs": {
      "type": "remote",
      "url": "https://mcp.example.com",
      "oauth": true
    }
  }
}
```

Project skills and project MCP servers stay disabled unless you start with `--trust-workspace`. This flag does not restrict direct file and shell access. See [public beta and trust](../README.md#public-beta-and-trust).

The agent can also manage servers through codemode: `mcp.configure`, `mcp.status`, `mcp.authenticate`, `mcp.set_enabled`, `mcp.reconnect`, `mcp.logout`, `mcp.remove`, and `mcp.reload`. The bundled `noesis` skill explains scope, transport, and authentication settings. Configuration changes reconnect servers in the current session.

`mcp.authenticate` waits for the OAuth callback and reconnect, or collects header/stdio credentials in a masked form outside the conversation. OAuth and manually entered credentials persist in protected storage and restore automatically across sessions and restarts. Header/stdio credentials live in `~/.noesis/mcp-secrets.json`, encrypted like every credential of the home, and remain bound to the scoped server and its connection settings. They never enter `mcp.json` or the conversation. `mcp.logout` clears saved credentials and disconnects the server; removing a server also deletes its saved header/stdio credentials. Credentials supplied by the launch environment remain environment-owned. Cancellation and connection failure are returned to the agent as failures. If OAuth sign-in succeeds and the subsequent MCP connection fails, the browser confirms that sign-in completed and the tool error directs the agent to `mcp.reconnect`. Saved credentials remain available; a second sign-in is not required to retry the connection.

A newly connected server can be used in the same turn through `mcp.call_tool`, using the exact tool identity and native schema returned by management/status tools. The ordinary catalog remains frozen until the next turn. Server-requested MCP forms and URLs continue through the existing interaction UI.

Connected MCP tools join the same catalog as built-in tools. The model can call them through `execute` or use them from a saved Program.

## Integrations

An integration groups what Noesis needs to use a service: skills that say how, MCP servers that connect it, Programs for work without a model, and a [surface](#surfaces) that reaches you there. They are installed, turned off, and removed together. It adds nothing of its own. Each part works like any other skill, [MCP server](#connect-mcp-servers), or [Program](codemode.md), and you can have all of them without an integration.

Ask for one, as in "set up Notion", or install it yourself:

```sh
noesis integrations install notion
```

| Name       | What it brings                                                                  | How to sign in                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `github`   | GitHub's MCP server, and a Program that watches a pull request without a model. | A personal access token for the server, and the `gh` command, signed in, for the Program.                                          |
| `slack`    | Slack's MCP server, and the manifest of the app it needs.                       | In the browser, with an app that you create in your workspace once. Slack requires one. Noesis gives you the link that creates it. |
| `notion`   | Notion's MCP server.                                                            | In the browser.                                                                                                                    |
| `readwise` | Readwise's MCP server, for your highlights and Reader.                          | In the browser.                                                                                                                    |

These come with Noesis and do nothing until you install one. A source can also be a folder, a Git URL, or `npm:PACKAGE`. Installing copies the integration to `~/.noesis/integrations/` and connects its MCP servers, which runs the commands they name. The command prints what came along. Install only what you trust. A running Noesis takes it up at the next turn. An install starts no trigger; Noesis offers some and writes one when you say yes.

`/integrations` shows the global ones, those of the current project, and those that you can install. Space turns one on or off, `s` changes its settings, and `x` removes it. In your shell:

| Command                                           | Result                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------- |
| `noesis integrations`                             | Print what is installed, what each brings, its settings, and any problem.       |
| `noesis integrations install SOURCE`              | Install one for all projects.                                                   |
| `noesis integrations update SOURCE`               | Replace the installed one with a newer one. Your settings and sign-ins stay.    |
| `noesis integrations disable NAME`, `enable NAME` | Turn one off or on. One that is off stays installed and signed in.              |
| `noesis integrations set NAME KEY VALUE`          | Change a setting. Commas separate a list. Without a value, the default is back. |
| `noesis integrations remove NAME`                 | Delete its folder, its settings, and the sign-ins that no other server uses.    |

For one of the project, add `--workspace --trust-workspace` to `enable`, `disable`, and `set`. When one is turned off, triggers and Programs that already run on their own go on.

### Make one

```
integration.json             its name, what it is for, and its settings
skills/NAME/SKILL.md         its skills (optional)
mcp.json                     its MCP servers, in the format above (optional)
programs/NAME/program.json   its Programs (optional)
surface.json                 its surface, only in a global one (optional)
```

```json
{
  "name": "tickets",
  "description": "Work with our ticket system.",
  "settings": {
    "team": { "type": "string", "description": "The team to file tickets for." },
    "labels": { "type": "string[]", "description": "Labels for a new ticket.", "default": ["agent"] }
  }
}
```

The folder has the name that `integration.json` says. A folder you make in `~/.noesis/integrations/` works without an install. To share one, put these files at the top of a Git repository. One in `.noesis/integrations/` of a project belongs to that project, and nothing in it is used until you trust the project. When a project and your home have one of the same name, the one of the project is used while it is on. A server of the global one that has a name of its own stays connected, because global servers are the same in every project. A server without `cwd` runs in the folder. A server in your own `mcp.json` with the same name is used instead.

An installed one is yours to change. An update of Noesis leaves it alone, and `noesis integrations update` replaces it.

### Settings

`integration.json` says which settings there are, and `config.json` holds your values:

```json
{
  "integrations": {
    "slack": { "enabled": true, "settings": { "postChannels": ["#eng", "#standup"] } },
    "/Users/you/work/app/.noesis/integrations/tickets": { "enabled": false }
  }
}
```

A global integration goes by its name, and one of a project by the path of its folder. One that is not listed is on. A setting is a `string`, a `number`, a `boolean`, or a `string[]`. The model reads the values with each skill of the integration, and its Programs read them with `integrations.settings`. They guide the model and block nothing, so what must never happen belongs into the permissions you give at the service. Tokens belong into the [secrets](#where-credentials-are-kept) or the sign-in of a server, and never into a setting.

A text in the integration's `mcp.json` can take the value of a setting with `${settings.KEY}`, such as the address of your own server or the ID of an app. Until such a setting has a value, `/integrations` says which one is needed, and none of the integration's servers are connected.

### Turn off a single skill

`noesis skills disable NAME` turns off one skill, whether or not an integration brought it, and `noesis skills enable NAME` turns it on again. `skills` in `config.json` keeps this by the path of the skill's folder. A change you make to `skills` or `integrations` by hand counts from the next turn on, without a restart.

## Surfaces

A surface lets Noesis reach you outside the terminal, for example in a chat, and takes what you write there. It is a program that an integration brings. The server starts it when the integration is installed or turned on, starts it again when it ends, and stops it when the integration is turned off or removed. Installing the integration is your consent to run that program, so install only what you trust. A surface runs only while the server does, and only a global integration can bring one.

```sh
noesis surfaces
```

This lists each surface with whether its program runs, whether it is connected, who its owner is, and what is wrong if something is. A surface that needs a secret, such as the token of a bot, says which one is missing. Set it with `noesis secrets set NAME`, and the surface starts by itself. What its program prints is in `<home>/logs/surface-NAME.log`.

### Say which account is you

A surface takes messages from one account only, its owner, and sends only to that account. Nobody is the owner until you say so. Write to the surface first. It answers with your ID there. Then run this on the computer that runs Noesis:

```sh
noesis surfaces owner NAME ID
```

`noesis surfaces owner NAME --clear` takes it back. A message from any other account is refused and nothing of it is stored. You can also ask Noesis in the terminal to set a surface up. It then opens an input where you enter your ID yourself. Noesis cannot choose the owner itself: it names no value in that input, and asks you first before it runs the command for you. When you change the owner, messages that still waited for the old one are not sent. The answer to something the old owner asked is not sent either, and Noesis never writes again to a conversation that it only knows from the old owner.

### What happens to a message

What you write on a surface starts a turn, as if you had typed it in the terminal. The final answer of that turn is shown on the surface, and nothing in between. A message that Noesis took but had not started when it stopped starts by itself when Noesis runs again. Only when messages from a terminal wait in the same session does it wait with them, and the surface tells you so. A conversation there, such as a thread, belongs to one session. Where a surface has no threads, a reply to a certain message goes to the session that sent that message, and anything else goes to the session that spoke there last. You can open each of these sessions in the terminal with `noesis --resume`.

Noesis can also write to you first, for example when a [trigger](#run-work-on-a-schedule) found something that cannot wait. It chooses the surface from what you told it and from what each surface says it suits. Tell it in plain words what you want where, as in "only use the chat for things that cannot wait". A message that cannot go out because the surface is not connected waits and goes out when it is. A message may arrive twice after a failure. One that the platform refuses for good is not tried again.

### Approve actions from a surface

When a turn that you started on a surface wants to do something that [needs your approval](#review-the-agents-actions), the surface shows what will run, exactly and in full, with a choice to approve or deny it. An action that is too long to show in full has no choice there, and you decide it in the terminal.

For work that nobody started by hand, nothing is sent anywhere until you name a surface in `config.json`:

```json
{
  "surfaces": { "notify": "telegram" }
}
```

Only you set this: in the file, or by asking Noesis in the terminal, which then lets you pick the surface in an input. It counts from the next action on, without a restart. Without it the notice stays in the terminal, as before.

A surface never asks you for a secret, a sign-in, or a form. Those need a terminal.

### Make one

A surface is one more file at the top of an [integration](#make-one):

```json
{
  "description": "Direct messages with the user in our chat. Good for short notes and for approvals.",
  "command": "node",
  "args": ["surface.mjs"],
  "secrets": { "CHAT_BOT_TOKEN": "chat-bot-token" }
}
```

`description` tells the agent what this place suits. `command` and `args` start the program, in the folder of the integration. `secrets` gives the program [named secrets](#where-credentials-are-kept) as environment variables, and it does not start while one is missing. The program also gets `NOESIS_SOCKET` with the path of the server's socket, `NOESIS_SURFACE` with its name, and `NOESIS_SURFACE_SETTINGS` with the settings of its integration as JSON. It gets no other variable whose name starts with `NOESIS_`, so the other secrets of Noesis do not reach it. A `surface.json` with a mistake is not started. `noesis surfaces` shows it as stopped and says what the mistake is. It is started again when its files, its settings, its secrets, or its owner change.

The program is an ordinary client of the server. It hands in what its owner wrote, follows the queue of messages for it, and reports each one as shown or as refused. A program that cannot work as it is installed, for example because it was built for another version of Noesis, ends with the exit code 78. It is then left alone until something about it changes, and `noesis surfaces` says so.

## Built-in skills

Noesis installs its built-in skills into the configured home when starting a session or running a
`noesis skills` command:

- `~/.noesis/skills/builtin/noesis/SKILL.md` (also invoked through `/refine`)
- `~/.noesis/skills/builtin/execute/SKILL.md`

`--home` and `NOESIS_HOME` relocate these files along with the rest of the configuration. You can edit
the skill bodies directly; subsequent turn snapshots load the local files. Built-in command names,
aliases, and catalog descriptions remain application-defined.

Existing installations receive these local files automatically on their next session startup or
`noesis skills` command after upgrading. No manual migration is needed.

When a shipped skill's contents change, Noesis installs the new canonical body. If you edited the
previous body, Noesis first saves it in that skill's `backups/SKILL.<timestamp>.<unique-id>.md.bak` file.
You can compare that backup with `SKILL.md` and manually reapply the changes you want. Backups are
retained across later updates; a failed backup prevents replacement. An existing local file without
known installation metadata is also backed up before installing the canonical version.

Restarting with unchanged bundled contents preserves local edits, including your reconciled changes.
The adjacent `.bundled-digest` tracks the last installed canonical contents. Delete `SKILL.md` and
restart Noesis to restore the current bundled default. Learned skills keep their existing Capability
storage and revision behavior.

## Upgrade or uninstall

Upgrade your global npm installation:

```sh
noesis update
```

The command installs from the current release channel: `latest` for stable versions and `beta` for prereleases. It uses npm's configured global prefix and reports installation errors. For older versions without this command, use `npm install --global noesisai@latest`.

If a server runs for the home, the command stops it first, installs, and starts it again with the new release. An installed server comes back through launchd or systemd. If the installation fails, the old server is started again. Your sessions, triggers, and settings stay as they are. The first start of a new release changes the database where the release needs it.

A turn or a subagent task that is cut off cannot go on in another version of Noesis. So while the server works, `noesis update` names what runs and changes nothing. Run it again when the work is done. `noesis update --now` does not wait: it lets each turn finish its step, for at most 30 seconds, and updates. Those turns end as aborted, and their sessions say that Noesis was updated. You can send the message again there.

The command handles the server of the default home, or of the one you name with `--home`. A server of another home keeps its old version until `noesis server restart --home HOME`.

Open terminals keep running the old program. Close them and start `noesis` again after an update.

If you upgrade from Noesis 0.0.5 or earlier, the upgrade resets your learned Capabilities and keeps their text on disk. [Bring back your Capabilities](migrating-capabilities.md) explains how to recreate them.

Interactive startup checks npm in the background with a three-second timeout. An available update appears below the startup greeting; failed checks stay silent and never block setup or conversation. Set `NOESIS_NO_UPDATE_CHECK=1` to skip the check. Checks do not modify your installation.

Remove the CLI:

```sh
npm uninstall --global noesisai
```

Uninstalling the package does not delete `~/.noesis/`. Your configuration, credentials, sessions, Programs, and Capability history remain available if you reinstall.
