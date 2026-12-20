import {
  type InteractionCommand,
  type InteractionDispatchResult,
  type InteractionSnapshot,
  type NoesisClientPort,
  type SessionView,
  type TrailState,
  type TurnInteractionEvent,
  type UnattendedState,
  hasErrorCode,
} from "@noesis/protocol";
import { lastContentEntryIndex, tuiUserInputAction } from "./timeline-adapter.ts";
import { errorMessage, keepsFailing, retryWhile } from "./retry.ts";
import { randomUUID } from "node:crypto";
import { createConditionalObject } from "@noesis/domain";
import {
  Container,
  isKeyRelease,
  matchesKey,
  ProcessTerminal,
  type Terminal,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { tuiActionForAgentEvent } from "./agent-event.ts";
import { runSlashCommand, steerFeedback } from "./commands.ts";
import { routeSubmission } from "./submission-routing.ts";
import { createEscapeRouting } from "./escape-routing.ts";
import { createExclusiveCommandBarrier, type ExclusiveCommandBarrier } from "./exclusive-command-barrier.ts";
import { createExternalEditorAction, createFileEditor } from "./external-editor-action.ts";
import { createComposer, createComposerSlot } from "./composer.ts";
import { createAttachmentPreview } from "./attachment-preview.ts";
import { readAttachmentPath, readClipboardAttachment } from "./attachment-input.ts";
import { learningDiagnosticNotice, reconcileSettledTurnPresentation } from "./learning-presentation.ts";
import { boundedInspectorText, TUI_TIMINGS, type ShutdownSettlement } from "./lifecycle-utils.ts";
import { createTuiInspectorOrchestration } from "./inspector-orchestration.ts";
import { createContextInspector } from "./context-inspector.ts";
import { createTuiLearningOrchestration } from "./learning.ts";
import { oneLine, unattendedNotices, waitingActionsNotice } from "./triggers.ts";
import { createTuiInteractionOrchestration } from "./interaction-orchestration.ts";
import { createTuiMcpOrchestration } from "./mcp.ts";
import { createOptimisticPromptEcho } from "./optimistic-prompt.ts";
import {
  createHeaderView,
  createAttentionView,
  createHelpView,
  createInputLabelView,
  createNoesisView,
  createQueuedInputsView,
  createStatusView,
  createSubagentsView,
} from "./rendering.ts";
import { createSafeEditor, createSelectTheme, enrichEditorSkills } from "./safe-editor.ts";
import { createServerLink, wasUnanswered } from "./server-link.ts";
import { createTuiSelectionOrchestration } from "./selection-orchestration.ts";
import { resolveTuiSessionRequest, resumableTrail, type TuiStartOptions } from "./session-picker.ts";
import {
  executionForInteractionPhase,
  initialTuiState,
  interactionViewFromSnapshot,
  type NoesisTuiAction,
} from "./state.ts";
import type { ActiveTurnToken } from "./stream-delta-buffer.ts";
import { detectTrueColor, safeTerminalText, shouldUseColor } from "./theme.ts";
import { createNotificationExpiry } from "./notification-expiry.ts";
import { pickStartupNote } from "./startup-note.ts";
import { createTuiSubAgentOrchestration } from "./subagent-orchestration.ts";
import { createTranscriptInputHandler } from "./transcript-input.ts";
import { createTuiStreamBuffers } from "./turn-stream-buffers.ts";
import { startWorkingAnimation } from "./working-animation.ts";
export * from "./public-surface.ts";
type SubmitCommand = Extract<InteractionCommand, { type: "submit" }>;
const isSameMessage = (left: SubmitCommand, right: SubmitCommand): boolean =>
  left.text === right.text &&
  (left.attachments?.length ?? 0) === (right.attachments?.length ?? 0) &&
  (left.attachments ?? []).every((attachment, index) => attachment === right.attachments?.[index]);
/** Commands that only show another session. */
const LEAVING_COMMANDS: ReadonlySet<string> = new Set(["back", "resume", "triggers"]);
const stopVisibleInteraction = (turnId?: string): InteractionCommand =>
  turnId ? { type: "interrupt", turnId } : { type: "pause-queue" };
export async function startNoesisTui(
  runtime: NoesisClientPort,
  options: TuiStartOptions = {},
  terminal: Terminal = new ProcessTerminal(),
  waitForClosingFeedback: () => Promise<void> = () =>
    new Promise((resolve) => setTimeout(resolve, TUI_TIMINGS.closingFeedbackMs)),
): Promise<void> {
  const session = await resolveTuiSessionRequest(runtime, options.session, options.directory);
  const tui = new TuiMainScreen(terminal);
  tui.setClearOnShrink(false);
  const root = new Container();
  const requestedProvider = options.provider ?? runtime.handshake.agentDefaults.provider;
  const requestedReasoning = options.thinkingLevel ?? runtime.handshake.agentDefaults.thinkingLevel;
  const colorEnabled =
    terminal instanceof ProcessTerminal && shouldUseColor(process.env) && process.stdout.hasColors();
  const selectTheme = createSelectTheme(colorEnabled);
  const view = createNoesisView(
    initialTuiState(runtime.handshake.agentName, {
      provider: requestedProvider,
      model: options.model ?? runtime.handshake.agentDefaults.model,
      reasoningLevel: requestedReasoning,
      colorEnabled,
    }),
    () => terminal.rows,
  );
  const editor = createSafeEditor(tui, colorEnabled, selectTheme, () => terminal.rows, [], {
    listModelRoutes: runtime.listModelRoutes,
    currentRoute: () => view.state,
  });
  const reportFailure = (cause: unknown): void => {
    view.dispatch({
      type: "failed",
      error: safeTerminalText(cause instanceof Error ? cause.message : String(cause)),
    });
    tui.requestRender();
  };
  /** Transient feedback about the user's last action belongs above the composer, not in the transcript. */
  const notify = (text: string): void => {
    view.dispatch({ type: "notification-shown", text: safeTerminalText(text), tone: "attention" });
    tui.requestRender();
  };
  /** For work that goes on trying by itself: while there is no server, the status line says so. */
  const notifyWhileServed = (text: string): void => {
    if (!serverLink.isGone()) notify(text);
  };
  const serverLink = createServerLink({
    server: options.server,
    show: (text) => {
      view.dispatch(text === undefined ? { type: "server-returned" } : { type: "server-gone", text });
      tui.requestRender();
    },
    attach: async () => {
      const { trailId } = view.state;
      if (phase === "main" && trailId !== undefined) await attachSession(trailId);
    },
    report: notify,
  });
  const notifications = createNotificationExpiry({ view, requestRender: () => tui.requestRender() });
  const reportLearningDiagnostic = (cause: unknown): void => {
    view.dispatch({ type: "system-message", text: learningDiagnosticNotice(cause) });
    tui.requestRender();
  };
  const headerView = createHeaderView(
    colorEnabled,
    () => terminal.rows,
    colorEnabled && detectTrueColor(process.env),
    options.startupNote ?? pickStartupNote(),
    options.updateNotice,
    () => phase !== "stopped" && tui.requestRender(),
  );
  const inspector = createTuiInspectorOrchestration({
    runtime,
    view,
    tui,
    height: () => terminal.rows,
  });
  const optimisticPrompts = createOptimisticPromptEcho(view, () => tui.requestRender());
  const composer = createComposer({
    editor,
    requestRender: () => tui.requestRender(),
    notice: notify,
    readPath: readAttachmentPath,
    readClipboard: (signal) => readClipboardAttachment(signal ? { signal } : {}),
    preview: (attachment) =>
      createAttachmentPreview(attachment, () => tui.requestRender(), terminal instanceof ProcessTerminal),
    canSubmit: () => phase === "main" && !exclusiveCommands?.activeWork(),
    submit: async (text, attachments) => {
      await submitPrompt({ type: "submit", text, attachments });
    },
  });
  const mcp = createTuiMcpOrchestration({
    runtime,
    tui,
    colorEnabled,
    height: () => terminal.rows,
    mutationsEnabled: () => view.state.interaction.phase === "idle",
    openUrl: options.openUrl,
  });
  const contextInspector = createContextInspector({
    runtime,
    tui,
    colorEnabled: view.state.colorEnabled,
    height: () => terminal.rows,
  });
  const learning = createTuiLearningOrchestration({
    runtime,
    tui,
    colorEnabled,
    height: () => terminal.rows,
  });
  const selection = createTuiSelectionOrchestration({
    runtime,
    tui,
    theme: selectTheme,
    colorEnabled,
    height: () => terminal.rows,
    currentTrailId: () => view.state.trailId,
    directory: options.directory,
    openUrl: options.openUrl,
    // Only a terminal on the server's own machine can start it, and only there are its files.
    editFile:
      !options.attached || options.server?.start
        ? createFileEditor({
            tui,
            isActive: () => phase === "main",
            configuredCommand: options.externalEditorCommand,
          })
        : undefined,
  });
  const interactions = createTuiInteractionOrchestration(
    createConditionalObject({
      runtime,
      tui,
      colorEnabled,
      height: () => terminal.rows,
      currentSessionId: () => view.state.trailId,
      authenticateProvider: selection.presentProviderAuthentication,
    } as const)
      .addOptional(options.openUrl ? { openUrl: options.openUrl } : undefined)
      .finish(),
  );
  const statusView = createStatusView(view, () => terminal.rows);
  const subagentsView = createSubagentsView(view, () => terminal.rows);
  const queuedInputsView = createQueuedInputsView(view, () => terminal.rows);
  const inputLabelView = createInputLabelView(view, () => terminal.rows);
  const helpView = createHelpView(view, () => terminal.rows);
  let unattended: UnattendedState = { unread: [] };
  const stopFollowingUnattended = runtime.followUnattended((state) => {
    unattended = state;
    tui.requestRender();
  });
  /** The trigger whose session is visible, and the last visible session that was not a trigger's. */
  let visibleTrigger: string | undefined;
  let ownSessionId: string | undefined;
  const attentionView = createAttentionView(colorEnabled, () => {
    const waiting = interactions.waitingActions();
    const actions = waitingActionsNotice(waiting, view.state.trailId);
    const wayBack = ownSessionId ? "/back returns to your conversation" : "/resume opens another session";
    return [
      ...(visibleTrigger === undefined
        ? []
        : [
            {
              tone: "info" as const,
              text: `This is the session of trigger ${oneLine(visibleTrigger)} · ${wayBack}`,
            },
          ]),
      ...(actions === undefined ? [] : [{ tone: "attention" as const, text: actions }]),
      ...unattendedNotices(unattended, new Set(waiting.map(({ sessionId }) => sessionId))),
    ];
  });
  let phase: "picker" | "main" | "stopped" = session.mode === "pick" ? "picker" : "main";
  let exclusiveCommands: ExclusiveCommandBarrier | undefined;
  let turnGeneration = 0,
    inspectorGeneration = 0;
  let activeTurnToken: ActiveTurnToken | undefined;
  const isCurrentTurn = (token: ActiveTurnToken): boolean =>
    phase === "main" &&
    activeTurnToken === token &&
    token.generation === turnGeneration &&
    view.state.trailId === token.trailId;
  const streams = createTuiStreamBuffers<ActiveTurnToken>({
    isCurrent: isCurrentTurn,
    timeline: () => view.state.timeline,
    publishAssistant: (text) => {
      view.dispatch({ type: "stream-delta", text });
      tui.requestRender();
    },
    publishReasoning: (text) => {
      view.dispatch({ type: "reasoning-delta", text });
      tui.requestRender();
    },
  });
  const streamDeltas = streams.assistant,
    reasoningDeltas = streams.reasoning;
  let removeExitInputListener = (): void => undefined;
  let removeSubAgentListener = (): void => undefined;
  let stopFollowing = (): void => undefined;
  /** The deltas of the message being written. The whole message arrives after them. */
  let streamedText = "",
    streamedReasoning = "";
  const resetStreamed = (): void => {
    streamedText = "";
    streamedReasoning = "";
  };
  /** The session whose events are arriving. A selected session has none until it has been read. */
  let followedSessionId: string | undefined;
  /** The session whose project's agents and skills are shown. */
  let enteredSessionId: string | undefined;
  let terminalStopped = false;
  let shutdownPromise: Promise<void> | undefined;
  const stopWorkingAnimation = startWorkingAnimation(
    // Closing outlives the main phase: the farewell glyph keeps breathing until the terminal stops.
    () =>
      (phase === "main" || view.state.execution === "closing") &&
      view.state.execution !== "idle" &&
      view.state.execution !== "error",
    () => {
      view.dispatch({ type: "animation-tick" });
      tui.requestRender();
    },
  );
  let resolveShutdown: (() => void) | undefined;
  let rejectShutdown: ((cause: unknown) => void) | undefined;
  const shutdownCompleted = new Promise<void>((resolve, reject) => {
    resolveShutdown = resolve;
    rejectShutdown = reject;
  });
  const discardEmptySession = async (trailId: string): Promise<void> => {
    const discarded = runtime.discardTrailIfEmpty(trailId);
    if (!options.attached) {
      await discarded;
      return;
    }
    // A server that is away or slow must not hold up a quit. It discards the session when it stops.
    await Promise.race([
      discarded.catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, TUI_TIMINGS.detachGraceMs)),
    ]);
  };
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    const visibleTurnId = view.state.interaction.active?.turnId;
    const trailId = view.state.trailId;
    const exclusiveCommand = exclusiveCommands?.activeWork();
    const abortAndSettle =
      !options.attached && trailId && view.state.interaction.phase !== "idle"
        ? Promise.resolve()
            .then(async () => await runtime.interact(trailId, stopVisibleInteraction(visibleTurnId)))
            .then<ShutdownSettlement, ShutdownSettlement>(
              () => ({ status: "settled" }),
              (cause: unknown) => ({ status: "rejected", error: cause }),
            )
        : undefined;
    shutdownPromise = (async () => {
      phase = "stopped";
      turnGeneration += 1;
      inspectorGeneration += 1;
      activeTurnToken = undefined;
      inspector.hideOverlay();
      subAgents.hideOverlay();
      optimisticPrompts.clear();
      view.dispatch({ type: "execution-changed", execution: "closing" });
      composer.dispose();
      editor.disableSubmit = true;
      editor.onSubmit = (): void => undefined;
      removeExitInputListener();
      removeSubAgentListener();
      stopFollowing();
      stopFollowingUnattended();
      serverLink.dispose();
      notifications.dispose();
      tui.requestRender();
      await waitForClosingFeedback();
      const shutdownFailures: unknown[] = [];
      const attemptCleanup = async (cleanup: () => void | Promise<void>): Promise<void> => {
        try {
          await cleanup();
        } catch (error) {
          shutdownFailures.push(error);
        }
      };
      try {
        await attemptCleanup(() => interactions.dispose());
        await attemptCleanup(() => selection.dispose());
        await attemptCleanup(() => learning.dispose());
        await attemptCleanup(() => contextInspector.dispose());
        await attemptCleanup(() => mcp.dispose());
        streamDeltas.clear();
        reasoningDeltas.clear();
        if (abortAndSettle) {
          let graceTimer: NodeJS.Timeout | undefined;
          const settlement = await Promise.race<ShutdownSettlement>([
            abortAndSettle,
            new Promise<ShutdownSettlement>((resolve) => {
              graceTimer = setTimeout(() => resolve({ status: "timed-out" }), TUI_TIMINGS.shutdownGraceMs);
              graceTimer.unref();
            }),
          ]);
          if (graceTimer) clearTimeout(graceTimer);
          if (settlement.status === "rejected") shutdownFailures.push(settlement.error);
          if (settlement.status === "timed-out") void abortAndSettle;
        }
        // An attached server finishes the command by itself and goes on with the queue after it.
        if (exclusiveCommand && !options.attached) await attemptCleanup(() => exclusiveCommand);
        if (shutdownFailures.length === 0 && trailId) await discardEmptySession(trailId);
      } catch (error) {
        shutdownFailures.push(error);
      } finally {
        await attemptCleanup(() => options.onShutdown?.());
        try {
          await attemptCleanup(() => terminal.drainInput(1000));
        } finally {
          stopWorkingAnimation();
          if (!terminalStopped) {
            terminalStopped = true;
            await attemptCleanup(() => tui.stop());
          }
        }
      }
      if (shutdownFailures.length === 1) throw shutdownFailures[0];
      if (shutdownFailures.length > 1) throw new AggregateError(shutdownFailures, "Session cleanup failed");
    })();
    shutdownPromise.then(resolveShutdown, rejectShutdown);
    return shutdownPromise;
  };
  const subAgents = createTuiSubAgentOrchestration({
    runtime,
    view,
    tui,
    height: () => terminal.rows,
    attached: options.attached ?? false,
    notify: notifyWhileServed,
    reportFailure,
  });
  removeSubAgentListener = subAgents.dispose;
  const handleTranscriptKey = createTranscriptInputHandler({
    tui,
    view,
    inspectorMaxScroll: inspector.maxScroll,
    agentViewBounds: subAgents.bounds,
    openRunInspector: inspector.openRun,
    openAgent: subAgents.open,
    closeAgent: subAgents.back,
    cycleAgent: subAgents.cycle,
    closeRunInspector: inspector.close,
  });
  const navigationOwnsInput = (): boolean =>
    Boolean(
      view.state.actionCursor || view.state.subAgentCursor || view.state.inspector || view.state.agentView,
    );
  const applyInteractionSnapshot = (snapshot: InteractionSnapshot): void => {
    if (view.state.trailId !== snapshot.sessionId) return;
    view.dispatch({
      type: "interaction-changed",
      interaction: interactionViewFromSnapshot(snapshot),
    });
    const execution =
      snapshot.phase === "idle" && optimisticPrompts.hasPending()
        ? undefined
        : executionForInteractionPhase(view.state.execution, snapshot.phase);
    if (execution) view.dispatch({ type: "execution-changed", execution });
    tui.requestRender(snapshot.phase === "interrupting");
  };
  /** Counts the elapsed time from the start of the turn, not from when this terminal saw it. */
  const syncTurnClock = (): void => {
    const startedAt = view.state.interaction.active?.startedAt;
    if (startedAt !== undefined)
      view.dispatch({ type: "turn-clock-synced", elapsedMs: Date.now() - Date.parse(startedAt) });
  };
  const reconcileSettledTurn = (
    trailId: string,
    turnId: string,
    generation: number,
    outcome: "completed" | "aborted" | "failed",
  ): void => {
    reconcileSettledTurnPresentation(
      runtime,
      { trailId, turnId, outcome, contextUsage: view.state.contextUsage },
      {
        isTrailCurrent: () => phase === "main" && view.state.trailId === trailId,
        canApplySettledState: () => turnGeneration === generation && !activeTurnToken,
        dispatch: (action) => view.dispatch(action),
        requestRender: () => tui.requestRender(),
        reportDiagnostic: reportLearningDiagnostic,
        reportFailure,
        rememberLearningFocus: (recordId) => learning.rememberFocus(recordId),
      },
    );
  };
  const onInteractionEvent = (interactionEvent: TurnInteractionEvent): void => {
    if (phase !== "main") return;
    if (interactionEvent.type === "state") {
      applyInteractionSnapshot(interactionEvent.snapshot);
      return;
    }
    if (interactionEvent.sessionId !== view.state.trailId) return;
    if (interactionEvent.type === "interaction-failed") {
      optimisticPrompts.rejectForTrail(interactionEvent.sessionId);
      reportFailure(interactionEvent.error);
      return;
    }
    if (interactionEvent.type === "turn-started") {
      turnGeneration += 1;
      const token: ActiveTurnToken = {
        generation: turnGeneration,
        trailId: interactionEvent.sessionId,
        turnId: interactionEvent.turnId,
      };
      activeTurnToken = token;
      resetStreamed();
      const { origin } = interactionEvent;
      if (origin) {
        view.dispatch({ type: "input-delivered", origin, text: interactionEvent.text });
        tui.requestRender();
        return;
      }
      const echoed = optimisticPrompts.admit(
        interactionEvent.sessionId,
        interactionEvent.text,
        interactionEvent.turnId,
        interactionEvent.attachments,
      );
      if (!echoed) {
        view.dispatch(
          tuiUserInputAction("prompt-submitted", interactionEvent.text, interactionEvent.attachments),
        );
        // It may have started long before this terminal came.
        syncTurnClock();
      }
      tui.requestRender();
      return;
    }
    if (interactionEvent.type === "steer-delivered") {
      if (activeTurnToken) {
        reasoningDeltas.flush(activeTurnToken);
        streamDeltas.flush(activeTurnToken);
      }
      view.dispatch(
        tuiUserInputAction("steer-delivered", interactionEvent.text, interactionEvent.attachments),
      );
      tui.requestRender();
      return;
    }
    if (interactionEvent.type === "reminder-delivered") {
      view.dispatch({ type: "input-delivered", origin: "collaboration", text: interactionEvent.text });
      tui.requestRender();
      return;
    }
    if (interactionEvent.type === "turn-settled") {
      const token = activeTurnToken;
      if (token?.turnId === interactionEvent.turnId) {
        reasoningDeltas.flush(token);
        streamDeltas.flush(token);
        activeTurnToken = undefined;
      }
      if (interactionEvent.outcome === "aborted") {
        view.dispatch({ type: "turn-aborted" });
      } else if (interactionEvent.outcome === "failed") {
        reportFailure(interactionEvent.error ?? "Turn failed.");
      }
      reconcileSettledTurn(
        interactionEvent.sessionId,
        interactionEvent.turnId,
        token?.generation ?? turnGeneration,
        interactionEvent.outcome,
      );
      tui.requestRender();
      return;
    }
    const token = activeTurnToken;
    if (!token || token.turnId !== interactionEvent.turnId || !isCurrentTurn(token)) return;
    const event = interactionEvent.event;
    if (event.type === "reasoning-delta") {
      streamDeltas.flush(token);
      streamedReasoning += event.text;
      reasoningDeltas.queue(token, event.text);
      return;
    }
    if (event.type === "delta") {
      reasoningDeltas.flush(token);
      streamedText += event.text;
      streamDeltas.queue(token, event.text);
      return;
    }
    reasoningDeltas.flush(token);
    streamDeltas.flush(token);
    if (event.type === "assistant-message" || event.type === "reasoning-message") {
      // Deltas are never replayed. A client that joined or reconnected during the message saw only
      // some of them, or none, and takes the rest from here.
      const isText = event.type === "assistant-message";
      const streamed = isText ? streamedText : streamedReasoning;
      if (isText) streamedText = "";
      else streamedReasoning = "";
      if (!streamed) {
        const { timeline } = view.state;
        const last = timeline[lastContentEntryIndex(timeline)];
        const continues = isText
          ? last?.kind === "message" && last.role === "assistant"
          : last?.kind === "reasoning";
        view.dispatch({
          type: isText ? "stream-delta" : "reasoning-delta",
          text: continues ? `\n\n${event.text}` : event.text,
        });
      } else if (!isText) view.dispatch({ type: "reasoning-reconciled", text: event.text });
      else if (!streamed.endsWith(event.text))
        view.dispatch({ type: "stream-completed", text: event.text, streamed });
      tui.requestRender();
      return;
    }
    const action = tuiActionForAgentEvent(event);
    if (action) view.dispatch(action);
    tui.requestRender();
  };
  const stopFollowingSession = (): void => {
    stopFollowing();
    stopFollowing = () => undefined;
    followedSessionId = undefined;
  };
  /**
   * Shows a session as it was read, then everything that happened since. Only the visible session's
   * events are shown, so the TUI follows one session at a time.
   */
  const showSession = (session: SessionView): void => {
    const sessionId = session.trail.trailId;
    visibleTrigger = session.trail.trigger?.name;
    if (visibleTrigger === undefined) ownSessionId = sessionId;
    stopFollowingSession();
    resetStreamed();
    activeTurnToken = undefined;
    streamDeltas.clear();
    reasoningDeltas.clear();
    optimisticPrompts.clear();
    view.dispatch({ type: "transcript-hydrated", trailId: sessionId, transcript: session.transcript });
    applyInteractionSnapshot(session.interaction);
    syncTurnClock();
    followedSessionId = sessionId;
    if (enteredSessionId !== sessionId) {
      enteredSessionId = sessionId;
      subAgents.follow(sessionId);
      enrichEditorSkills(
        editor,
        async () => await runtime.listSkills(sessionId),
        () => phase !== "stopped" && view.state.trailId === sessionId,
      );
    }
    stopFollowing = runtime.followSession(
      sessionId,
      (frame) => {
        if (frame.type === "event") {
          onInteractionEvent(frame.event);
          return;
        }
        followedSessionId = undefined;
        if (phase !== "main" || view.state.trailId !== sessionId) return;
        if (frame.type === "ended" && frame.reason === "deleted") {
          void replaceSession(sessionId);
          return;
        }
        if (frame.type === "ended") notifyWhileServed("Noesis stopped.");
        // A server that stopped may start again.
        if (frame.type === "reset" || options.attached) void attachSession(sessionId);
      },
      session.sequence,
    );
  };
  const startSession = async (): Promise<TrailState> =>
    await runtime.startTrail(
      createConditionalObject({
        title: "Noesis session",
        provider: requestedProvider,
        model: options.model ?? runtime.handshake.agentDefaults.model,
        thinkingLevel: requestedReasoning,
      })
        .addOptional(options.directory ? { directory: options.directory } : undefined)
        .finish(),
    );
  /** The session the user left for a trigger's. An empty one was discarded, and a new one takes its place. */
  const reopenOwnSession = async (): Promise<TrailState | undefined> => {
    if (ownSessionId === undefined) return undefined;
    try {
      return await runtime.resumeTrail(ownSessionId);
    } catch (cause) {
      if (!hasErrorCode(cause, "not-found")) throw cause;
      return await startSession();
    }
  };
  /**
   * Opens a new session in place of one that no longer exists: another client deleted it, or it was
   * still empty when the server stopped. The draft in the composer stays.
   */
  const replaceSession = async (goneSessionId: string): Promise<void> => {
    const isWanted = (): boolean => phase === "main" && view.state.trailId === goneSessionId;
    try {
      const trail = await retryWhile(isWanted, startSession, (cause, failures) => {
        if (keepsFailing(failures)) notifyWhileServed(`Can't start a new session. ${errorMessage(cause)}`);
      });
      if (!trail) return;
      if (!isWanted()) {
        await runtime.discardTrailIfEmpty(trail.trailId);
        return;
      }
      inspectorGeneration += 1;
      view.dispatch({ type: "trail-selected", trail });
      await attachSession(trail.trailId);
      notify("The last session no longer exists, so this is a new one.");
    } catch (cause) {
      reportFailure(cause);
    }
  };
  /**
   * Follows the selected session in place of the last one. Resolves after the first try: a read that
   * fails is tried again in the background, and until one succeeds replies carry the session's state.
   */
  const attachSession = async (sessionId: string): Promise<void> => {
    if (followedSessionId !== sessionId) stopFollowingSession();
    const firstTry = Promise.withResolvers<void>();
    void retryWhile(
      () => phase === "main" && view.state.trailId === sessionId && followedSessionId !== sessionId,
      async () => await runtime.readSession(sessionId),
      (cause, failures) => {
        firstTry.resolve();
        if (keepsFailing(failures)) notifyWhileServed(`This session isn't updating. ${errorMessage(cause)}`);
      },
    )
      .then((session) => {
        if (session && phase === "main" && view.state.trailId === sessionId && !followedSessionId)
          showSession(session);
      })
      .catch(async (cause: unknown) => {
        if (hasErrorCode(cause, "not-found")) await replaceSession(sessionId);
        else reportFailure(cause);
      })
      .finally(firstTry.resolve);
    await firstTry.promise;
  };
  const interactWithSession = async (
    trailId: string,
    command: InteractionCommand,
  ): Promise<InteractionDispatchResult> => {
    // The session owns its reasoning level; the runtime reads it when the turn starts.
    const result = await runtime.interact(trailId, command);
    // A followed session sends this state as an event, and a reply can arrive after newer events.
    if (followedSessionId !== trailId) applyInteractionSnapshot(result.snapshot);
    return result;
  };
  const interact = async (command: InteractionCommand): Promise<InteractionDispatchResult> => {
    const trailId = view.state.trailId;
    if (!trailId) throw new Error("No active session is available for this interaction.");
    return await interactWithSession(trailId, command);
  };
  const sendAgain = async (trailId: string, command: InteractionCommand): Promise<void> => {
    try {
      await interactWithSession(trailId, command);
    } catch (cause) {
      // An empty session ends with its server, and then another one has taken its place.
      const current = view.state.trailId;
      if (!hasErrorCode(cause, "not-found") || !current || current === trailId) throw cause;
      await interactWithSession(current, command);
    }
  };
  /** The message whose sending failed. It may have arrived, so sending it again has to count once. */
  let unsent: { readonly trailId: string; readonly command: SubmitCommand } | undefined;
  /**
   * Sends what the user wrote. It goes out under one id, so when the server went away before it
   * answered, the same message can go to the next server without the risk that it runs twice.
   */
  const submitPrompt = async (prompt: SubmitCommand): Promise<void> => {
    // Waiting only when there is something to wait for: a quit right behind a message must not overtake it.
    const waiting = serverLink.ready();
    if (waiting) await waiting;
    const trailId = view.state.trailId;
    if (!trailId) throw new Error("No active session is available for this interaction.");
    const command =
      unsent?.trailId === trailId && isSameMessage(unsent.command, prompt)
        ? unsent.command
        : { ...prompt, intentId: `client:${randomUUID()}` };
    const optimisticId = optimisticPrompts.echoIfIdle(
      view.state.interaction,
      trailId,
      command.text,
      command.attachments,
    );
    try {
      await interactWithSession(trailId, command).catch(async (cause: unknown) => {
        if (!wasUnanswered(cause) || !serverLink.canStart()) throw cause;
        await serverLink.ready();
        await sendAgain(trailId, command);
      });
      unsent = undefined;
    } catch (error) {
      unsent = { trailId, command };
      if (optimisticId) optimisticPrompts.reject(optimisticId);
      throw error;
    }
  };
  exclusiveCommands = createExclusiveCommandBarrier({
    currentSessionId: () => view.state.trailId,
    canDeliver: () => phase === "main",
    interact: interactWithSession,
    holdQueue: runtime.holdQueue,
    onPromptFailure: reportFailure,
    discardSessionIfEmpty: runtime.discardTrailIfEmpty,
  });
  const interruptActiveTurn = async (): Promise<InteractionDispatchResult> => {
    const visibleTurnId = view.state.interaction.active?.turnId;
    if (view.state.interaction.phase !== "idle") {
      view.dispatch({ type: "execution-changed", execution: "aborting" });
      tui.requestRender(true);
      await new Promise<void>((resolve) => setTimeout(resolve, TUI_TIMINGS.interruptFeedbackMs));
    }
    return interact(stopVisibleInteraction(visibleTurnId));
  };
  const escapeRouting = createEscapeRouting({
    view,
    isMainPhase: () => phase === "main",
    armWindowMs: TUI_TIMINGS.escInterruptArmMs,
    closeRunInspector: inspector.close,
    interruptActiveTurn: () => void interruptActiveTurn().catch(reportFailure),
    requestRender: () => tui.requestRender(),
  });
  editor.createStandaloneEscapeHandler = escapeRouting.createStandaloneEscapeHandler;
  const restoreNewestQueuedInput = (): void => {
    if (!composer.canRestore()) return;
    void interact({ type: "restore-newest" }).then((result) => {
      if (result.effect !== "restored") return;
      composer.restore(result.restoredAttachments ?? []);
      const draft = editor.getText();
      if (result.restoredText)
        editor.setText(draft ? `${draft}\n${result.restoredText}` : result.restoredText);
      tui.requestRender();
    }, reportFailure);
  };
  const openExternalEditor = createExternalEditorAction({
    editor,
    tui,
    isActive: () => phase === "main",
    configuredCommand: options.externalEditorCommand,
    notice: notify,
  });
  removeExitInputListener = tui.addInputListener((data) => {
    // Pi filters Kitty key releases before focused components, but global listeners run first.
    // Consume releases here so transcript commands observe the same press-only key stream.
    if (isKeyRelease(data)) return { consume: true };
    if (phase !== "main") {
      if (matchesKey(data, "ctrl+c")) {
        selection.dispose();
        void shutdown();
        return { consume: true };
      }
      return undefined;
    }
    escapeRouting.observeInput(data);
    notifications.observeInput(data);
    if (
      interactions.ownsKeyboardFocus() ||
      mcp.ownsKeyboardFocus() ||
      learning.ownsKeyboardFocus() ||
      contextInspector.ownsKeyboardFocus() ||
      selection.ownsKeyboardFocus()
    ) {
      if (matchesKey(data, "ctrl+c")) {
        void shutdown();
        return { consume: true };
      }
      return undefined;
    }
    if (matchesKey(data, "ctrl+r")) {
      if (!interactions.reviewAction()) notify("No action waits for your approval.");
      return { consume: true };
    }
    // Navigation owns every byte; bypassing the editor preserves its draft and paste parser.
    if (navigationOwnsInput()) {
      if (matchesKey(data, "ctrl+c")) {
        void shutdown();
        return { consume: true };
      }
      handleTranscriptKey(data);
      return { consume: true };
    }
    if (editor.capturePotentialPasteInput(data)) return { consume: true };
    if (!editor.acceptsUnbracketedCommandInput()) return undefined;
    if (matchesKey(data, "ctrl+c")) {
      void shutdown();
      return { consume: true };
    }
    if (handleTranscriptKey(data)) return { consume: true };
    if (composer.handleKey(data)) return { consume: true };
    if (matchesKey(data, "ctrl+g")) {
      openExternalEditor();
      return { consume: true };
    }
    if (matchesKey(data, "alt+up")) {
      restoreNewestQueuedInput();
      return { consume: true };
    }
    if (data.endsWith("\n") && `${editor.getText()}${data}` === "/quit\n") {
      void shutdown();
      return { consume: true };
    }
    return undefined;
  });
  /** Keeps what was typed while there is no server, and goes on with it once there is one. */
  const submitWhenServed = (text: string): void => {
    notify("Your message goes out when Noesis is back.");
    void Promise.resolve(serverLink.ready()).then(
      () => {
        if (phase === "main") submitText(text);
      },
      (cause: unknown) => {
        if (phase !== "main") return;
        const draft = editor.getText();
        editor.setText(draft ? `${text}\n${draft}` : text);
        notify(`Not sent; your draft is kept. ${errorMessage(cause)}`);
      },
    );
  };
  editor.onSubmit = (text) => {
    if (composer.handleSubmission(text)) return;
    if (serverLink.isGone() && serverLink.canStart() && text.trim() && text.trim() !== "/quit")
      submitWhenServed(text);
    else submitText(text);
  };
  const submitText = (text: string): void => {
    const submittedTrailId = view.state.trailId;
    let ownedTrailId = submittedTrailId;
    const normalizedInput = text.trim();
    if (!submittedTrailId || !normalizedInput) return;
    const route = routeSubmission(text);
    if (route.kind === "control" && route.name === "quit") {
      void shutdown();
      return;
    }
    const routed = exclusiveCommands?.routeSubmission(text) ?? "idle";
    if (routed !== "idle") {
      if (routed === "blocked") {
        notify("Another command is running. Try again when it finishes.");
      }
      return;
    }
    let submittedInspectorGeneration = inspectorGeneration;
    const isCurrentSubmission = (): boolean =>
      phase === "main" &&
      inspectorGeneration === submittedInspectorGeneration &&
      view.state.trailId === ownedTrailId;
    const publishInspector = (message: string): void => {
      if (!isCurrentSubmission()) return;
      view.dispatch({
        type: "system-message",
        text: boundedInspectorText(message),
      });
      tui.requestRender();
    };
    const exclusiveScope = route.kind === "exclusive" ? route.scope : undefined;
    const performSubmission = async (): Promise<void> => {
      if (route.kind === "control" && route.name === "abort") {
        const result = await interruptActiveTurn();
        if (result.effect === "idle") notify("No turn is active.");
        tui.requestRender();
        return;
      }
      if (route.kind === "control" && route.name === "steer") {
        const steeringText = normalizedInput.slice("/steer".length).trim();
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        const result = await interact(
          createConditionalObject({
            type: "steer",
          } as const)
            .addOptional(steeringText ? { text: steeringText } : undefined)
            .finish(),
        );
        const feedback = steerFeedback(result, Boolean(steeringText));
        // An unconfirmed steer is held for inspection, which the transcript must record.
        if (feedback && result.effect === "unresolved")
          view.dispatch({ type: "system-message", text: feedback });
        else if (feedback) notify(feedback);
        if (result.restoredText) editor.setText(result.restoredText);
        composer.restore(result.restoredAttachments ?? []);
        tui.requestRender();
        return;
      }
      if (normalizedInput === "/queue resume") {
        const result = await interact({ type: "resume-queue" });
        if (result.effect === "idle") notify("The queue isn't paused.");
        tui.requestRender();
        return;
      }
      if (route.kind === "control" && route.name === "queue") {
        notify("Use /queue resume.");
        tui.requestRender();
        return;
      }
      // A trigger's turn goes on without this terminal, so its session can be left at any time.
      const onlyLeaves =
        visibleTrigger !== undefined && LEAVING_COMMANDS.has(route.kind === "exclusive" ? route.name : "");
      if (view.state.interaction.phase !== "idle" && route.kind === "exclusive" && !onlyLeaves) {
        notify("Finish or stop the turn (esc) before changing sessions.");
        return;
      }
      let handled = false;
      if (route.kind === "local" || route.kind === "exclusive") {
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        const commandWork = runSlashCommand(
          normalizedInput,
          createConditionalObject({
            runtime,
            trailId: submittedTrailId,
            publishInspector,
            prepareTrailSelection: async (trailId: string) =>
              await exclusiveCommands?.prepareDestination(trailId),
            dispatch: (action: NoesisTuiAction) => {
              if (!isCurrentSubmission()) return;
              view.dispatch(action);
              if (action.type === "trail-selected") {
                ownedTrailId = action.trail.trailId;
                // Only a session selection or shutdown invalidates pending local feedback.
                inspectorGeneration += 1;
                submittedInspectorGeneration = inspectorGeneration;
              }
            },
            requestRender: () => {
              if (isCurrentSubmission()) tui.requestRender();
            },
            openMcpManager: () => mcp.openManager(submittedTrailId),
            openContextInspector: () => contextInspector.open(submittedTrailId),
            openLearningAudit: (activeOnly?: boolean) => learning.open(submittedTrailId, activeOnly),
            selectRoute: selection.selectRoute,
            selectProvider: selection.selectProvider,
            ensureProviderAuthenticated: selection.ensureProviderAuthenticated,
            selectSession: selection.selectSession,
            openTriggers: selection.openTriggers,
            reopenOwnSession,
          } as const)
            .addOptional(options.version ? { version: options.version } : undefined)
            .finish(),
        );
        handled = await commandWork;
      }
      if (handled) {
        const selectedTrailId = ownedTrailId;
        if (selectedTrailId && selectedTrailId !== submittedTrailId) await attachSession(selectedTrailId);
        return;
      }
      if (route.kind !== "prompt") {
        publishInspector("That command isn't available here.");
        return;
      }
      await submitPrompt({ type: "submit", text });
    };
    const reportSubmissionFailure = (cause: unknown): void => {
      if (isCurrentSubmission()) {
        if (!editor.getText()) editor.setText(text);
        reportFailure(cause);
      }
    };
    if (exclusiveScope)
      exclusiveCommands?.start({
        sourceSessionId: submittedTrailId,
        scope: exclusiveScope,
        execute: performSubmission,
        onCommandFailure: reportSubmissionFailure,
      });
    else void performSubmission().catch(reportSubmissionFailure);
  };
  const editorSlot = createComposerSlot(editor, composer, {
    hidden: navigationOwnsInput,
    showPreviews: () => terminal.rows >= 12,
  });
  tui.addChild(root);
  const mountMain = (session: SessionView): void => {
    phase = "main";
    inspector.hideOverlay();
    subAgents.hideOverlay();
    view.dispatch({ type: "trail-selected", trail: session.trail });
    showSession(session);
    root.clear();
    root.addChild(headerView);
    root.addChild(view);
    root.addChild(subagentsView);
    root.addChild(queuedInputsView);
    root.addChild(attentionView);
    root.addChild(inputLabelView);
    root.addChild(editorSlot);
    root.addChild(statusView);
    root.addChild(helpView);
    tui.setFocus(editor);
    tui.requestRender();
  };
  try {
    if (session.mode === "pick") {
      const trailId = await selection.selectSession({ startTui: true });
      if (!trailId) {
        await shutdown();
        await shutdownCompleted;
        return;
      }
      try {
        const trail = await resumableTrail(runtime, trailId);
        mountMain(await runtime.readSession(trail.trailId));
      } catch (error) {
        await shutdown();
        throw error;
      }
    } else {
      const trail =
        session.mode === "resume" ? await resumableTrail(runtime, session.trailId) : await startSession();
      mountMain(await runtime.readSession(trail.trailId));
      tui.start();
    }
  } catch (error) {
    stopFollowingUnattended();
    interactions.dispose();
    selection.dispose();
    learning.dispose();
    notifications.dispose();
    subAgents.dispose();
    await mcp.dispose();
    throw error;
  }
  await shutdownCompleted;
}
