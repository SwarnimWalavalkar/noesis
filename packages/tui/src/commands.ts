import type {
  InteractionDispatchResult,
  LearningActivitySummary,
  ModelRoute,
  NoesisClientPort,
  TrailState,
} from "@noesis/protocol";
import { createConditionalObject } from "@noesis/domain";
import { routeSubmission } from "./submission-routing.ts";
import { paginateInspectorText } from "./lifecycle-utils.ts";
import type { AgentThinkingLevel } from "@noesis/agent-types";
import type { NoesisTuiAction } from "./state.ts";
import { errorMessage } from "./retry.ts";
import { resumableTrail } from "./session-picker.ts";

export interface TuiRoutePickerIntent {
  readonly kind: "model" | "reasoning";
  readonly currentProvider: string;
  readonly currentModel: string;
  readonly currentThinkingLevel: AgentThinkingLevel;
}

export interface TuiProviderPickerIntent {
  readonly currentProvider: string;
}

export interface TuiProviderPickerSelection {
  readonly provider: string;
  readonly providerName: string;
}

export interface TuiRoutePickerSelection {
  readonly route: ModelRoute;
  readonly thinkingLevel: AgentThinkingLevel;
}

export interface SlashCommandContext {
  readonly runtime: NoesisClientPort;
  readonly trailId: string;
  /** Installed application version, reported by `/version`. */
  readonly version?: string;
  /** Publishes bounded read-only output, dropping results from superseded sessions. */
  readonly publishInspector: (message: string) => void;
  readonly dispatch: (action: NoesisTuiAction) => void;
  /** Completes durable queued-intent handoff before a new session becomes visible. */
  readonly prepareTrailSelection?: (trailId: string) => Promise<void>;
  readonly requestRender: () => void;
  readonly openMcpManager?: () => void;
  readonly openLearningAudit?: (activeOnly?: boolean) => void;
  readonly openContextInspector?: () => void;
  readonly selectRoute?: (intent: TuiRoutePickerIntent) => Promise<TuiRoutePickerSelection | undefined>;
  readonly selectProvider?: (
    intent: TuiProviderPickerIntent,
  ) => Promise<TuiProviderPickerSelection | undefined>;
  readonly ensureProviderAuthenticated?: (providerId: string, providerName: string) => Promise<boolean>;
  readonly selectSession?: () => Promise<string | undefined>;
  readonly openIntegrations?: () => Promise<void>;
  readonly openTriggers?: () => Promise<string | undefined>;
  /** Opens the session the user left for a trigger's. Undefined when there is none. */
  readonly reopenOwnSession?: () => Promise<TrailState | undefined>;
}

// SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
export const HELP_LINES = [
  "/provider · /model · /reasoning open pickers; add an ID or LEVEL to set one directly",
  "changing provider or model starts a new session; the old one stays in /resume",
  "/context · /capabilities · /skills · /programs · /runs · /learning",
  "/refine [REQUEST] improves a lasting Noesis behavior · /mcp manages MCP servers",
  "/integrations turns integrations on or off, for all projects or this one",
  "/skill NAME inspects a skill · /skill:NAME [instructions] runs one that shares a command's name",
  "/program MODE NAME · /run ID",
  "/reflect looks for lessons in the turns since the last reflection",
  "/triggers shows what starts by itself · /back returns from a trigger's session to yours",
  "/pause stops all triggers · /unpause lets them go on",
  "/resume · /fork · /compact [FOCUS] · /steer [MESSAGE] · /queue resume",
  "enter queues while busy · alt+↑ edits the newest queued · esc esc interrupts",
  "shift+enter newline · ctrl+g external editor",
  "ctrl+v pastes files or an image · /attach PATH · /attachments [PAGE] · /detach NUMBER|all",
  "pasted paths stay text; /attach attaches them",
  "ctrl+o navigates runs and agents · space expands · enter opens",
  "ctrl+r reviews an action that waits for your approval",
  "/quit · learning runs on a schedule, as the trigger reflect",
] as const;

