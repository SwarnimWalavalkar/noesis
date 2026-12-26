import type { NoesisClientPort } from "@noesis/protocol";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { createConditionalObject } from "@noesis/domain";
import type { SubAgentInspection, SubAgentRuntimeEvent } from "@noesis/agent-types";
import { errorMessage, keepsFailing, retryWhile } from "./retry.ts";
import { createAgentViewOverlay } from "./agent-view.ts";
import type { NoesisView } from "./rendering.ts";
import { isActiveSubAgent, siblingAgents, type TuiAgentViewNavigation } from "./state.ts";
import { startWorkingAnimation } from "./working-animation.ts";

/** Say who reported and when the foreground agent will actually see it. */
export function foregroundMessageNotice(
  event: Extract<SubAgentRuntimeEvent, { readonly type: "message" }>,
  state: {
    readonly trailId?: string;
    readonly subAgents: readonly Pick<SubAgentInspection, "agentId" | "name">[];
    readonly interaction: { readonly phase: string; readonly queuePaused: boolean };
  },
): string {
  const name = state.subAgents.find((agent) => agent.agentId === event.agentId)?.name ?? "A subagent";
  const what = event.kind === "completion" ? `${name} finished` : `${name} sent a message`;
  if (event.recipient.id !== state.trailId) return `${what} · reported to the asking session`;
  if (state.interaction.phase !== "idle") return `${what} · Noesis sees it next step`;
  if (state.interaction.queuePaused) return `${what} · Noesis sees it with your next message`;
  return `${what} · Noesis is picking it up`;
}

export interface TuiSubAgentOrchestration {
  /** Shows the agents of the project this session works in, from now on. */
  readonly follow: (sessionId: string) => void;
  /** Opens an agent's transcript; `nested` keeps the current agent as the Esc destination. */
  readonly open: (agentId: string, options?: { readonly nested?: boolean }) => void;
  /** Esc: return to the agent this one was opened from, or to the session. */
  readonly back: () => void;
  /** Left/Right: open the previous or next agent in strip order. */
  readonly cycle: (direction: "previous" | "next") => void;
  readonly bounds: () => { readonly maxScroll: number; readonly documentRows: number };
  readonly hideOverlay: () => void;
  readonly dispose: () => void;
}

