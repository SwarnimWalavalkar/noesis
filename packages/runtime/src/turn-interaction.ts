import type {
  InteractionActiveTurn,
  InteractionCommand,
  InteractionDispatchOptions,
  InteractionDispatchResult,
  InteractionPendingIntent,
  InteractionSnapshot,
  TurnInteractionEvent,
} from "@noesis/protocol";
import {
  createConditionalObject,
  ComposerAttachmentsSchema,
  type ComposerAttachment,
  type ComposerDraftAttachment,
} from "@noesis/domain";
import type { AgentRuntimeEvent, AgentSteerResult, AgentThinkingLevel } from "@noesis/agent-types";
import type { UserIntentRecord, UserIntentSource } from "@noesis/workspace";
import type { TurnInputOrigin } from "./turn-settlement.ts";
/** Claimed collaboration reminders that become the input of one woken foreground turn. */
export interface CollaborationTurnInput {
  readonly text: string;
  readonly mailboxMessageIds: readonly string[];
  /** Settle after the turn ends; delivery depends on whether the turn durably recorded its input. */
  readonly settle: () => Promise<void>;
  /** Return the claim unchanged when the turn never started. */
  readonly release: () => Promise<void>;
}
export interface TurnInteractionIntentStore {
  readonly enqueue: (request: {
    readonly intentId: string;
    readonly sessionId: string;
    readonly source?: UserIntentSource;
    readonly text: string;
    readonly attachments?: readonly ComposerAttachment[];
    readonly queuedBehindTurnId?: string;
    readonly createdAt: string;
  }) => Promise<UserIntentRecord>;
  readonly reroutePending: (request: {
    readonly sourceSessionId: string;
    readonly destinationSessionId: string;
    readonly intents: readonly {
      readonly sourceIntentId: string;
      readonly destinationIntentId: string;
    }[];
    readonly reroutedAt: string;
  }) => Promise<readonly UserIntentRecord[]>;
  readonly listPending: (sessionId: string) => Promise<readonly UserIntentRecord[]>;
  readonly listHeld: (sessionId: string) => Promise<readonly UserIntentRecord[]>;
  readonly listDispatching: (sessionId: string) => Promise<readonly UserIntentRecord[]>;
  readonly claimOldestPending: (request: {
    readonly sessionId: string;
    readonly targetTurnId: string;
    readonly claimedAt: string;
    readonly onlyFromClients?: boolean;
  }) => Promise<UserIntentRecord | undefined>;
  readonly promoteNewestPendingToSteer: (request: {
    readonly sessionId: string;
    readonly targetTurnId: string;
    readonly promotedAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly enqueueAndPromoteToSteer: (request: {
    readonly intentId: string;
    readonly sessionId: string;
    readonly text: string;
    readonly attachments?: readonly ComposerAttachment[];
    readonly targetTurnId: string;
    readonly createdAt: string;
    readonly promotedAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly holdExplicitSteer: (request: {
    readonly intentId: string;
    readonly sessionId: string;
    readonly text: string;
    readonly attachments?: readonly ComposerAttachment[];
    readonly targetTurnId: string;
    readonly createdAt: string;
    readonly heldAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly holdNewestPendingToSteer: (request: {
    readonly sessionId: string;
    readonly targetTurnId: string;
    readonly heldAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly activateHeldSteer: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly targetTurnId: string;
    readonly promotedAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly releaseHeldSteer: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly targetTurnId: string;
    readonly releasedAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly withdraw: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly withdrawnAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly markDelivered: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly targetTurnId: string;
    readonly deliveredAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly releaseUnconsumedDispatch: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly releasedAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly withdrawUnconsumedSteerDispatch: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly targetTurnId: string;
    readonly withdrawnAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly markUnresolved: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly targetTurnId: string;
    readonly unresolvedAt: string;
  }) => Promise<UserIntentRecord | undefined>;
  readonly recoverDispatching: (request: {
    readonly sessionId: string;
    readonly continuedTurnId?: string;
    readonly recoveredAt: string;
  }) => Promise<{
    readonly released: number;
    readonly delivered: number;
    readonly unresolved: number;
  }>;
}
export interface TurnInteractionControllerOptions {
  readonly intents: TurnInteractionIntentStore;
  readonly prepareAttachments?: (
    sessionId: string,
    inputs: readonly ComposerDraftAttachment[],
    signal?: AbortSignal,
  ) => Promise<readonly ComposerAttachment[]>;
  readonly createIntentId: () => string;
  readonly createTurnId: () => string;
  readonly now?: () => string;
  readonly schedule?: (task: () => void) => () => void;
  readonly runTurn: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly turnId: string;
    readonly text: string;
    readonly attachments?: readonly ComposerAttachment[];
    readonly origin?: TurnInputOrigin;
    readonly thinkingLevel?: AgentThinkingLevel;
    /** Set when another process started this turn, and when that was. */
    readonly continued?: { readonly startedAt: string };
    readonly onEvent: (event: AgentRuntimeEvent) => void;
    readonly onReady: () => void;
    readonly isInterruptRequested: () => boolean;
  }) => Promise<{
    readonly outcome: "completed" | "aborted";
  }>;
  readonly steer: (
    sessionId: string,
    text: string,
    attachments?: readonly ComposerAttachment[],
  ) => Promise<AgentSteerResult>;
  readonly recordSteerDelivery: (request: {
    readonly sessionId: string;
    readonly intentId: string;
    readonly turnId: string;
    readonly text: string;
    readonly attachments?: readonly ComposerAttachment[];
    readonly timelineSequence: number;
    readonly deliveredAt: string;
  }) => Promise<void>;
  readonly interrupt: (sessionId: string) => Promise<void>;
  /** Receives every event of every session, in order. */
  readonly onEvent?: (event: TurnInteractionEvent) => void;
  /**
   * Asked before a turn takes an item that no client sent. False leaves the item in the queue, and
   * `resume-queue` asks again. What was taken is given back when there was no item for it, and
   * otherwise when the turn has settled.
   */
  readonly unattended?: {
    readonly takePlace: (sessionId: string) => Promise<boolean>;
    readonly leavePlace: (sessionId: string) => void;
  };
  /** Source of collaboration reminders that may wake an idle, unpaused session. */
  readonly collaboration?: {
    readonly claim: (sessionId: string, turnId: string) => Promise<CollaborationTurnInput | undefined>;
  };
}
/** A turn that was running when the process before this one ended. */
export interface ContinuedTurn {
  readonly sessionId: string;
  readonly turnId: string;
  /** Absent for a turn that messages from agents woke. */
  readonly intentId?: string;
  readonly text: string;
  readonly attachments?: readonly ComposerAttachment[];
  readonly origin?: TurnInputOrigin;
  readonly startedAt: string;
  /** The turn shows as running at once, and goes on when this resolves. */
  readonly ready: Promise<void>;
}
export interface TurnInteractionController {
  /**
   * Goes on with a turn, and then with the queue behind it. Call it before anything else asks about the
   * session. The steers and the inbox item that belong to the turn stay with it. Resolves once whoever
   * reads the session is told that the turn runs, so nobody reads its records as those of a settled one.
   */
  readonly continueTurn: (turn: ContinuedTurn) => Promise<void>;
  readonly inspect: (sessionId: string) => Promise<InteractionSnapshot>;
  /** `source` says who the message comes from. A client never names it. */
  readonly dispatch: (
    sessionId: string,
    command: InteractionCommand,
    options?: InteractionDispatchOptions,
    source?: UserIntentSource,
  ) => Promise<InteractionDispatchResult>;
  /** Takes a message out of the queue for good. False means that it started already, or is gone. */
  readonly withdraw: (sessionId: string, intentId: string) => Promise<boolean>;
  /**
   * Ask an idle session to drain pending collaboration reminders. A queue paused by interrupt,
   * failure, or recovery stays paused and returns false; its reminders join the next turn the user
   * starts.
   */
  readonly wake: (sessionId: string) => boolean;
  /**
   * Keeps the queue from starting a turn until every hold on it is released. A hold belongs to an
   * operation and is never recorded as a pause, so it cannot outlive what it was taken for.
   */
  readonly hold: (
    sessionId: string,
  ) => Promise<{ readonly alreadyPaused: boolean; readonly release: () => void }>;
  /** Starts no further turn from now on. Messages are still taken and wait in the queue. */
  readonly rest: () => void;
  readonly close: () => Promise<void>;
}
interface SessionInteractionState {
  phase: InteractionSnapshot["phase"];
  queuePaused: boolean;
  holds: number;
  active?: InteractionActiveTurn;
  recovery?: Promise<void>;
  commandTail: Promise<void>;
  drain?: Promise<void>;
  drainFailure?: unknown;
  steerDeliveries: Set<Promise<InteractionDispatchResult>>;
  steerDeliveryTail: Promise<void>;
  steerReadiness?: TurnSteerReadiness;
  preparation?: AbortController;
  cancelScheduled?: () => void;
  wakeRequested: boolean;
  resumeGeneration: number;
  cancellationGeneration: number;
  interruptRequested: boolean;
  steerAdmissionTurnId?: string;
  steerableIntentId?: string;
  /** Thinking level of the user's latest queue resumption, reused by collaboration wake-ups. */
  thinkingLevel?: AgentThinkingLevel;
}
interface TurnSteerReadiness {
  readonly turnId: string;
  readonly promise: Promise<boolean>;
  readonly settle: (ready: boolean) => void;
  settled: boolean;
}
const defaultSchedule = (task: () => void): (() => void) => {
  const handle = setTimeout(task, 0);
  return () => clearTimeout(handle);
};
const intentText = (record: UserIntentRecord): string => {
  if (record.text === undefined)
    throw new Error(`Intent ${record.intentId} has no editable content in status ${record.status}`);
  return record.text;
};
// SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
const pendingIntent = (record: UserIntentRecord): InteractionPendingIntent =>
  Object.freeze({
    intentId: record.intentId,
    text: intentText(record),
    ...createConditionalObject({})
      .addOptional(record.attachments?.length ? { attachments: record.attachments } : undefined)
      .finish(),
    mode: record.deliveryMode,
    status:
      record.status === "held"
        ? ("held" as const)
        : record.status === "dispatching"
          ? ("dispatching" as const)
          : ("pending" as const),
    createdAt: record.createdAt,
  });
export function createTurnInteractionController(
  options: TurnInteractionControllerOptions,
): TurnInteractionController {
  const now = options.now ?? (() => new Date().toISOString());
  const schedule = options.schedule ?? defaultSchedule;
  const sessions = new Map<string, SessionInteractionState>();
  let closed = false;
  let resting = false;
  let closePromise: Promise<void> | undefined;
  const stateFor = (sessionId: string): SessionInteractionState => {
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    const created: SessionInteractionState = {
      phase: "idle",
      queuePaused: true,
      holds: 0,
      commandTail: Promise.resolve(),
      steerDeliveries: new Set(),
      steerDeliveryTail: Promise.resolve(),
      wakeRequested: false,
      resumeGeneration: 0,
      cancellationGeneration: 0,
      interruptRequested: false,
    };
    sessions.set(sessionId, created);
    return created;
  };
  /** Nothing in the queue starts while a person paused it or an operation holds it. */
  const waits = (state: SessionInteractionState): boolean => state.queuePaused || state.holds > 0;
  const notify = (event: TurnInteractionEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // Rendering observers never own the interaction lifecycle.
    }
  };
  const ensureRecovered = async (sessionId: string, state: SessionInteractionState): Promise<void> => {
    state.recovery ??= options.intents
      .recoverDispatching({ sessionId, recoveredAt: now() })
      .then(() => undefined);
    await state.recovery;
  };
  /** What the queue shows: everything that waits, oldest first. */
  const listQueue = async (
    sessionId: string,
    state: SessionInteractionState,
  ): Promise<readonly UserIntentRecord[]> => {
    const [pending, held, dispatching] = await Promise.all([
      options.intents.listPending(sessionId),
      options.intents.listHeld(sessionId),
      options.intents.listDispatching(sessionId),
    ]);
    return [
      ...pending,
      ...held,
      ...dispatching.filter(
        (intent) =>
          intent.deliveryMode === "steer" &&
          state.active !== undefined &&
          intent.targetTurnId === state.active.turnId,
      ),
    ].sort(
      (left, right) =>
        left.queueSequence - right.queueSequence || left.intentId.localeCompare(right.intentId),
    );
  };
  const snapshot = async (
    sessionId: string,
    state: SessionInteractionState,
  ): Promise<InteractionSnapshot> => {
    const available = await listQueue(sessionId, state);
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    return Object.freeze(
      createConditionalObject({
        sessionId,
        phase: state.phase,
        queuePaused: waits(state),
      } as const)
        .addOptional(waits(state) && !state.queuePaused ? { queueHeld: true } : undefined)
        .addOptional(state.active ? { active: Object.freeze({ ...state.active }) } : undefined)
        .add({
          pending: Object.freeze(available.map(pendingIntent)),
        } as const)
        .finish(),
    );
  };
  const notifyState = async (sessionId: string, state: SessionInteractionState): Promise<void> => {
    notify({ type: "state", snapshot: await snapshot(sessionId, state) });
  };
  const createSteerReadiness = (turnId: string): TurnSteerReadiness => {
    let resolveReady: ((ready: boolean) => void) | undefined;
    const promise = new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
    const readiness: TurnSteerReadiness = {
      turnId,
      promise,
      settled: false,
      settle: (ready) => {
        if (readiness.settled) return;
        readiness.settled = true;
        resolveReady?.(ready);
      },
    };
    return readiness;
  };
  const enqueueSteerDelivery = (
    state: SessionInteractionState,
    deliver: () => Promise<InteractionDispatchResult>,
  ): Promise<InteractionDispatchResult> => {
    const settlement = state.steerDeliveryTail.then(deliver);
    state.steerDeliveryTail = settlement.then(
      () => undefined,
      () => undefined,
    );
    state.steerDeliveries.add(settlement);
    return settlement;
  };
  const settleSteerDeliveries = async (state: SessionInteractionState): Promise<string | undefined> => {
    // Stop admitting new steers, then let any serialized command which already observed this turn
    // install its delivery settlement before taking the barrier snapshot.
    delete state.steerAdmissionTurnId;
    delete state.steerableIntentId;
    state.steerReadiness?.settle(false);
    await state.commandTail;
    const deliveries = [...state.steerDeliveries];
    const settlements = await Promise.allSettled(deliveries);
    for (const delivery of deliveries) state.steerDeliveries.delete(delivery);
    state.steerDeliveryTail = Promise.resolve();
    delete state.steerReadiness;
    const rejected = settlements.find(
      (settlement): settlement is PromiseRejectedResult => settlement.status === "rejected",
    );
    return rejected
      ? rejected.reason instanceof Error
        ? rejected.reason.message
        : String(rejected.reason)
      : undefined;
  };
  const settleFailedDispatch = async (
    sessionId: string,
    state: SessionInteractionState,
    active: InteractionActiveTurn,
    resumeGenerationAtStart: number,
    outcome: "aborted" | "failed",
    error?: string,
  ): Promise<void> => {
    const steerFailure = await settleSteerDeliveries(state);
    const released = await options.intents.releaseUnconsumedDispatch({
      sessionId,
      intentId: active.intentId,
      releasedAt: now(),
    });
    if (!released) {
      state.queuePaused = true;
      throw new Error(`Failed turn ${active.turnId} could not release its claimed intent`);
    }
    // A person can send a message again. A trigger's turn has had its time, and the next one is due.
    if (active.origin === "trigger")
      await options.intents.withdraw({ sessionId, intentId: active.intentId, withdrawnAt: now() });
    if (state.resumeGeneration === resumeGenerationAtStart || steerFailure) state.queuePaused = true;
    delete state.active;
    delete state.steerableIntentId;
    state.interruptRequested = false;
    state.phase = "idle";
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    notify(
      createConditionalObject({
        type: "turn-settled",
        sessionId,
        intentId: active.intentId,
        turnId: active.turnId,
        outcome,
      } as const)
        .addOptional(
          error || steerFailure ? { error: [error, steerFailure].filter(Boolean).join("; ") } : undefined,
        )
        .finish(),
    );
    await notifyState(sessionId, state);
  };
  /** The session is running this turn from here on. */
  const activate = (state: SessionInteractionState, active: InteractionActiveTurn): TurnSteerReadiness => {
    if (state.active === active && state.steerReadiness) return state.steerReadiness;
    state.active = active;
    state.phase = "running";
    state.interruptRequested = false;
    state.steerAdmissionTurnId = active.turnId;
    delete state.steerableIntentId;
    const steerReadiness = createSteerReadiness(active.turnId);
    state.steerReadiness = steerReadiness;
    return steerReadiness;
  };
  const runCollaborationTurn = async (
    sessionId: string,
    state: SessionInteractionState,
    turnId: string,
    collaboration: CollaborationTurnInput,
    thinkingLevel?: AgentThinkingLevel,
    continued?: InteractionActiveTurn,
  ): Promise<void> => {
    const active: InteractionActiveTurn =
      continued ??
      Object.freeze({
        intentId: `collaboration:${turnId}`,
        turnId,
        startedAt: now(),
        text: collaboration.text,
        mode: "turn" as const,
        origin: "collaboration" as const,
      });
    const steerReadiness = activate(state, active);
    const resumeGenerationAtStart = state.resumeGeneration;
    await notifyState(sessionId, state);
    let outcome: "completed" | "aborted" | "failed";
    let error: string | undefined;
    try {
      const result = await options.runTurn(
        createConditionalObject({
          sessionId,
          intentId: active.intentId,
          turnId,
          text: active.text,
          origin: Object.freeze({
            kind: "collaboration" as const,
            mailboxMessageIds: collaboration.mailboxMessageIds,
          }),
        } as const)
          .addOptional(thinkingLevel ? { thinkingLevel } : undefined)
          .addOptional(continued ? { continued: { startedAt: active.startedAt } } : undefined)
          .add({
            onEvent: (event: AgentRuntimeEvent) => notify({ type: "agent", sessionId, turnId, event }),
            onReady: () => {
              if (state.active?.intentId !== active.intentId) return;
              if (state.steerableIntentId === active.intentId) return;
              state.steerableIntentId = active.intentId;
              steerReadiness.settle(true);
              notify({
                type: "turn-started",
                sessionId,
                intentId: active.intentId,
                turnId,
                text: active.text,
                origin: "collaboration",
              });
            },
            isInterruptRequested: () => state.interruptRequested,
          } as const)
          .finish(),
      );
      outcome = result.outcome;
    } catch (cause) {
      outcome = "failed";
      error = cause instanceof Error ? cause.message : String(cause);
    }
    const steerFailure = await settleSteerDeliveries(state);
    // The composition decides delivery from whether the turn durably recorded the reminder input.
    await collaboration.settle();
    if (steerFailure || (outcome !== "completed" && state.resumeGeneration === resumeGenerationAtStart))
      state.queuePaused = true;
    delete state.active;
    delete state.steerableIntentId;
    state.interruptRequested = false;
    state.phase = "idle";
    const failure = [error, steerFailure].filter(Boolean).join("; ");
    notify(
      createConditionalObject({
        type: "turn-settled",
        sessionId,
        intentId: active.intentId,
        turnId,
        outcome: outcome === "completed" && steerFailure ? ("failed" as const) : outcome,
      } as const)
        .addOptional(failure ? { error: failure } : undefined)
        .finish(),
    );
    await notifyState(sessionId, state);
  };
  /** Runs the turn of one item of the queue. False means that the queue stops after it. */
  const runItem = async (
    sessionId: string,
    state: SessionInteractionState,
    active: InteractionActiveTurn,
    thinkingLevel?: AgentThinkingLevel,
    continued = false,
  ): Promise<boolean> => {
    const { turnId } = active;
    const steerReadiness = activate(state, active);
    const resumeGenerationAtStart = state.resumeGeneration;
    await notifyState(sessionId, state);
    try {
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      const result = await options.runTurn(
        createConditionalObject({
          sessionId,
          intentId: active.intentId,
          turnId,
          text: active.text,
          ...createConditionalObject({})
            .addOptional(active.attachments?.length ? { attachments: active.attachments } : undefined)
            .addOptional(active.origin ? { origin: { kind: "trigger" as const } } : undefined)
            .finish(),
        } as const)
          .addOptional(thinkingLevel ? { thinkingLevel } : undefined)
          .addOptional(continued ? { continued: { startedAt: active.startedAt } } : undefined)
          .add({
            onEvent: (event: AgentRuntimeEvent) => notify({ type: "agent", sessionId, turnId, event }),
            onReady: () => {
              if (state.active?.intentId !== active.intentId) return;
              if (state.steerableIntentId === active.intentId) return;
              state.steerableIntentId = active.intentId;
              steerReadiness.settle(true);
              notify({
                type: "turn-started",
                sessionId,
                intentId: active.intentId,
                turnId,
                text: active.text,
                ...createConditionalObject({})
                  .addOptional(active.attachments?.length ? { attachments: active.attachments } : undefined)
                  .addOptional(active.origin ? { origin: active.origin } : undefined)
                  .finish(),
              });
            },
            isInterruptRequested: () => state.interruptRequested,
          } as const)
          .finish(),
      );
      if (result.outcome === "aborted") {
        await settleFailedDispatch(sessionId, state, active, resumeGenerationAtStart, "aborted");
        return false;
      }
      const steerFailure = await settleSteerDeliveries(state);
      const delivered = await options.intents.markDelivered({
        sessionId,
        intentId: active.intentId,
        targetTurnId: turnId,
        deliveredAt: now(),
      });
      if (!delivered) throw new Error(`Completed turn ${turnId} did not settle its claimed intent`);
      delete state.active;
      state.interruptRequested = false;
      state.phase = "idle";
      if (steerFailure) state.queuePaused = true;
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      notify(
        createConditionalObject({
          type: "turn-settled",
          sessionId,
          intentId: active.intentId,
          turnId,
          outcome: steerFailure ? "failed" : "completed",
        } as const)
          .addOptional(steerFailure ? { error: steerFailure } : undefined)
          .finish(),
      );
      await notifyState(sessionId, state);
      return true;
    } catch (error) {
      await settleFailedDispatch(
        sessionId,
        state,
        active,
        resumeGenerationAtStart,
        "failed",
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
  };
  const drain = async (
    sessionId: string,
    state: SessionInteractionState,
    thinkingLevel?: AgentThinkingLevel,
  ): Promise<void> => {
    while (!closed && !resting && !waits(state)) {
      state.wakeRequested = false;
      const turnId = options.createTurnId();
      const cancellationGenerationAtClaim = state.cancellationGeneration;
      const claim = { sessionId, targetTurnId: turnId, claimedAt: now() };
      // What a person sent goes first and needs no place.
      let claimed = await options.intents.claimOldestPending({ ...claim, onlyFromClients: true });
      if (!claimed && (!options.unattended || (await options.unattended.takePlace(sessionId)))) {
        claimed = await options.intents.claimOldestPending(claim);
        if (!claimed) options.unattended?.leavePlace(sessionId);
      }
      if (!claimed) {
        // Pending collaboration reminders wake an otherwise idle session.
        const collaboration = await options.collaboration?.claim(sessionId, turnId);
        if (!collaboration) return;
        if (
          closed ||
          resting ||
          waits(state) ||
          state.cancellationGeneration !== cancellationGenerationAtClaim
        ) {
          await collaboration.release();
          if (!closed) await notifyState(sessionId, state);
          return;
        }
        await runCollaborationTurn(sessionId, state, turnId, collaboration, thinkingLevel);
        continue;
      }
      if (
        closed ||
        resting ||
        waits(state) ||
        state.cancellationGeneration !== cancellationGenerationAtClaim
      ) {
        const released = await options.intents.releaseUnconsumedDispatch({
          sessionId,
          intentId: claimed.intentId,
          releasedAt: now(),
        });
        options.unattended?.leavePlace(sessionId);
        if (!released) throw new Error(`Cancelled claim ${claimed.intentId} could not be released`);
        if (!closed) await notifyState(sessionId, state);
        return;
      }
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      const active = Object.freeze({
        intentId: claimed.intentId,
        turnId,
        startedAt: claim.claimedAt,
        text: intentText(claimed),
        ...createConditionalObject({})
          .addOptional(claimed.attachments?.length ? { attachments: claimed.attachments } : undefined)
          .addOptional(claimed.source === "trigger" ? { origin: "trigger" as const } : undefined)
          .finish(),
        mode: "turn" as const,
      });
      if (!(await runItem(sessionId, state, active, thinkingLevel))) return;
    }
  };
  const scheduleDrain = (
    sessionId: string,
    state: SessionInteractionState,
    thinkingLevel?: AgentThinkingLevel,
  ): void => {
    if (closed || resting || state.queuePaused) return;
    if (thinkingLevel) state.thinkingLevel = thinkingLevel;
    if (waits(state)) return;
    if (state.drain || state.cancelScheduled) {
      state.wakeRequested = true;
      return;
    }
    state.cancelScheduled = schedule(() => {
      delete state.cancelScheduled;
      if (closed || resting || waits(state)) return;
      startDrain(sessionId, state, () => drain(sessionId, state, thinkingLevel), thinkingLevel);
    });
  };
  const startDrain = (
    sessionId: string,
    state: SessionInteractionState,
    run: () => Promise<void>,
    thinkingLevel?: AgentThinkingLevel,
  ): void => {
    const running = run().catch(async (cause: unknown) => {
      state.queuePaused = true;
      const active = state.active;
      state.steerReadiness?.settle(false);
      await state.commandTail;
      await Promise.allSettled(state.steerDeliveries);
      state.steerDeliveries.clear();
      state.steerDeliveryTail = Promise.resolve();
      let recoveryFailure: unknown;
      try {
        await options.intents.recoverDispatching({ sessionId, recoveredAt: now() });
        if (active?.origin === "trigger")
          await options.intents.withdraw({ sessionId, intentId: active.intentId, withdrawnAt: now() });
      } catch (recoveryError) {
        recoveryFailure = recoveryError;
      }
      delete state.active;
      delete state.steerAdmissionTurnId;
      delete state.steerableIntentId;
      delete state.steerReadiness;
      state.interruptRequested = false;
      state.phase = "idle";
      const failure =
        recoveryFailure === undefined
          ? cause
          : new AggregateError([cause, recoveryFailure], "Interaction drain and recovery failed");
      state.drainFailure = failure;
      const message = failure instanceof Error ? failure.message : String(failure);
      if (active)
        notify({
          type: "turn-settled",
          sessionId,
          intentId: active.intentId,
          turnId: active.turnId,
          outcome: "failed",
          error: message,
        });
      else notify({ type: "interaction-failed", sessionId, error: message });
      try {
        await notifyState(sessionId, state);
      } catch {
        // The original failure remains owned and visible to shutdown even if the read model is unavailable.
      }
    });
    state.drain = running;
    const finish = (): void => {
      delete state.drain;
      if (state.wakeRequested && !state.queuePaused) scheduleDrain(sessionId, state, thinkingLevel);
    };
    void running.then(finish, finish);
  };
  /** Gives the turn one steer once it is ready for it, and records what became of it. */
  const deliverSteer = (
    sessionId: string,
    state: SessionInteractionState,
    active: InteractionActiveTurn,
    steeringIntent: UserIntentRecord,
    { held, explicit }: { readonly held: boolean; readonly explicit: boolean },
  ): Promise<InteractionDispatchResult> => {
    const readiness = state.steerReadiness;
    return enqueueSteerDelivery(state, async (): Promise<InteractionDispatchResult> => {
      let intent: UserIntentRecord | undefined = steeringIntent;
      const becameReady = readiness?.turnId === active.turnId ? await readiness.promise : false;
      if (held) {
        intent = becameReady
          ? await options.intents.activateHeldSteer({
              sessionId,
              intentId: steeringIntent.intentId,
              targetTurnId: active.turnId,
              promotedAt: now(),
            })
          : undefined;
        if (!intent) {
          const released = await options.intents.releaseHeldSteer({
            sessionId,
            intentId: steeringIntent.intentId,
            targetTurnId: active.turnId,
            releasedAt: now(),
          });
          const current = await snapshot(sessionId, state);
          notify({ type: "state", snapshot: current });
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          if (!released) return Object.freeze({ effect: "idle" as const, snapshot: current });
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          return explicit
            ? Object.freeze({
                effect: "restored" as const,
                intentId: released.intentId,
                restoredText: intentText(released),
                ...createConditionalObject({})
                  .addOptional(
                    released.attachments?.length ? { restoredAttachments: released.attachments } : undefined,
                  )
                  .finish(),
                snapshot: current,
              })
            : Object.freeze({ effect: "queued" as const, intentId: released.intentId, snapshot: current });
        }
      }
      const text = intentText(intent);
      let receipt: AgentSteerResult;
      try {
        receipt = await options.steer(sessionId, text, intent.attachments);
      } catch {
        const unresolved = await options.intents.markUnresolved({
          sessionId,
          intentId: intent.intentId,
          targetTurnId: active.turnId,
          unresolvedAt: now(),
        });
        if (!unresolved) throw new Error(`Steer ${intent.intentId} could not be durably marked unresolved`);
        const current = await snapshot(sessionId, state);
        notify({ type: "state", snapshot: current });
        return Object.freeze({ effect: "unresolved", intentId: intent.intentId, snapshot: current });
      }
      if (receipt.status === "not-consumed") {
        if (explicit) {
          const restored = await options.intents.withdrawUnconsumedSteerDispatch({
            sessionId,
            intentId: intent.intentId,
            targetTurnId: active.turnId,
            withdrawnAt: now(),
          });
          if (!restored)
            throw new Error(`Unconsumed explicit steer ${intent.intentId} could not be withdrawn`);
          const current = await snapshot(sessionId, state);
          notify({ type: "state", snapshot: current });
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          return Object.freeze({
            effect: "restored" as const,
            intentId: intent.intentId,
            restoredText: intentText(restored),
            ...createConditionalObject({})
              .addOptional(
                restored.attachments?.length ? { restoredAttachments: restored.attachments } : undefined,
              )
              .finish(),
            snapshot: current,
          });
        }
        const released = await options.intents.releaseUnconsumedDispatch({
          sessionId,
          intentId: intent.intentId,
          releasedAt: now(),
        });
        if (!released) throw new Error(`Unconsumed steer ${intent.intentId} could not be released`);
        const current = await snapshot(sessionId, state);
        notify({ type: "state", snapshot: current });
        return Object.freeze({ effect: "queued", intentId: intent.intentId, snapshot: current });
      }
      const deliveredAt = receipt.consumedAt;
      try {
        await options.recordSteerDelivery({
          sessionId,
          intentId: intent.intentId,
          turnId: active.turnId,
          text,
          ...createConditionalObject({})
            .addOptional(intent.attachments?.length ? { attachments: intent.attachments } : undefined)
            .finish(),
          timelineSequence: receipt.timelineSequence,
          deliveredAt,
        });
      } catch {
        const unresolved = await options.intents.markUnresolved({
          sessionId,
          intentId: intent.intentId,
          targetTurnId: active.turnId,
          unresolvedAt: now(),
        });
        if (!unresolved) throw new Error(`Steer ${intent.intentId} could not be durably marked unresolved`);
        const current = await snapshot(sessionId, state);
        notify({ type: "state", snapshot: current });
        return Object.freeze({ effect: "unresolved", intentId: intent.intentId, snapshot: current });
      }
      notify({
        type: "steer-delivered",
        sessionId,
        intentId: intent.intentId,
        turnId: active.turnId,
        text,
        ...createConditionalObject({})
          .addOptional(intent.attachments?.length ? { attachments: intent.attachments } : undefined)
          .finish(),
        deliveredAt,
      });
      const current = await snapshot(sessionId, state);
      notify({ type: "state", snapshot: current });
      return Object.freeze({ effect: "steered", intentId: intent.intentId, snapshot: current });
    });
  };
  const serialize = async <T>(state: SessionInteractionState, operation: () => Promise<T>): Promise<T> => {
    const result = state.commandTail.then(operation, operation);
    state.commandTail = result.then(
      () => undefined,
      () => undefined,
    );
    return await result;
  };
  const continueTurn: TurnInteractionController["continueTurn"] = (turn) => {
    const { sessionId, turnId, text, attachments, origin, startedAt } = turn;
    const state = stateFor(sessionId);
    const active: InteractionActiveTurn = Object.freeze({
      intentId: turn.intentId ?? `collaboration:${turnId}`,
      turnId,
      startedAt,
      text,
      mode: "turn" as const,
      ...createConditionalObject({})
        .addOptional(attachments?.length ? { attachments } : undefined)
        .addOptional(origin ? { origin: origin.kind } : undefined)
        .finish(),
    });
    // At once, so whoever asks sees the session at work.
    activate(state, active);
    state.queuePaused = false;
    const recovered = options.intents
      .recoverDispatching({ sessionId, continuedTurnId: turnId, recoveredAt: now() })
      .then(() => undefined);
    state.recovery = recovered;
    const shown = recovered.then(async () => await notifyState(sessionId, state));
    const run = async (): Promise<void> => {
      await Promise.all([shown, turn.ready]);
      if (closed || resting) return;
      if (origin?.kind === "collaboration")
        await runCollaborationTurn(
          sessionId,
          state,
          turnId,
          {
            text,
            mailboxMessageIds: origin.mailboxMessageIds,
            // The turn recorded its input, so the messages were delivered.
            settle: async () => undefined,
            release: async () => undefined,
          },
          undefined,
          active,
        );
      else if (!(await runItem(sessionId, state, active, undefined, true))) return;
      await drain(sessionId, state);
    };
    startDrain(sessionId, state, run);
    void serialize(state, async () => {
      await recovered;
      const steers = [
        ...(await options.intents.listDispatching(sessionId)),
        ...(await options.intents.listHeld(sessionId)),
      ]
        .filter((intent) => intent.deliveryMode === "steer" && intent.targetTurnId === turnId)
        .sort((left, right) => left.queueSequence - right.queueSequence);
      // Nobody waits for the text of an unused one any more, so it goes back into the queue.
      for (const intent of steers)
        void deliverSteer(sessionId, state, active, intent, {
          held: intent.status === "held",
          explicit: false,
        }).catch(() => undefined);
    }).catch(() => undefined);
    return shown;
  };
  const inspect = async (sessionId: string): Promise<InteractionSnapshot> => {
    const state = stateFor(sessionId);
    await ensureRecovered(sessionId, state);
    return await snapshot(sessionId, state);
  };
  const dispatch = async (
    sessionId: string,
    command: InteractionCommand,
    dispatchOptions: InteractionDispatchOptions = {},
    source: UserIntentSource = "client",
  ): Promise<InteractionDispatchResult> => {
    if (closed) throw new Error("Turn interaction controller is closed");
    if (command.type === "steer" && command.text === undefined && command.attachments?.length)
      command = { ...command, text: "" };
    const state = stateFor(sessionId);
    if (command.type === "interrupt" || command.type === "pause-queue") {
      state.cancellationGeneration += 1;
      state.preparation?.abort();
    }
    const cancellationGeneration = state.cancellationGeneration;
    type SerializedDispatch =
      | {
          readonly result: InteractionDispatchResult;
        }
      | {
          readonly settlement: Promise<InteractionDispatchResult>;
        };
    const serialized = await serialize<SerializedDispatch>(state, async () => {
      await ensureRecovered(sessionId, state);
      const attachmentInputs = "attachments" in command ? (command.attachments ?? []) : [];
      if (closed) throw new Error("Turn interaction controller is closed");
      let attachments: readonly ComposerAttachment[] = [];
      if (attachmentInputs.length) {
        if (state.cancellationGeneration !== cancellationGeneration)
          throw new Error("Attachment preparation cancelled");
        const preparation = new AbortController();
        state.preparation = preparation;
        try {
          attachments = options.prepareAttachments
            ? await options.prepareAttachments(sessionId, attachmentInputs, preparation.signal)
            : ComposerAttachmentsSchema.parse(attachmentInputs);
          preparation.signal.throwIfAborted();
          if (state.cancellationGeneration !== cancellationGeneration)
            throw new Error("Attachment preparation cancelled");
        } finally {
          delete state.preparation;
        }
      }
      if (command.type === "submit" || command.type === "enqueue") {
        if (!command.text.trim() && attachments.length === 0)
          throw new Error("Cannot queue an empty message");
        const intent = await options.intents.enqueue({
          intentId: command.intentId ?? options.createIntentId(),
          sessionId,
          source,
          text: command.text,
          ...createConditionalObject({})
            .addOptional(attachments.length ? { attachments } : undefined)
            .finish(),
          createdAt: now(),
        });
        if (command.type === "submit") {
          state.queuePaused = false;
          delete state.drainFailure;
          state.resumeGeneration += 1;
        }
        const current = await snapshot(sessionId, state);
        notify({ type: "state", snapshot: current });
        if (command.type === "submit") scheduleDrain(sessionId, state, dispatchOptions.thinkingLevel);
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze({
          result: Object.freeze({ effect: "queued" as const, intentId: intent.intentId, snapshot: current }),
        });
      }
      if (command.type === "reroute-pending") {
        if (command.sourceSessionId === sessionId)
          throw new Error("Pending intents can only be rerouted into a different session");
        const intents = command.intentIds.map((sourceIntentId) =>
          Object.freeze({ sourceIntentId, destinationIntentId: options.createIntentId() }),
        );
        await options.intents.reroutePending({
          sourceSessionId: command.sourceSessionId,
          destinationSessionId: sessionId,
          intents,
          reroutedAt: now(),
        });
        await notifyState(command.sourceSessionId, stateFor(command.sourceSessionId));
        const current = await snapshot(sessionId, state);
        notify({ type: "state", snapshot: current });
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze({ result: Object.freeze({ effect: "rerouted" as const, snapshot: current }) });
      }
      if (command.type === "resume-queue") {
        state.queuePaused = false;
        delete state.drainFailure;
        state.resumeGeneration += 1;
        const current = await snapshot(sessionId, state);
        notify({ type: "state", snapshot: current });
        scheduleDrain(sessionId, state, dispatchOptions.thinkingLevel);
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze({ result: Object.freeze({ effect: "resumed" as const, snapshot: current }) });
      }
      if (command.type === "pause-queue") {
        state.preparation?.abort();
        state.queuePaused = true;
        state.cancelScheduled?.();
        delete state.cancelScheduled;
        const current = await snapshot(sessionId, state);
        notify({ type: "state", snapshot: current });
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze({
          result: Object.freeze({ effect: "idle" as const, snapshot: current }),
        });
      }
      if (command.type === "restore-newest" || command.type === "take-back") {
        // What a trigger brought is not the user's to edit.
        const newest = (await listQueue(sessionId, state)).findLast(
          ({ source: from, intentId }) =>
            from === "client" && (command.type === "restore-newest" || intentId === command.intentId),
        );
        let restored: UserIntentRecord | undefined;
        if (newest?.status === "held" && state.active) {
          const released = await options.intents.releaseHeldSteer({
            sessionId,
            intentId: newest.intentId,
            targetTurnId: state.active.turnId,
            releasedAt: now(),
          });
          restored =
            released?.status === "pending"
              ? await options.intents.withdraw({
                  sessionId,
                  intentId: released.intentId,
                  withdrawnAt: now(),
                })
              : released?.status === "withdrawn"
                ? released
                : undefined;
        } else if (newest) {
          restored = await options.intents.withdraw({
            sessionId,
            intentId: newest.intentId,
            withdrawnAt: now(),
          });
        }
        const current = await snapshot(sessionId, state);
        notify({ type: "state", snapshot: current });
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze(
          restored
            ? {
                result: Object.freeze({
                  effect: "restored" as const,
                  intentId: restored.intentId,
                  restoredText: intentText(restored),
                  ...createConditionalObject({})
                    .addOptional(
                      restored.attachments?.length
                        ? { restoredAttachments: restored.attachments }
                        : undefined,
                    )
                    .finish(),
                  snapshot: current,
                }),
              }
            : { result: Object.freeze({ effect: "idle" as const, snapshot: current }) },
        );
      }
      if (command.type === "interrupt") {
        if (!command.turnId) throw new Error("Interrupt requires a visible active turn identity");
        state.preparation?.abort();
        state.queuePaused = true;
        state.cancelScheduled?.();
        delete state.cancelScheduled;
        const active = state.active;
        if (!active || command.turnId !== active.turnId) {
          const current = await snapshot(sessionId, state);
          notify({ type: "state", snapshot: current });
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          return Object.freeze({ result: Object.freeze({ effect: "idle" as const, snapshot: current }) });
        }
        state.interruptRequested = true;
        state.phase = "interrupting";
        await notifyState(sessionId, state);
        await options.interrupt(sessionId);
        const settlement = (async (): Promise<InteractionDispatchResult> => {
          if (state.drain) await state.drain;
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          return Object.freeze({
            effect: "interrupted" as const,
            intentId: active.intentId,
            snapshot: await snapshot(sessionId, state),
          });
        })();
        return Object.freeze({
          settlement,
        });
      }
      const active =
        state.phase === "running" && state.steerAdmissionTurnId === state.active?.turnId
          ? state.active
          : undefined;
      if (!active && command.text !== undefined) {
        if (!command.text.trim() && attachments.length === 0)
          throw new Error("Cannot steer with an empty message");
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze({
          result: Object.freeze({
            effect: "idle" as const,
            restoredText: command.text,
            ...createConditionalObject({})
              .addOptional(attachments.length ? { restoredAttachments: attachments } : undefined)
              .finish(),
            snapshot: await snapshot(sessionId, state),
          }),
        });
      }
      if (!active)
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze({
          result: Object.freeze({ effect: "idle" as const, snapshot: await snapshot(sessionId, state) }),
        });
      let steeringIntent: UserIntentRecord | undefined;
      const explicit = command.text !== undefined;
      const ready = state.steerableIntentId === active.intentId;
      const held = !ready;
      if (command.text !== undefined) {
        if (!command.text.trim() && attachments.length === 0)
          throw new Error("Cannot steer with an empty message");
        const createdAt = now();
        steeringIntent = ready
          ? await options.intents.enqueueAndPromoteToSteer({
              intentId: options.createIntentId(),
              sessionId,
              text: command.text,
              ...createConditionalObject({})
                .addOptional(attachments.length ? { attachments } : undefined)
                .finish(),
              targetTurnId: active.turnId,
              createdAt,
              promotedAt: now(),
            })
          : await options.intents.holdExplicitSteer({
              intentId: options.createIntentId(),
              sessionId,
              text: command.text,
              ...createConditionalObject({})
                .addOptional(attachments.length ? { attachments } : undefined)
                .finish(),
              targetTurnId: active.turnId,
              createdAt,
              heldAt: now(),
            });
        if (!steeringIntent) {
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          return Object.freeze({
            result: Object.freeze({
              effect: "idle" as const,
              restoredText: command.text,
              ...createConditionalObject({})
                .addOptional(attachments.length ? { restoredAttachments: attachments } : undefined)
                .finish(),
              snapshot: await snapshot(sessionId, state),
            }),
          });
        }
      } else {
        steeringIntent = ready
          ? await options.intents.promoteNewestPendingToSteer({
              sessionId,
              targetTurnId: active.turnId,
              promotedAt: now(),
            })
          : await options.intents.holdNewestPendingToSteer({
              sessionId,
              targetTurnId: active.turnId,
              heldAt: now(),
            });
        if (!steeringIntent)
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          return Object.freeze({
            result: Object.freeze({ effect: "idle" as const, snapshot: await snapshot(sessionId, state) }),
          });
      }
      await notifyState(sessionId, state);
      const settlement = deliverSteer(sessionId, state, active, steeringIntent, { held, explicit });
      return Object.freeze({ settlement });
    });
    return "settlement" in serialized ? await serialized.settlement : serialized.result;
  };
  const withdraw: TurnInteractionController["withdraw"] = async (sessionId, intentId) => {
    const state = stateFor(sessionId);
    return await serialize(state, async () => {
      await ensureRecovered(sessionId, state);
      const withdrawn = await options.intents.withdraw({ sessionId, intentId, withdrawnAt: now() });
      await notifyState(sessionId, state);
      return withdrawn !== undefined;
    });
  };
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      closed = true;
      const interruptFailures: unknown[] = [];
      const interrupts: Promise<void>[] = [];
      for (const [sessionId, state] of sessions) {
        state.preparation?.abort();
        state.queuePaused = true;
        state.cancelScheduled?.();
        delete state.cancelScheduled;
        if (state.active) state.phase = "interrupting";
        state.interruptRequested = true;
        state.steerReadiness?.settle(false);
        interrupts.push(
          options.interrupt(sessionId).catch((cause: unknown) => {
            interruptFailures.push(cause);
          }),
        );
      }
      await Promise.all(interrupts);
      await Promise.all([...sessions.values()].map(async (state) => await state.commandTail));
      const settlements = await Promise.allSettled(
        [...sessions.values()].flatMap((state) => [
          ...(state.drain ? [state.drain] : []),
          ...state.steerDeliveries,
        ]),
      );
      const failure =
        interruptFailures[0] ??
        settlements.find((settlement) => settlement.status === "rejected")?.reason ??
        [...sessions.values()].find((state) => state.drainFailure !== undefined)?.drainFailure;
      if (failure !== undefined) throw failure;
    })();
    return closePromise;
  };
  const hold: TurnInteractionController["hold"] = async (sessionId) => {
    const state = stateFor(sessionId);
    state.holds += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      state.holds -= 1;
      if (closed) return;
      void notifyState(sessionId, state).catch(() => undefined);
      scheduleDrain(sessionId, state, state.thinkingLevel);
    };
    try {
      return await serialize(state, async () => {
        await ensureRecovered(sessionId, state);
        const { pending } = await snapshot(sessionId, state);
        return Object.freeze({ alreadyPaused: state.queuePaused && pending.length > 0, release });
      });
    } catch (error) {
      release();
      throw error;
    }
  };
  const wake = (sessionId: string): boolean => {
    const state = stateFor(sessionId);
    if (closed || resting || state.queuePaused) return false;
    scheduleDrain(sessionId, state, state.thinkingLevel);
    return true;
  };
  const rest = (): void => {
    resting = true;
  };
  return Object.freeze({ continueTurn, inspect, dispatch, withdraw, hold, wake, rest, close });
}
