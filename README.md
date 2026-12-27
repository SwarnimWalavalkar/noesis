# Noesis

> The self-evolving agent harness for tinkerers.

![The Noesis TUI](docs/assets/tui-screenshot.png)

Noesis learns how you think and work. It uses that shared experience to find better ways to help. It also helps you understand more and take on harder projects.

It is built for hackers, researchers, writers, and other curious people who move between thinking and making.

## Install Noesis

Noesis requires Node.js 22.19 or newer.

Install the public beta from npm:

```sh
npm install --global noesisai
noesis
```

The first launch asks you to choose a model and authenticate. Noesis supports OpenAI Codex, Anthropic, OpenRouter, OpenCode Zen, and OpenCode Go.

The public beta targets macOS and Linux. Start in a directory you are comfortable letting an agent inspect and modify.

See [configuration and everyday use](docs/configuration.md) for provider keys, session commands, upgrades, and MCP setup.

To update your global npm installation, run:

```sh
noesis update
```

At interactive startup, Noesis checks npm in the background and shows available updates beneath the greeting. Offline or failed checks stay silent. Set `NOESIS_NO_UPDATE_CHECK=1` to disable checks. The update command uses npm's configured global prefix and preserves the release channel (`latest` for stable versions, `beta` for prereleases). It stops a running server first and starts it again with the new release. While the server works on a turn, it changes nothing unless you add `--now`. Source checkouts continue to use their existing development workflow.

## What you can do today

If a problem is unclear, Noesis thinks with you. If the outcome is clear, it does the work. You can change that balance in the course of your conversation.

