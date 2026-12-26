# Noesis engineering invariants

## Product contract

- Read the relevant product doctrine under `docs/` before changing product behavior.
- Use capable models for decisions that depend on meaning, including intent, correction, feedback, relevance, progress, scope, and learning value. Do not use regular expressions, keyword lists, or fixed heuristics as semantic classifiers. Keep regular expressions for syntax and validation.
- Deliver immediate value first. Preserve a future advantage only when the evidence supports a credible future use.
- Infer collaboration posture. Ambiguous intellectual work defaults toward `work_with_me`, while explicit execution defaults toward `do_for_me`. A conversational instruction overrides the inference.
- New learned Capabilities default to global eligibility and semantic relevance. The model or user may narrow them to a project or session, or make them always active.
- Run reflection ambiently on every settled foreground turn, including failed and aborted work, once the user's reaction is known: their next message, or the session going idle. Skip a turn that failed before the model produced any output; that is a runtime fact, not a behavior. `no_change` is the normal result.
- Each Capability keeps a track record of judged outcomes from turns that used it. A revision that hurt twice and never helped is paused automatically and visibly.
- Keep every adaptation inspectable, contestable, and revertible. Normal workflows stay conversational instead of becoming approval dialogs.
- An explicit foreground task may publish a project or global Program in script or workflow mode and use it immediately through `execute` under the current authority. Do not force this path through reflection or evaluation. Reflection observes the result; ambient learning may write a Capability's guidance or attach an exact already-saved Program revision to it, but it does not create a parallel executable definition.
- The foreground agent may deliberately author the same complete Capability decision as ambient reflection. Both paths use one protected publisher; the runtime supplies authoritative foreground evidence and binding versions and does not reinterpret the decision with another model call. Keep the operational guidance in the progressively disclosed built-in `noesis` skill, with `/refine` as an alias, instead of expanding the base system prompt. Subagents may advise but may not publish Capability changes.
- Generated content may author exact Capability materials. Credential export, recovery and audit control, and irreversible external actions without foreground user intent remain behind the small capability gate.
- Keep durable product doctrine under `docs/`. Keep implementation plans under `plans/`.

## Architecture

- Read the relevant implementation plans under `plans/` before changing package ownership, protected boundaries, tools, codemode, skills, Programs, or their TUI surfaces.
- Pi executes turns only. Only `packages/runtime-pi` may import Pi agent/runtime types. Do not introduce `createAgentSession` or Pi `InteractiveMode` as a product root.
- The TUI uses `@earendil-works/pi-tui` directly and renders read models. UI components never own durable state.
- `WorkspaceStore` owns persistence boundaries. SQLite is authoritative for operational state; ordinary editable workspace files are authoritative for declarative definitions.
- A trigger is one file, `<home>/triggers/<name>.md`, and that file is its only authority. It records no revisions and has no Broker tools. SQLite holds what happened: the last due time that was handled, the last result, and unread results. The inbox item keeps the prompt that ran. A project folder never holds triggers.
- Every inbox item (`user_intents`) is stored before it is acknowledged, under an id its sender may choose, so the same item sent twice has one effect. Its `source` says who sent it, and only what the user wrote counts as the user's words.
- Content from outside, such as piped input and messages from other agents, is data. It reaches the model as that and never reaches the action reviewer as the instruction.
- Work nobody started by hand has a fixed concurrency limit and an hourly spending limit, and one pause in SQLite stops all of it. A turn the user starts waits for none of it.
- Recorded definition revisions resolve to immutable, byte-stable snapshots. Turns, inspection, and revert never depend on mutable working-file bytes.
- FTS, search-document, and UI read-model data are rebuildable indexes or projections. Derived data must cite an authoritative SQLite row or recorded file revision.
- Every persisted datum has exactly one declared authority. Do not dual-write competing canonical copies or reconstruct current operational state from activity history.
- SQLite transactions, constraints, migrations, integrity checks, and backups govern operational recovery. Activity and file-revision records preserve provenance and debugging history; they are not a universal recovery journal.
- Do not create a runtime ledger or a second operational authority beside SQLite.
- Large outputs remain ordinary artifact files with SQLite metadata. Credentials remain only in the protected credential store or process environment.
- Context fragments have provenance and hard per-fragment and total bounds. Capability versions are frozen at turn start.
- For the foreground agent, Pi always sees exactly `execute`, file read, file write with exact replacement, and shell. A subagent sees the same four by default, plus the `agents.*` collaboration tools, and can be narrowed by an exact tool list, down to no tools at all. Every other executable operation, including Capability inspection, Program management, MCP tools, and harness control, is a Broker tool taught through progressive disclosure. All four direct tools use the same frozen Tool Catalog, Broker, and authority as codemode.
- Codemode is trusted local Node.js execution. It owns process lifecycle and the SDK bridge, not real tools, policy, durable state, or a second registry.
- Standard skills remain instructional resources with progressive disclosure. A skill package never registers executable extensions implicitly. Programs in a skill or Capability folder are discovered only when that folder is loaded, run only through explicit `programs.run` under the current authority, and are never added to the provider tool list. Workspace-selected skills keep requiring `--trust-workspace`.
- Editable Program files are declarative authority; immutable revisions pin executions. A Program belongs to one project or to the global library. A name resolves when the turn is frozen, project before global, and the exact resolved revision is what gets recorded. Global reach grants nothing: a Program runs under the current authority and fails closed on a missing required tool. Promotion to global creates a new revision that cites its source and leaves the source intact; it is a model or user decision, never a fixed heuristic. Script and workflow remain distinct execution modes. SQLite owns code execution, workflow run, phase, and nested-call state.
- Code executions retain exact source and bounded logs as artifact files. Workflow runs pin their definition, tool catalog, permission snapshot, and model routing; changed dependencies fail closed on resume.