export function createTuiSubAgentOrchestration(options: {
  readonly runtime: NoesisClientPort;
  readonly view: NoesisView;
  readonly tui: TUI;
  readonly height: () => number;
  /** The runtime is another program's and can come back after it stops. */
  readonly attached: boolean;
  readonly notify: (text: string) => void;
  readonly reportFailure: (cause: unknown) => void;
}): TuiSubAgentOrchestration {
  const { view, tui } = options;
  let disposed = false;
  let sessionId = "";
  let bounds = { maxScroll: 0, documentRows: 0 };
  // Each parent's position, saved when a nested agent opens from it and restored on return.
  const parentNavigation = new Map<string, TuiAgentViewNavigation>();
  // Reads can overlap when lifecycle events arrive while one is in flight; only the newest applies.
  let hydration = 0;
  let handle: OverlayHandle | undefined;
  const overlay = createAgentViewOverlay(
    () => view.state,
    options.height,
    (next) => {
      bounds = { maxScroll: next.maxScroll, documentRows: next.documentRows };
    },
  );
  const hideOverlay = (): void => {
    handle?.hide();
    handle = undefined;
  };
  const hydrate = async (agentId: string): Promise<void> => {
    const generation = ++hydration;
    const current = (): boolean =>
      !disposed && generation === hydration && view.state.agentView?.agentId === agentId;
    try {
      const [inspection, transcript] = await Promise.all([
        options.runtime.inspectSubAgent(sessionId, agentId),
        options.runtime.getSubAgentTranscript(sessionId, agentId),
      ]);
      if (!current()) return;
      const failure = inspection.tasks.at(-1)?.error;
      view.dispatch(
        createConditionalObject({
          type: "agent-view-hydrated",
          agentId,
          transcript,
          systemPrompt: inspection.systemPrompt,
        } as const)
          .addOptional(failure ? { taskError: failure } : undefined)
          .finish(),
      );
      tui.requestRender();
    } catch (cause) {
      if (current()) options.reportFailure(cause);
    }
  };
  const show = (agentId: string, parents: readonly string[], navigation?: TuiAgentViewNavigation): void => {
    bounds = { maxScroll: 0, documentRows: 0 };
    view.dispatch(
      createConditionalObject({ type: "agent-view-opened", agentId, parents } as const)
        .addOptional(navigation ? { navigation } : undefined)
        .finish(),
    );
    // Non-capturing: the session's input listener routes keys, and the composer keeps its draft.
    handle ??= tui.showOverlay(overlay, { anchor: "top-left", width: "100%", nonCapturing: true });
    tui.requestRender();
    void hydrate(agentId);
  };
  const open: TuiSubAgentOrchestration["open"] = (agentId, openOptions = {}) => {
    const current = view.state.agentView;
    if (current?.agentId === agentId) return;
    const nested = current !== undefined && openOptions.nested === true;
    if (current && nested)
      parentNavigation.set(
        current.agentId,
        createConditionalObject({
          expandedActionIds: current.expandedActionIds,
          scroll: current.scroll,
        } as const)
          .addOptional(current.actionCursor ? { actionCursor: current.actionCursor } : undefined)
          .addOptional(
            current.scrollAnchor === undefined ? undefined : { scrollAnchor: current.scrollAnchor },
          )
          .finish(),
      );
    const parents = current && nested ? [...current.parents, current.agentId] : (current?.parents ?? []);
    show(agentId, parents);
  };
  const back = (): void => {
    const current = view.state.agentView;
    if (!current) return;
    const parent = current.parents.at(-1);
    if (parent) {
      const navigation = parentNavigation.get(parent);
      parentNavigation.delete(parent);
      show(parent, current.parents.slice(0, -1), navigation);
      return;
    }
    parentNavigation.clear();
    view.dispatch({ type: "agent-view-closed" });
    hideOverlay();
    tui.requestRender();
  };
  const cycle = (direction: "previous" | "next"): void => {
    const current = view.state.agentView;
    if (!current) return;
    const siblings = siblingAgents(view.state, current.agentId);
    if (siblings.length < 2) return;
    const index = siblings.findIndex((agent) => agent.agentId === current.agentId);
    const offset = direction === "next" ? 1 : -1;
    const next = siblings[(Math.max(0, index) + offset + siblings.length) % siblings.length];
    if (next) show(next.agentId, current.parents);
  };
  const refresh = async (): Promise<number> => {
    const requestedFor = sessionId;
    const { sequence, agents } = await options.runtime.readSubAgents(requestedFor);
    if (!disposed && sessionId === requestedFor) {
      view.dispatch({ type: "subagents-hydrated", subAgents: agents });
      tui.requestRender();
    }
    return sequence;
  };
  const onEvent = (event: SubAgentRuntimeEvent): void => {
    if (disposed) return;
    if (event.type === "live") {
      view.dispatch({
        type: "subagent-live-event",
        agentId: event.agentId,
        event: event.event,
        at: Date.now(),
      });
      tui.requestRender();
      return;
    }
    if (event.type === "message" && event.status === "accepted" && event.recipient.kind === "foreground")
      view.dispatch({
        type: "notification-shown",
        text: foregroundMessageNotice(event, view.state),
        tone: "info",
      });
    void refresh().catch(options.reportFailure);
    if (view.state.agentView?.agentId === event.agentId) void hydrate(event.agentId);
  };
  let stopFollowing = (): void => undefined;
  const followProject = async (followed: string): Promise<void> => {
    const isCurrent = (): boolean => !disposed && sessionId === followed;
    const sequence = await retryWhile(isCurrent, refresh, (cause, failures) => {
      if (keepsFailing(failures)) options.notify(`Subagents aren't updating. ${errorMessage(cause)}`);
    });
    if (!isCurrent() || sequence === undefined) return;
    stopFollowing = options.runtime.followSubAgents(
      followed,
      (frame) => {
        if (!isCurrent()) return;
        if (frame.type === "event") onEvent(frame.event);
        // A server that stopped may start again.
        else if (frame.type === "reset" || options.attached) start(followed);
      },
      sequence,
    );
  };
  // It ends only for a reason that also ends the session's own follow, which tells the person.
  const start = (followed: string): void => void followProject(followed).catch(() => undefined);
  const follow = (next: string): void => {
    if (next === sessionId) return;
    stopFollowing();
    stopFollowing = () => undefined;
    sessionId = next;
    start(next);
  };
  // Agents keep their own clock: elapsed time and the pulse advance even while the session idles.
  const stopClock = startWorkingAnimation(
    () => !disposed && view.state.subAgents.some(isActiveSubAgent),
    () => {
      view.dispatch({ type: "agents-ticked", now: Date.now() });
      tui.requestRender();
    },
  );
  return Object.freeze({
    follow,
    open,
    back,
    cycle,
    bounds: () => bounds,
    hideOverlay,
    dispose: () => {
      disposed = true;
      stopClock();
      hideOverlay();
      stopFollowing();
    },
  });
}
