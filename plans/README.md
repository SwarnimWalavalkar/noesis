# Noesis plans

This directory contains implementation plans and design records. Each file preserves the decisions and constraints from the time it was written. Old gap analyses, names, and delivery steps stay as they were written.

For current behavior, start with [the product documentation](../docs/README.md), [the engineering invariants](../AGENTS.md), and the code.

## Active implementation plans

- [Persistent agent with separate server and clients](noesis-persistent-agent-server.md) — approved 2026-12-19, being built in phases; trigger files (cron, webhooks), a general inbox, a client contract outside the TUI, a reviewing model for actions, and scheduled reflection in place of per-turn reflection.
- [Learning system audit and redesign](noesis-learning-redesign.md) — reflection replaced by the scheduled pass of the plan above, the rest active; exchange-based reflection, Capabilities listed as skills, track records, one Markdown file per Capability, and one learning system with the older pipelines removed.
- [Agent-managed configuration](noesis-agent-configuration.md) — active; `config.*` and `providers.*` tools, the shared TUI elicitation bridge, and retired config sections.
- [Subagent strip and child transcript views](noesis-subagent-views.md) — active; collapsible running-agent strip, inline agent cards, and read-only child views rendered by the main transcript.
- [Subagent reminders, wake-ups, and value joins](noesis-subagent-reminders-and-joins.md) — active; completion notices, system-reminder delivery, idle wake-ups, and value-only `agents.wait`.
- [Composer attachments](noesis-composer-attachments.md) — active; large-file attachment implementation and final-head CI/bot review in PR #44.

- [Prompt cache and token efficiency implementation](noesis-token-efficiency-implementation.md) — active; implementation and review fixes in PR #43.
- [Prompt caching and token efficiency audit](noesis-prompt-cache-token-efficiency-audit.md) — active design evidence for PR #43 and deferred measurement work.
- [Pi and OpenCode caching comparison](noesis-pi-opencode-cache-comparison.md) — active research record supporting the token-efficiency implementation.
- [Durable Programs and integrations](noesis-durable-programs-and-integrations.md) — active; Programs that wait for a time or a signal and go on without a turn, and folders that group the skills, MCP servers, and Programs of a service.
- [Surfaces](noesis-surfaces.md) — being built; programs that reach the user outside the terminal, such as in a chat, with one owner for each, one queue of messages out, and adapters for Telegram, Slack, and Discord outside the core.
- [Secret store research](noesis-secret-store-research.md) — active research record; how the home's credential files are protected today, the options compared from primary sources, and a recommended design that awaits the owner's decisions.

## Shipped implementation records

The systems described by these plans have shipped:

- [Process-scoped subagents](noesis-process-scoped-subagents.html)
- [Capability loop](noesis-learning-architecture-simplification.html)
- [MCP integration](noesis-mcp-integration-design.html)
- [Durable session compaction](noesis-session-compaction-design.html)
- [Self-improvement explorer](noesis-self-improvement-explorer-design.html)
- [Tools, codemode, scripts, and workflows](noesis-tools-codemode-workflows-plan.html)
- [Codemode context and nested models](noesis-context-models-api.html)
- [First complete iteration](noesis-first-complete-iteration.html)
- [Autonomous compounding](noesis-autonomous-compounding-implementation-plan.html)
- [High leverage correction](noesis-high-leverage-correction-plan.html)
- [Compounding partnership product loop](compounding-partnership-product-loop.html)
- [Bounded improvements delivery plan](noesis-bounded-improvements-delivery-plan.md)

## Superseded records

- [Project working adjustment loop](noesis-self-evolving-harness-architecture-plan.md) describes the former WorkingAdjustment and experiment pipeline. The [Capability loop](noesis-learning-architecture-simplification.html) replaced it.

Add new plans to this index with one status: active, shipped, superseded, or abandoned. Do not use a plan to document current product behavior.