const THINKING_LEVELS = Object.freeze([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly AgentThinkingLevel[]);

function isThinkingLevel(value: string): value is AgentThinkingLevel {
  return THINKING_LEVELS.some((level) => level === value);
}

async function refreshedModelRoutes(runtime: NoesisClientPort): Promise<readonly ModelRoute[]> {
  try {
    return await runtime.refreshModelRoutes();
  } catch {
    return await runtime.listModelRoutes();
  }
}

const routeChangeNotice = (provider: string, model: string, thinkingLevel: AgentThinkingLevel): string =>
  [
    `Switched to ${provider}/${model} · ${thinkingLevel} reasoning in a new session.`,
    "The previous session is in /resume.",
  ].join(" ");

const routeThinkingLevel = (
  route: Pick<ModelRoute, "thinkingLevels">,
  current: AgentThinkingLevel,
): AgentThinkingLevel =>
  route.thinkingLevels.includes(current) ? current : (route.thinkingLevels.at(-1) ?? "off");

async function selectFreshRoute(
  current: TrailState,
  route: Pick<ModelRoute, "provider" | "providerName" | "model" | "thinkingLevels">,
  context: SlashCommandContext,
  requestedThinkingLevel?: AgentThinkingLevel,
  providerAlreadyAuthenticated = false,
): Promise<void> {
  if (current.provider === route.provider && current.model === route.model) {
    context.dispatch({
      type: "notification-shown",
      text: `Already using ${route.provider}/${route.model}`,
      tone: "info",
    });
    context.requestRender();
    return;
  }
  if (
    !providerAlreadyAuthenticated &&
    context.ensureProviderAuthenticated &&
    !(await context.ensureProviderAuthenticated(route.provider, route.providerName ?? route.provider))
  ) {
    context.dispatch({
      type: "notification-shown",
      text: "Sign-in cancelled",
      tone: "info",
    });
    context.requestRender();
    return;
  }
  const thinkingLevel = requestedThinkingLevel ?? routeThinkingLevel(route, current.thinkingLevel);
  const trail = await context.runtime.startTrail(
    createConditionalObject({
      title: `${route.provider}/${route.model}`,
      provider: route.provider,
      model: route.model,
      thinkingLevel,
    })
      .addOptional(current.projectRoot ? { directory: current.projectRoot } : undefined)
      .finish(),
  );
  await context.prepareTrailSelection?.(trail.trailId);
  context.dispatch({ type: "trail-selected", trail });
  context.dispatch({
    type: "system-message",
    text: routeChangeNotice(route.provider, route.model, thinkingLevel),
  });
  context.dispatch({
    type: "notification-shown",
    text: "Starts a new session · this one stays in /resume",
    tone: "info",
  });
  context.requestRender();
}

async function selectProvider(
  current: TrailState,
  provider: string,
  providerName: string,
  context: SlashCommandContext,
): Promise<void> {
  if (
    context.ensureProviderAuthenticated &&
    !(await context.ensureProviderAuthenticated(provider, providerName))
  ) {
    context.dispatch({
      type: "notification-shown",
      text: "Sign-in cancelled",
      tone: "info",
    });
    context.requestRender();
    return;
  }
  if (current.provider === provider) {
    context.dispatch({
      type: "notification-shown",
      text: `Already using ${provider}`,
      tone: "info",
    });
    context.requestRender();
    return;
  }
  const routes = (await refreshedModelRoutes(context.runtime)).filter((route) => route.provider === provider);
  const route = routes.find((candidate) => candidate.default) ?? routes[0];
  if (!route) {
    context.publishInspector(
      `${providerName} is connected, but its model catalog is unavailable. The current session is unchanged.`,
    );
    return;
  }
  await selectFreshRoute(current, route, context, undefined, true);
}

async function setCurrentReasoningLevel(
  current: TrailState,
  level: AgentThinkingLevel,
  context: SlashCommandContext,
): Promise<void> {
  if (current.thinkingLevel === level) {
    context.dispatch({
      type: "notification-shown",
      text: `Reasoning is already ${level}`,
      tone: "info",
    });
    context.requestRender();
    return;
  }
  await context.runtime.setTrailThinkingLevel(current.trailId, level);
  context.dispatch({ type: "reasoning-level-changed", reasoningLevel: level });
  context.dispatch({
    type: "notification-shown",
    text: `Reasoning set to ${level}`,
    tone: "success",
  });
  context.requestRender();
}

async function applyRoutePickerSelection(
  current: TrailState,
  selection: TuiRoutePickerSelection,
  context: SlashCommandContext,
): Promise<void> {
  if (current.provider === selection.route.provider && current.model === selection.route.model) {
    await setCurrentReasoningLevel(current, selection.thinkingLevel, context);
    return;
  }
  await selectFreshRoute(current, selection.route, context, selection.thinkingLevel);
}

function learningActivityLine(activity: LearningActivitySummary): string {
  const glyph =
    activity.status === "running"
      ? "●"
      : activity.status === "queued"
        ? "○"
        : activity.status === "failed"
          ? "×"
          : activity.status === "stale"
            ? "!"
            : activity.status === "no_change"
              ? "—"
              : "✓";
  const references = [
    activity.turnId ? `turn ${activity.turnId}` : undefined,
    activity.capabilityRevisionId
      ? `capability ${activity.capabilityId ?? "unknown"}@${activity.capabilityRevisionId}`
      : activity.capabilityId
        ? `capability ${activity.capabilityId}`
        : undefined,
    activity.projectId ? `project ${activity.projectId}` : undefined,
  ].filter((value): value is string => value !== undefined);
  const decisionEvidenceLines = activity.evidenceRefs
    ? [
        `  decision evidence · ${String(activity.evidenceRefs.length)}`,
        ...activity.evidenceRefs.map((reference) => {
          if (reference.kind === "database_row") return `    ${reference.table}:${reference.rowId}`;
          if (reference.kind === "artifact_file") return `    artifact:${reference.artifactId}`;
          return `    ${reference.kind}:${reference.revisionId}`;
        }),
      ]
    : [];
  return [
    `${glyph} ${activity.status.replaceAll("_", " ")} · ${activity.stage}`,
    `  ${activity.summary}`,
    ...(references.length > 0 ? [`  ${references.join(" · ")}`] : []),
    ...decisionEvidenceLines,
    `  ${activity.updatedAt} · ${activity.jobId}`,
  ].join("\n");
}

/** Session-changing commands serialize against other session changes and queued prompts. */
export function isExclusiveSlashCommand(text: string): boolean {
  return routeSubmission(text).kind === "exclusive";
}

export function exclusiveSlashCommandScope(
  text: string,
): "current-session" | "resulting-session" | undefined {
  const route = routeSubmission(text);
  return route.kind === "exclusive" ? route.scope : undefined;
}

export function steerFeedback(result: InteractionDispatchResult, explicit: boolean): string | undefined {
  if (result.effect === "unresolved")
    return "Couldn't confirm the steer was delivered. It's held and won't be retried.";
  if (result.effect !== "idle") return undefined;
  return explicit ? "Nothing is running to steer." : "No queued message to steer with.";
}

export function isSlashCommandSubmission(text: string): boolean {
  return routeSubmission(text).kind !== "prompt";
}

/**
 * Handles read-only inspection and session commands. Turn control (`/quit`, `/abort`) stays with
 * the session loop because it owns shutdown and the active turn.
 */
export async function runSlashCommand(text: string, context: SlashCommandContext): Promise<boolean> {
  const { runtime, trailId, publishInspector, dispatch, requestRender } = context;
  const route = routeSubmission(text);
  if (route.kind !== "local" && route.kind !== "exclusive") return false;
  const command = route.command;

  if (command === "?" || command === "/help") {
    dispatch({ type: "system-message", text: HELP_LINES.join("\n") });
    requestRender();
    return true;
  }

  if (command === "/version") {
    if (context.version) {
      dispatch({ type: "system-message", text: `Noesis v${context.version}` });
      requestRender();
    } else publishInspector("The Noesis version isn't available here.");
    return true;
  }

  if (command === "/context") {
    if (context.openContextInspector) context.openContextInspector();
    else publishInspector("Context inspection isn't available here.");
    return true;
  }
  if (command === "/capabilities") {
    if (context.openLearningAudit) context.openLearningAudit(true);
    else publishInspector("Capability inspection isn't available here.");
    return true;
  }

  if (command === "/mcp") {
    if (!context.openMcpManager) {
      publishInspector("MCP management isn't available here.");
      return true;
    }
    context.openMcpManager();
    return true;
  }

  if (command === "/integrations") {
    if (context.openIntegrations) await context.openIntegrations();
    else publishInspector("Integrations aren't available here.");
    return true;
  }

  if (command === "/skills") {
    const skills = await runtime.listSkills(trailId);
    publishInspector(
      skills.length === 0
        ? "No skills installed."
        : [
            `Skills · ${String(skills.length)}`,
            ...skills.map(
              (skill) =>
                `• ${skill.name}${skill.aliases?.length ? ` · aliases ${skill.aliases.map((alias) => `/${alias}`).join(", ")}` : ""}${skill.disableModelInvocation ? " · explicit only" : ""}\n  ${skill.description}\n  ${skill.filePath}`,
            ),
            "",
            "Install with: noesis skills install SOURCE [--workspace]",
            "Invoke with: /<name> [instructions]",
          ].join("\n"),
    );
    return true;
  }

  if (command === "/skill" || command.startsWith("/skill ")) {
    const name = command.slice("/skill".length).trim();
    if (!name) {
      publishInspector("Usage: /skill <name> · /skills lists them");
      return true;
    }
    const skill = await runtime.inspectSkill(trailId, name);
    publishInspector(
      skill
        ? [
            `${skill.name}${skill.disableModelInvocation ? " · explicit only" : ""}`,
            skill.description,
            skill.filePath,
            `digest ${skill.contentDigest}`,
            "",
            skill.content,
          ].join("\n")
        : `Unknown skill: ${name}`,
    );
    return true;
  }

  if (command === "/programs") {
    const programs = await runtime.listPrograms(trailId);
    publishInspector(
      programs.length === 0
        ? "No saved Programs yet."
        : [
            `Programs · ${String(programs.length)}`,
            ...programs.map(
              (program) =>
                `• ${program.name} · ${program.mode} · ${program.scope}${program.shadowed ? " (a project Program with this name runs instead)" : ""} · r${String(program.revision)}${program.mode === "workflow" ? ` · ${String(program.phaseNames.length)} phases` : ""}\n  ${program.description}\n  ${program.mode === "workflow" ? program.phaseNames.join(" → ") : program.requiredTools.join(", ") || "pure JavaScript"}\n  ${program.workingPath}${program.sourceWorkingPath ? `\n  source ${program.sourceWorkingPath}` : ""}${program.promotedFrom ? `\n  promoted from ${program.promotedFrom}` : ""}${program.editProblem ? `\n  edit not applied: ${program.editProblem}` : ""}`,
            ),
            "",
            "Ask Noesis to run one by name, or to save work as a Program.",
          ].join("\n"),
    );
    return true;
  }

  if (command === "/program" || command.startsWith("/program ")) {
    const [mode, ...nameParts] = command.slice("/program".length).trim().split(/\s+/u);
    const name = nameParts.join(" ");
    if ((mode !== "script" && mode !== "workflow") || name.length === 0) {
      publishInspector("Usage: /program <script|workflow> <name>");
      return true;
    }
    const program = await runtime.inspectProgram(trailId, mode, name);
    publishInspector(
      program
        ? [
            `${program.name} · ${program.mode} · ${program.scope} · r${String(program.revision)}`,
            ...(program.promotedFrom ? [`promoted from ${program.promotedFrom}`] : []),
            program.description,
            program.workingPath,
            `definition ${program.definitionDigest}`,
            ...(program.sourceWorkingPath ? [`source ${program.sourceWorkingPath}`] : []),
            ...(program.sourceDigest ? [`source digest ${program.sourceDigest}`] : []),
            ...(program.mode === "script"
              ? [`requires: ${program.requiredTools.join(", ") || "pure JavaScript"}`]
              : []),
            "",
            `Input schema\n${program.inputSchema}`,
            "",
            `Output schema\n${program.outputSchema}`,
            "",
            ...(program.mode === "script" && program.source
              ? [`Source\n${program.source}`]
              : (program.phases ?? []).flatMap((phase, index) => [
                  `${String(index + 1)}. ${phase.name} · ${phase.description}`,
                  `   requires: ${phase.requiredTools.join(", ") || "pure JavaScript"}`,
                  phase.source,
                  "",
                ])),
          ].join("\n")
        : `Unknown ${mode} Program: ${name}`,
    );
    return true;
  }

  if (command === "/runs") {
    const runs = await runtime.listExecutions(trailId);
    publishInspector(
      runs.length === 0
        ? "No runs in this session yet."
        : [
            `Runs · ${String(runs.length)}`,
            ...runs.map(
              (run) =>
                `• ${run.kind} · ${run.label} · ${run.executionId}\n  ${run.status} · ${String(run.callCount)} ${run.kind === "workflow" ? "phases" : "calls"} · ${run.toolNames.join(", ") || "no nested calls"}\n  ${run.startedAt}`,
            ),
          ].join("\n"),
    );
    return true;
  }

  if (command === "/run" || command.startsWith("/run ")) {
    const executionId = command.slice("/run".length).trim();
    if (!executionId) {
      publishInspector("Usage: /run <id> · /runs lists them");
      return true;
    }
    const run = await runtime.inspectExecution(trailId, executionId);
    publishInspector(
      run
        ? [
            `${run.kind} · ${run.label}`,
            `${run.executionId} · ${run.status}`,
            ...(run.parentExecutionId ? [`parent ${run.parentExecutionId}`] : []),
            ...(run.catalogDigest ? [`catalog ${run.catalogDigest}`] : []),
            ...(run.sourceDigest ? [`source ${run.sourceDigest}`] : []),
            ...(run.sourceArtifact
              ? [
                  "",
                  `Source · ${run.sourceArtifact.path}${run.sourceArtifact.truncated ? " · preview truncated" : ""}`,
                  run.sourceArtifact.preview || "(empty)",
                ]
              : []),
            ...(run.stdoutArtifact
              ? [
                  "",
                  `Stdout · ${run.stdoutArtifact.path}${run.stdoutArtifact.truncated ? " · preview truncated" : ""}`,
                  run.stdoutArtifact.preview || "(empty)",
                ]
              : []),
            ...(run.stderrArtifact
              ? [
                  "",
                  `Stderr · ${run.stderrArtifact.path}${run.stderrArtifact.truncated ? " · preview truncated" : ""}`,
                  run.stderrArtifact.preview || "(empty)",
                ]
              : []),
            ...(run.phases ?? []).map(
              (runPhase) =>
                `${String(runPhase.index + 1)}. ${runPhase.name} · ${runPhase.status}${runPhase.executionId ? ` · ${runPhase.executionId}` : ""}${runPhase.error ? `\n   ${runPhase.error}` : ""}`,
            ),
            ...(run.result ? ["", `Result\n${run.result}`] : []),
            ...(run.error ? ["", `Error\n${run.error}`] : []),
          ].join("\n")
        : `Unknown run in this session: ${executionId}`,
    );
    return true;
  }

  if (command === "/learning") {
    if (context.openLearningAudit) {
      context.openLearningAudit();
      return true;
    }
    const inspection = await runtime.inspectLearning(trailId);
    if (inspection.activity.length === 0) {
      publishInspector("No learning activity in this session yet.");
      return true;
    }
    const pages = paginateInspectorText(
      `Learning activity · ${String(inspection.activity.length)}`,
      [...inspection.activity.map(learningActivityLine), "Most reflections change nothing."].join("\n\n"),
    );
    for (const page of pages) publishInspector(page);
    return true;
  }

  if (command === "/compact" || command.startsWith("/compact ")) {
    dispatch({ type: "execution-changed", execution: "compacting" });
    requestRender();
    const focus = command === "/compact" ? undefined : command.slice("/compact ".length).trim();
    await runtime.compact(trailId, focus || undefined);
    dispatch({ type: "compacted" });
    dispatch({ type: "system-message", text: "Context compacted" });
    requestRender();
    return true;
  }

  if (command === "/fork") {
    const trail = await runtime.forkTrail(trailId);
    const transcript = await runtime.getTranscript(trail.trailId);
    await context.prepareTrailSelection?.(trail.trailId);
    dispatch({ type: "trail-selected", trail });
    dispatch({ type: "transcript-hydrated", trailId: trail.trailId, transcript });
    requestRender();
    return true;
  }

  if (command === "/reflect") {
    const say = (text: string, tone: "info" | "success" | "attention"): void => {
      dispatch({ type: "notification-shown", text, tone });
      requestRender();
    };
    // Finding the turns to read can take a while, and until then nothing else shows that it began.
    say("Starting a reflection…", "info");
    try {
      const started = await runtime.reflect();
      if (started.status === "nothing_new") say("There is nothing new to reflect on", "info");
      else
        say(
          `Reflecting on ${String(started.turns)} ${started.turns === 1 ? "turn" : "turns"} · /triggers opens its session`,
          "success",
        );
    } catch (cause) {
      say(`The reflection did not start. ${errorMessage(cause)}`, "attention");
    }
    return true;
  }

  if (command === "/pause" || command === "/unpause") {
    const pauses = command === "/pause";
    await (pauses ? runtime.pauseUnattended() : runtime.resumeUnattended());
    dispatch({
      type: "notification-shown",
      text: pauses ? "Triggers are paused, and what they were doing has stopped" : "Triggers run again",
      tone: "success",
    });
    requestRender();
    return true;
  }

  if (command === "/back") {
    const trail = await context.reopenOwnSession?.();
    if (!trail || trail.trailId === trailId) {
      dispatch({
        type: "notification-shown",
        text: trail
          ? "This is already your own session"
          : "There is no session to go back to. /resume opens one",
        tone: "info",
      });
      requestRender();
      return true;
    }
    await context.prepareTrailSelection?.(trail.trailId);
    dispatch({ type: "trail-selected", trail });
    requestRender();
    return true;
  }

  if (command === "/resume" || command === "/triggers") {
    const select = command === "/resume" ? context.selectSession : context.openTriggers;
    if (!select) {
      publishInspector("Session switching isn't available here.");
      return true;
    }
    const selectedTrailId = await select();
    if (!selectedTrailId) return true;
    const trail = await resumableTrail(runtime, selectedTrailId);
    await context.prepareTrailSelection?.(trail.trailId);
    dispatch({ type: "trail-selected", trail });
    requestRender();
    return true;
  }

  if (command === "/provider") {
    const current = await runtime.getTrail(trailId);
    if (context.selectProvider) {
      const selected = await context.selectProvider({ currentProvider: current.provider });
      if (selected) await selectProvider(current, selected.provider, selected.providerName, context);
      return true;
    }
    const routes = await runtime.listModelRoutes();
    const providers = [...new Set(routes.map((route) => route.provider))];
    publishInspector(
      providers.length === 0
        ? `Provider · ${current.provider}\nThe model list isn't available here.`
        : [
            `Provider · ${current.provider}`,
            ...providers.map((provider) => {
              const models = routes.filter((route) => route.provider === provider);
              const defaultModel = models.find((route) => route.default) ?? models[0];
              return `• ${provider}${provider === current.provider ? " · current" : ""} · ${String(models.length)} models${defaultModel ? ` · default ${defaultModel.model}` : ""}`;
            }),
            "",
            "Switching provider starts a new session; this one stays in /resume.",
          ].join("\n"),
    );
    return true;
  }

  if (command.startsWith("/provider ")) {
    const provider = command.slice("/provider ".length).trim();
    const known = (await runtime.listModelRoutes()).find((route) => route.provider === provider);
    if (!known) {
      publishInspector(`Unknown provider: ${provider} · /provider lists them`);
      return true;
    }
    await selectProvider(await runtime.getTrail(trailId), provider, known.providerName ?? provider, context);
    return true;
  }

  if (command === "/model") {
    const current = await runtime.getTrail(trailId);
    const routes = (await runtime.listModelRoutes()).filter((route) => route.provider === current.provider);
    if (context.selectRoute && routes.length > 0) {
      const selected = await context.selectRoute({
        kind: "model",
        currentProvider: current.provider,
        currentModel: current.model,
        currentThinkingLevel: current.thinkingLevel,
      });
      if (selected) await applyRoutePickerSelection(current, selected, context);
      return true;
    }
    publishInspector(
      routes.length === 0
        ? `Model · ${current.provider}/${current.model}\nModel catalog is unavailable for ${current.provider}.`
        : [
            `Models from ${current.provider} · current ${current.model}`,
            ...routes.map(
              (route) =>
                `• ${route.model}${route.model === current.model ? " · current" : ""}${route.default ? " · default" : ""}\n  ${route.name} · reasoning ${route.thinkingLevels.join(", ") || "off"}`,
            ),
            "",
            "Switching model starts a new session; this one stays in /resume.",
          ].join("\n"),
    );
    return true;
  }

  if (command.startsWith("/model ")) {
    const model = command.slice("/model ".length).trim();
    const current = await runtime.getTrail(trailId);
    const knownRoutes = (await refreshedModelRoutes(runtime)).filter(
      (route) => route.provider === current.provider,
    );
    if (
      knownRoutes.length > 0 &&
      !knownRoutes.some((route) => route.model === model) &&
      !knownRoutes.some((route) => route.allowsCustomModelIds)
    ) {
      publishInspector(`Unknown ${current.provider} model: ${model} · /model lists them`);
      return true;
    }
    const route = knownRoutes.find((candidate) => candidate.model === model) ?? {
      provider: current.provider,
      model,
      thinkingLevels: Object.freeze([current.thinkingLevel]),
    };
    await selectFreshRoute(current, route, context);
    return true;
  }

  if (command === "/reasoning") {
    const current = await runtime.getTrail(trailId);
    const route = (await runtime.listModelRoutes()).find(
      (candidate) => candidate.provider === current.provider && candidate.model === current.model,
    );
    if (context.selectRoute && route) {
      const selected = await context.selectRoute({
        kind: "reasoning",
        currentProvider: current.provider,
        currentModel: current.model,
        currentThinkingLevel: current.thinkingLevel,
      });
      if (selected) await applyRoutePickerSelection(current, selected, context);
      return true;
    }
    const levels = route?.thinkingLevels ?? THINKING_LEVELS;
    publishInspector(
      [
        `Reasoning · ${current.thinkingLevel}`,
        ...levels.map((level) => `• ${level}${level === current.thinkingLevel ? " · current" : ""}`),
        "",
        "Changes reasoning for this session only.",
      ].join("\n"),
    );
    return true;
  }

  if (command.startsWith("/reasoning ")) {
    const level = command.slice("/reasoning ".length).trim();
    if (!isThinkingLevel(level)) {
      publishInspector(`Unknown reasoning level: ${level} · /reasoning lists them`);
      return true;
    }
    const current = await runtime.getTrail(trailId);
    const route = (await refreshedModelRoutes(runtime)).find(
      (candidate) => candidate.provider === current.provider && candidate.model === current.model,
    );
    const supported = route && route.thinkingLevels.length > 0 ? route.thinkingLevels : ["off"];
    if (route && !supported.includes(level)) {
      publishInspector(
        `${current.provider}/${current.model} does not support reasoning level ${level}. Supported: ${supported.join(", ")}.`,
      );
      return true;
    }
    await setCurrentReasoningLevel(current, level, context);
    return true;
  }

  return false;
}