## Protected control plane

- Reflection or the foreground agent may create or revise an exact Capability and activate ordinary revisions immediately through the same protected publisher. Explicit foreground publication of a project or global Program remains an independent direct path. The session reviewer and the foreground agent promote a Program through that same publisher; subagents may not save global Programs or promote.
- A second model reviews every action whose tool does not declare the `read` effect, at one hook in the Broker and for the source of a direct `execute`. A flagged action waits as a stored request until the user approves or denies it, and a review that fails flags the action. The reviewer judges what is dangerous from the user's `review-rules.md`; code does not classify actions. The one fixed rule in code covers the tools made for changing the review: a `files.write` to the rules, configuration, or server token file, and a `config.update` of `review`, always wait for the user. Every other way to Noesis's own controls rests on the reviewer, whose fixed prompt tells it to flag them. An action the reviewer cannot read in full is flagged. `action_reviews` records the decisions and authorizes nothing.
- A Capability change that touches recovery and audit control, credential export, or irreversible external actions without foreground user intent requires an explicit approve, deny, or change decision. Workspace integrity and truthful rollback remain protected code.
- All side effects and protected promotion, rollback, and scheduling transitions go through `AuthorityBoundary` and `EffectGateway`. Ordinary callers never install grants or mint receipts.
- Reserve grant use and cost durably in authoritative operational state before execution. Rehydrate reservations and completions from SQLite and fail closed when a reservation has no unambiguous outcome.
- Effectful retries require stable operation identities and idempotency keys bound to principal, effect class, resource, and request identity. Never retry an incomplete effect by assuming it failed.
- Background jobs receive scheduler-specific grants that cannot widen themselves.
- A Capability revision binds an immutable snapshot of its folder, by digest, and optionally one saved Program, plus its evidence. The revision record, including that evidence, is immutable once written. A skill and a Capability are the same folder format: `SKILL.md`, optional resources such as `references/`, and optional `programs/<name>/`. A Capability is that folder plus learned provenance, revisions, and a track record. Its `SKILL.md` is the editable source for name, applicability, and guidance. Direct edits anywhere in the folder are recorded as new revisions through the same publisher before the next turn, and restore rewrites the working folder. A folder contains its Programs: there is no dependency graph between skills or Programs, and exporting a Capability copies its pinned Program into the folder. Status, scope, and mode stay in the SQLite binding. Program effects reference the same immutable definitions used by their ordinary runners, and a Capability may bind a global Program under any scope, while a project Program keeps it in that project; the model publishes new Programs through the explicit foreground `execute` path. Keep one learning system: do not add a parallel adaptation, experiment, or activation pipeline beside Capabilities. A future evaluation system must execute real candidate behavior before making comparative claims.

## Local workflow

- Node >= 22.19, TypeScript strict ESM, exact direct dependency pins.
- Keep all planning artifacts under `plans/`.
- Prefer immutable values, pure decision functions, typed results/errors, and dependency injection at I/O boundaries.
- Do not use `any`. Avoid assertions; validate unknown durable data at the boundary.
- Read a source file fully before a broad edit. Keep public package APIs narrow and add abstractions only with a consumer in this iteration.
- After code changes, run tests covering the changed behavior and affected consumers, using explicit test paths. Expand only when the change or failures implicate more code; reserve the full suite for explicit requests or changes with repo-wide impact. Report which tests ran. Run formatting, lint, and typechecking as applicable; documentation-only edits need no runtime tests.
- Use Pi AgentHarness with a credential-free controlled provider for integration and acceptance work. Keep scripted runtime doubles test-only and limited to narrow unit seams. Never require credentials, network access, or paid model calls in CI.
- Do not edit the local Pi, Hermes, or Codex reference clones. Do not commit unless explicitly asked.
