# Durable Programs and integrations

Two additions that fit together. Integrations bring outside services in, and durable Programs wait for what those services send. Neither is a new primitive: a durable run is a workflow-mode Program that may outlive its turn, and an integration is a skill folder that also names its connection.

## Part 1. Durable Programs

### Goal

A workflow-mode Program can run on its own, wait days for a time or a signal, survive restarts and Noesis updates, and start a model turn only when it has something to say.

The acceptance test: watch a pull request for days, across restarts, and call the model only when CI fails or somebody comments.

### What exists

- `workflow_runs` and `workflow_phase_runs` hold a run and its phases. A phase that fails pauses the run, and `programs.resume` runs it again. Calls that completed give their recorded results.
- A run lives inside one `execute` call of one turn, and nothing wakes it.
- A resumed run needs an unchanged tool catalog, permissions, model route, and Program library.

### Design

**Waiting.** A phase ends with `return noesis.wait({ until?, signal?, value?, again? })`. It needs `until`, `signal`, or both, and whichever comes first ends the wait. Then the next phase runs with `value` as its input, or with `again: true` the same phase does. The phase that wakes reads `run.wake`, which is `{ reason: "time" }` or `{ reason: "signal", name, value, at }`. `run.id` is the ID of the run. A wait is only possible between phases, so no code has to be suspended.

**Runs of their own.** `programs.run` in workflow mode takes `detached: true`, starts the run, and returns its ID at once. A run that reaches a wait becomes detached by itself, and the call returns `status: "waiting"`. `prompt` says what the turn at the end should do with the output. A detached run belongs to the session and the turn that started it. It keeps that turn's plan: permissions, model route, project, and who asked for it. Only top-level turns can start one.

**Going on.** One runner in the server wakes runs at their time or signal and continues those that the end of the process cut off. A cut phase runs again under its recorded identity: calls that completed return their results, a read runs again, and an effect that had begun and has no result fails the run instead of happening twice. The fourth cut of one phase stops the run. What a phase does outside tools, such as a plain `fetch`, may happen again, and the skill says so.

**Pins.** A detached run is pinned to its own revision and to the tools it declares. It does not need the same catalog, so an update does not end a run that waits. A phase that was cut off by the same stop that changed the catalog fails closed, because the identity of its calls names the catalog. A missing tool is looked for again for ten minutes, and then the run stops and reports it.

**Signals.** Rows in SQLite, stored before they are acknowledged. One that arrives early is kept until a phase waits for it, and one with a known ID does nothing. `programs.signal` sends one. A webhook trigger file with `run: <run ID>` sends one without a model turn. The name of the signal is the name of the trigger.

**The end.** The output goes to the session as an inbox item and starts a turn there. The item says which Program ended. The output follows as data and never as an instruction. An output of `null` means that there is nothing to say, and no turn starts. A failure is always reported.

**Limits.** A phase of a detached run counts toward `unattended.maxConcurrent`. A waiting run does not. `/pause` and a stop hold a phase before its next tool call and never abort one, because the recorded error of an aborted call would come back when the phase runs again. `/pause` starts no new ones and keeps signals. Afterwards the runs go on. Every action goes through review as an action of the turn that started the run.

**Triggers that run a Program.** A trigger file may name `program: <global or project Program>` and `input: <JSON>`. The turn of the trigger starts the Program as a detached run and ends without a model. `null` ends it as silent. Any other output starts a turn with the prompt of the file and the output as data. Without a prompt, the output itself is the result. A webhook gives the Program its delivery as `event`.

**Seeing and stopping.** `programs.runs` lists the runs of the session, and with `everywhere: true` the unfinished detached ones of every session. `programs.cancel` stops one. `noesis server status` names them.

### Storage

Migration 75 adds:

- `detached_runs`: one row for each detached run, with its state (`ready`, `waiting`, `stopped`, `told`), what it waits for, what woke it, and how often its phase was cut.
- `workflow_signals`: one row for each signal, unique by run, name, and ID.
- A completed phase may start another round with a new logical execution, for `again: true`.

### Not included

- Waiting in the middle of a phase.
- Internal events of Noesis as trigger sources.
- A Program that a subagent starts on its own.

## Part 2. Integrations

An integration groups skills, MCP servers, and Programs for one service, so that they are installed, turned off, and removed together. It is an abstraction on top of the three and not a fourth primitive.

```
github/
  integration.json   name, description, and the settings it offers
  skills/            its skills (optional)
  mcp.json           its MCP servers (optional)
  programs/          its Programs (optional)
```

The first version was a skill folder that also had `mcp.json`. That was the smallest change to the skill loader and a confusing idea: a skill was sometimes more than a skill, turning off an integration and turning off a skill were the same act, and an integration without exactly one skill was not possible.

- **The parts stay themselves.** Skills go through the skill library, servers through the MCP host, and Programs through `programs.run({ integration, name })`. An integration can do nothing that its parts could not do alone.
- **Places.** Global ones are in `<home>/integrations/<name>/`. Those of a project are in `.noesis/integrations/<name>/`, stay off until the project is trusted, and come before a global one of the same name.
- **The folder is the only authority for its parts.** Its servers are read before each turn and never copied into the MCP configuration, where a server of the same name wins.
- **Installing is consent.** It copies the folder into the home from one that comes with Noesis, a folder, Git, or npm, connects the servers, and shows what came along. The panel installs only what comes with Noesis, because any other source runs commands that somebody should look at first. An update replaces the files and keeps what the user chose.
- **What the user chose is in `config.json`**, under `integrations`: `enabled` and the values of the settings, by name, and by path for one of a project. `integration.json` only declares the settings, so an update does not overwrite a choice and a repository does not show one.
- **Settings guide and do not protect.** The model gets the values with each skill of the integration, and Programs read them with `integrations.settings`. Limits that hold against the model need another design, which is deferred.
- **Triggers do not start by themselves.** The skill offers examples, and the agent writes one when the user says yes.
- **The built-in ones** are `github`, `slack`, `notion`, and `readwise`. Notion and Readwise let a client register itself, so their sign-in is only a page in the browser. GitHub and Slack do not.
- **No tokens to paste where the service offers OAuth.** Slack takes an app of the user's workspace, or one from its marketplace. The user creates it from a link that holds the manifest, and its client ID, which is no secret, is a setting that `mcp.json` reads. PKCE takes the place of the client secret, and refresh tokens keep the sign-in. When Noesis has an app in the marketplace, its ID becomes the default and that step goes away. GitHub comes next, with an app of Noesis and its device sign-in. Until then it takes a personal access token. Noesis never uses the client ID of another product.

## Order of work

1. Migration, `noesis.wait`, detached runs, signals, and the runner.
2. Triggers that run a Program, and webhooks that signal a run.
3. The integration folder, its install, and the four built-in ones.
4. Skill, docs, and AGENTS.md in the same change as each part.

Tests extend the behaviour-level ones: a run that waits, is cut, and goes on; an early and a repeated signal; a silent and a reporting trigger; an install that connects a server and a removal that takes it away. Then a real model does the acceptance test in the TUI with a throwaway home.