- Work with local files and the shell, with streaming responses and visible tool activity.
- Continue, resume, or fork sessions. Search earlier conversations with citations.
- Close the terminal while Noesis works, and open the session again later or [from another device](docs/configuration.md#the-background-server).
- Run one prompt from a script with `noesis run`.
- Have Noesis [work on a schedule](docs/configuration.md#run-work-on-a-schedule), and stop all of it with one command.
- Keep long sessions going with automatic compaction into continuity notes. Inspect them with `/context`.
- Combine tools in JavaScript with `execute`, delegate to subagents, and save reusable scripts and workflows.
- Connect local and remote MCP servers, including OAuth, from `/mcp`.
- Inspect what Noesis learned with `/learning`, pause a Capability, or restore an earlier version.

## Compose tools and context with codemode

Noesis can write JavaScript to coordinate a task through `execute`: call tools, run independent steps in parallel, transform their results, and decide what to do next. Built-in tools and connected MCP tools can participate in the same script.

Session context is available to that code as a document. The agent can select relevant slices and give them to subagents for analysis while it continues the foreground task. This lets it work with recorded history without putting the whole transcript into every model call.

For example, it can ask a subagent to review recent context:

```js
const recent = context.slice(-20000);
const child = await agents.spawn({
  name: "decision-reviewer",
  prompt: ["Find the unresolved decisions.", recent],
});
// Continue the foreground task while the subagent runs.
return await agents.wait({ taskId: child.taskId });
```

A decision that depends on meaning can be a plain model call: a subagent with no tools, whose answer is checked against a schema.

```js
const { status, result, error } = await agents.wait(
  await agents.spawn({
    prompt: ["Is this rollback safe?", context.slice(-8000)],
    tools: [],
    output: { type: "object", properties: { safe: { type: "boolean" } }, required: ["safe"] },
  }),
);
if (status !== "completed") throw new Error(error);
```

Useful procedures can become saved Programs: scripts to run again, or workflows that can resume from recorded progress. A Program belongs to one project or to the global library, so it can follow you between projects. Its exact revisions can also become part of a learned Capability.

See [codemode, context, and subagents](docs/codemode.md) for the APIs and inspection controls.

## Continue long sessions with a bounded notebook

As a conversation grows, Noesis keeps recent messages in full and extracts continuity notes from older turns. Each compaction reads only conversation that has not already been compacted. Earlier notes stay unchanged, so there are no repeated summary rewrites.

Future model requests receive a bounded notebook of those notes alongside recent messages. This reduces how much history you send on each turn and avoids repeatedly processing earlier notes during compaction. When a detail is missing, Noesis can search the original messages and tool traces with citations.

Automatic compaction is on by default. Use `/compact [FOCUS]` to compact manually and `/context` to inspect the notebook and context usage. See [long sessions and compaction](docs/session-compaction.md) for how it works, when it helps, and the tradeoffs behind potential cost savings.

## How learning works

![The Noesis compounding loop. Every turn returns a result. Some turns teach Noesis a new way to help.](docs/assets/noesis-compounding-loop.jpg)

You get a result from the current turn, and learning does not hold it up. Once a day Noesis reflects on all turns since the last time, with your corrections and what you did next. Most of the time this changes nothing. When the evidence supports it, Noesis creates or revises a Capability and tells you. Use `/reflect` to have it now. You can also ask Noesis to change what it has learned, or use `/refine`. Later turns can use the new version right away.

A Capability is an ability Noesis can reuse. It is a folder under `definitions/capabilities/` in your Noesis home, and the folder is also a valid standard skill, so you can copy it and other tools can read it:

```text
review-migration-1a2b3c/
  SKILL.md
  references/checklist.md
  programs/check-rollback/   # program.json and index.mjs
```

You can edit anything in the folder directly, and Noesis records a valid edit as a new version before the next turn. An edit it cannot read or apply stays in the folder and is reported in `/learning`. Restoring an earlier version rewrites the folder; an automatic restore leaves an edit Noesis has not recorded yet in place. A Capability has these parts:

- **Guidance** is the body of `SKILL.md`, with the name and when it applies in its frontmatter.
- **Resources** are any other files in the folder. Each version pins their exact bytes.
- **Programs** in the folder are found when the Capability is loaded and run only when Noesis calls them explicitly, under the permissions of the current turn.
- **An attached Program** is optional. It pins one exact saved Program revision in script or workflow mode, the same saved Programs you create during a turn. A Capability that attaches a project Program stays in that project. One that attaches a global Program can apply anywhere.

New Capabilities apply anywhere they are relevant. The model sees each one's name and when it applies, and loads the guidance only when it needs it. You can narrow a Capability to a project or session, or make it always active.

Each Capability keeps a track record of whether it helped or hurt in the turns that used it. Noesis pauses a version that hurt twice and never helped, and tells you. Use `/learning` to inspect the reasoning, evidence, and track record, challenge a Capability, pause it, or restore an earlier version.

If you used Capabilities in Noesis 0.0.5 or earlier, see [bring back your Capabilities](docs/migrating-capabilities.md).

## Commands

| Command                                               | Result                                                                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `/learning`                                           | Inspect and manage Capabilities, reflection, feedback, and history.                          |
| `/mcp`                                                | Add, authenticate, inspect, enable, disable, or remove MCP servers.                          |
| `/integrations`                                       | See the integrations of all projects and of this one, turn them on or off, or install one.   |
| `/compact [FOCUS]`                                    | Compact older settled turns for future model context. The visible transcript stays complete. |
| `/context`                                            | Inspect the context for the current session.                                                 |
| `/capabilities`                                       | Inspect the Capabilities selected for the current turn.                                      |
| `/skills`, `/programs`, `/program MODE NAME`, `/runs` | Inspect instructional resources, Programs, and run records.                                  |
| `/fork`                                               | Create a new session from the current session.                                               |
| `/queue resume`                                       | Resume a queue that you paused.                                                              |
| `/reflect`                                            | Reflect now on the turns since the last reflection.                                          |
| `/triggers`                                           | See what starts on a schedule or a webhook, read its past runs, run it, or turn it off.      |
| `/pause`, `/unpause`                                  | Stop everything that triggers started, or let them run again.                                |
| `/back`                                               | Return to your conversation from the session of a trigger.                                   |

Press `?` in the terminal for the full command and keyboard reference.

These run in your shell:

| Command                                        | Result                                                                                                                                                   |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noesis server start`, `stop`, `restart`       | Look after the server that works in the background.                                                                                                      |
| `noesis server status`, `logs`                 | Show what it does now, or the end of its log.                                                                                                            |
| `noesis server install`, `uninstall`           | Start it at login, so that triggers go on after a reboot, or stop doing that.                                                                            |
| `noesis server invite`                         | Print what to run on another device to use this Noesis.                                                                                                  |
| `noesis triggers`, `noesis triggers runs NAME` | List the triggers, or the past runs of one.                                                                                                              |
| `noesis triggers check NAME`                   | Find out what keeps a trigger from running.                                                                                                              |
| `noesis pause`, `noesis resume`                | Stop everything that triggers started, or let them run again.                                                                                            |
| `noesis secrets`                               | List named secrets, such as the signing secrets of webhooks. `set` and `remove` change them, and `status` says how the home's credentials are encrypted. |
| `noesis reflect`, `noesis reflect --last`      | Reflect now, or print the last report.                                                                                                                   |
| `noesis help SUBJECT`                          | Describe every command and option of one subject. `noesis help` lists the subjects.                                                                      |

[The background server](docs/configuration.md#the-background-server) and [Run work on a schedule](docs/configuration.md#run-work-on-a-schedule) explain them.

## Public beta and trust

The `0.0.x` releases are a public beta. Noesis is intended for macOS and Linux terminals; Windows is not yet part of the release test matrix. Commands, configuration, and durable schemas may change before `1.0`, with migrations supplied for persisted state.

Noesis runs with the file-system and terminal access of its process. Workspace-selected skills and MCP servers require `--trust-workspace`, but direct file and shell work can still affect anything the process can access. Generated code uses the permissions granted for the current turn. A second model reviews what the agent is about to do and [asks you about dangerous actions](docs/configuration.md#review-the-agents-actions). It can miss one, so it does not replace your own care.

Noesis asks before credential export, recovery or audit control, and irreversible external actions that you did not request in the current turn.

Noesis contacts the model providers and MCP servers you configure, refresh compatible model metadata from `pi.dev`, and let the agent fetch HTTP or HTTPS URLs through its web tool. Those services and sites have their own data policies, and model providers may charge for usage.

Report bugs and beta feedback through [GitHub Issues](https://github.com/SwarnimWalavalkar/noesis/issues). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## Configuration and advanced usage

Noesis keeps local state in `~/.noesis/` by default. Its default context budget is 160,000 tokens. Automatic compaction preserves the original transcript for resume and session search.

- [Configuration and everyday use](docs/configuration.md) covers models, provider keys, context budgets, sessions, MCP servers, upgrades, and uninstalling.
- [Long sessions and compaction](docs/session-compaction.md) explains continuity notes, retrieval, and the cost tradeoffs.
- [Codemode, context, and subagents](docs/codemode.md) describes tool composition, the context API, agent lifecycle, and inspection.

## Develop Noesis

Development requires pnpm 10. Install the repository and start its source build with:

```sh
pnpm install
pnpm start
```

For regular local testing, install the repository-owned `noesis-dev` command:

```sh
pnpm dev:install
noesis-dev
```

The installer links `scripts/noesis-dev` into `~/.local/bin`. Set `NOESIS_DEV_BIN_DIR` to install the link elsewhere. The command runs the current checkout directly through its pinned `tsx`, works from any directory, and keeps its config, credentials, sessions, and other development state in this repository's ignored `.noesis/` directory. Run it without installing the link with `pnpm dev`.

Run static checks before sending a change:

```sh
pnpm check
```

The check verifies formatting, lint, and types. Normal CI also runs `pnpm test:unit`; use `pnpm test:watch` while editing. `pnpm test` runs the complete suite and is required before release publishing. Tests use controlled providers and do not require paid credentials. Also run explicit integration test paths for the changed behavior and affected consumers. See [testing guidance](docs/testing.md) for coverage choices and runtime measurement.

The checked-in VS Code workspace recommends the Oxc extension. `Format Document` uses Oxfmt, while saving runs Oxfmt followed by Oxlint's safe fixes. Both read the same repository configuration as `pnpm check`.

Maintainers publish new npm versions by [creating a GitHub release](docs/releases.md). The release workflow tests and publishes the same package archive through npm trusted publishing.

## Documentation

[Product documentation](docs/README.md) describes the current product and architecture. [Implementation plans](plans/README.md) record the decisions behind shipped systems. You do not need the plans to use Noesis.
