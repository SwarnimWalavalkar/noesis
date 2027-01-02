import {
  PROTOCOL_VERSION,
  SESSION_PICKER_LIMIT,
  clientPortError,
  compareTrailRecency,
  type InteractionCommand,
  type InteractionDispatchResult,
  type InteractionPendingIntent,
  type InteractionSnapshot,
  type RuntimeTranscriptAction,
  type RuntimeTranscriptEntry,
  type TrailState,
  type TrailSummary,
} from "@noesis/protocol";
import { createConditionalObject } from "@noesis/domain";
import type { AgentActionEvent, NoesisAgentRuntime } from "@noesis/agent-types";
import { compileContext } from "@noesis/context";
import {
  type ClientRequestPort,
  createClientRequestStore,
  createSessionEventLog,
  createSignIns,
  type NoesisRuntime,
  type RunTurnOptions,
  type TurnResult,
} from "@noesis/runtime";
export interface TestNoesisRuntime extends NoesisRuntime {
  readonly runTurn: (trailId: string, input: string, options?: RunTurnOptions) => Promise<TurnResult>;
  readonly resumedTrailIds: readonly string[];
  readonly failedTurnCount: number;
}
interface TestInteractionState {
  phase: InteractionSnapshot["phase"];
  queuePaused: boolean;
  holds: number;
  active?: {
    readonly intentId: string;
    readonly turnId: string;
    readonly text: string;
    readonly mode: "turn" | "steer";
    readonly startedAt: string;
  };
  readonly pending: InteractionPendingIntent[];
  drain?: Promise<void>;
}
interface StoredTrail {
  state: TrailState;
  readonly createdAt: string;
  updatedAt: string;
}
export function createInMemoryTestRuntime(
  agent: NoesisAgentRuntime,
  requests: ClientRequestPort = createClientRequestStore(),
): TestNoesisRuntime {
  const events = createSessionEventLog();
  const trails = new Map<string, StoredTrail>();
  const resumedTrailIds: string[] = [];
  let sequence = 0;
  let interactionSequence = 0;
  let failedTurnCount = 0;
  const interactions = new Map<string, TestInteractionState>();
  const turnIdsByTrail = new Map<string, string[]>();
  const actionsByTrail = new Map<string, RuntimeTranscriptAction[]>();
  const timestamp = (): string => new Date(Date.now() + sequence).toISOString();
  const getStored = (trailId: string): StoredTrail => {
    const trail = trails.get(trailId);
    if (!trail) throw clientPortError(`Trail not found: ${trailId}`, "not-found");
    return trail;
  };
  const replaceState = (stored: StoredTrail, state: TrailState): TrailState => {
    stored.state = Object.freeze(state);
    stored.updatedAt = timestamp();
    return stored.state;
  };
  const startTrail: NoesisRuntime["startTrail"] = async (input) => {
    sequence += 1;
    const trailId = `trail_test_${String(sequence).padStart(4, "0")}`;
    const createdAt = timestamp();
    const state: TrailState = Object.freeze({
      trailId,
      title: input.title,
      status: "idle",
      provider: input.provider ?? "test-provider",
      model: input.model ?? "test-model",
      thinkingLevel: input.thinkingLevel ?? "off",
      runtime: agent.name,
      capabilityVersions: Object.freeze({}),
      turns: Object.freeze([]),
    });
    trails.set(trailId, { state, createdAt, updatedAt: createdAt });
    return state;
  };
  const listTrails = (): readonly TrailState[] =>
    Object.freeze([...trails.values()].map(({ state }) => state));
  const getTrail = (trailId: string): TrailState => getStored(trailId).state;
  const getTranscript = async (trailId: string): Promise<readonly RuntimeTranscriptEntry[]> => {
    const stored = getStored(trailId);
    const turnIds = turnIdsByTrail.get(trailId) ?? [];
    const actions = actionsByTrail.get(trailId) ?? [];
    return Object.freeze(
      stored.state.turns.flatMap((turn, index): readonly RuntimeTranscriptEntry[] => {
        const turnId = turnIds[index] ?? `${trailId}:turn:${String(index)}`;
        return [
          Object.freeze({
            kind: "message",
            messageId: `${turnId}:user`,
            turnId,
            role: "user",
            text: turn.input,
            createdAt: stored.createdAt,
          }),
          ...actions.filter((action) => action.turnId === turnId),
          Object.freeze({
            kind: "message",
            messageId: `${turnId}:assistant`,
            turnId,
            role: "assistant",
            text: turn.output,
            createdAt: stored.updatedAt,
          }),
        ];
      }),
    );
  };
  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  const listTrailSummaries = async (): Promise<readonly TrailSummary[]> =>
    Object.freeze(
      [...trails.values()]
        .filter(({ state }) => {
          const interaction = interactions.get(state.trailId);
          return (
            state.turns.length > 0 || Boolean(interaction?.active) || Boolean(interaction?.pending.length)
          );
        })
        .map(({ state, createdAt, updatedAt }) =>
          Object.freeze(
            createConditionalObject({
              trailId: state.trailId,
            } as const)
              .addOptional(
                !(state.parentTrailId === undefined) ? { parentTrailId: state.parentTrailId } : undefined,
              )
              .add({
                title: state.title,
                status: state.status,
                provider: state.provider,
                model: state.model,
                runtime: state.runtime,
                createdAt,
                updatedAt,
                turnCount: state.turns.length,
                messageCount: state.turns.length * 2,
                preview: state.turns.at(-1)?.input ?? "",
              } as const)
              .finish(),
          ),
        )
        .sort(compareTrailRecency)
        .slice(0, SESSION_PICKER_LIMIT),
    );
  const resumeTrail: NoesisRuntime["resumeTrail"] = async (trailId) => {
    const stored = getStored(trailId);
    resumedTrailIds.push(trailId);
    const interaction = interactions.get(trailId);
    if (interaction && interaction.phase !== "idle") return stored.state;
    if (stored.state.status === "running")
      throw new Error(`Session ${trailId} is already running and cannot be resumed`);
    if (interaction?.pending.length) interaction.queuePaused = true;
    stored.updatedAt = timestamp();
    return stored.state;
  };
  const moveTrail: NoesisRuntime["moveTrail"] = async (trailId, directory) => {
    const stored = getStored(trailId);
    stored.state = Object.freeze({ ...stored.state, projectRoot: directory });
    return stored.state;
  };
  const deleteTrail: NoesisRuntime["deleteTrail"] = async (trailId) => {
    const stored = getStored(trailId);
    const interaction = interactions.get(trailId);
    if (stored.state.status === "running" || interaction?.phase === "running")
      throw new Error("A running session cannot be deleted.");
    if (interaction?.pending.length) throw new Error("A session with queued work cannot be deleted.");
    trails.delete(trailId);
    interactions.delete(trailId);
    turnIdsByTrail.delete(trailId);
    actionsByTrail.delete(trailId);
    events.forget(trailId);
  };
  const discardTrailIfEmpty: NoesisRuntime["discardTrailIfEmpty"] = async (trailId) => {
    const stored = trails.get(trailId);
    const interaction = interactions.get(trailId);
    if (
      !stored ||
      stored.state.turns.length > 0 ||
      events.followed(trailId) ||
      stored.state.status === "running" ||
      interaction?.phase === "running" ||
      Boolean(interaction?.active) ||
      Boolean(interaction?.pending.length)
    )
      return false;
    await deleteTrail(trailId);
    return true;
  };
  const forkTrail: NoesisRuntime["forkTrail"] = async (trailId, title) => {
    const parent = getStored(trailId).state;
    const forked = await startTrail({
      title: title ?? `${parent.title} (fork)`,
      provider: parent.provider,
      model: parent.model,
      thinkingLevel: parent.thinkingLevel,
    });
    const stored = getStored(forked.trailId);
    return replaceState(
      stored,
      Object.freeze({
        ...forked,
        parentTrailId: parent.trailId,
        turns: Object.freeze([...parent.turns]),
      }),
    );
  };
  const runTurn = async (
    trailId: string,
    input: string,
    options: RunTurnOptions = {},
  ): Promise<TurnResult> => {
    const stored = getStored(trailId);
    if (stored.state.status === "running") throw new Error(`Session ${trailId} is already running`);
    replaceState(stored, Object.freeze({ ...stored.state, status: "running" }));
    const context = compileContext(
      [
        {
          id: `${trailId}:user`,
          kind: "user",
          content: input,
          provenance: ["test"],
          priority: 100,
        },
      ],
      stored.state.capabilityVersions,
      { maxTokens: 4000, maxFragmentTokens: 4000 },
    );
    const result = await (async () => {
      try {
        return await agent.run(
          {
            trailId,
            provider: stored.state.provider,
            model: stored.state.model,
            thinkingLevel: options.thinkingLevel ?? stored.state.thinkingLevel,
            systemPrompt: "",
            prompt: input,
            activeCapabilities: [],
          },
          (event) => options.onEvent?.(event),
        );
      } catch (error) {
        replaceState(stored, Object.freeze({ ...stored.state, status: "idle" }));
        throw error;
      }
    })();
    if (result.outcome === "failed") {
      failedTurnCount += 1;
      replaceState(stored, Object.freeze({ ...stored.state, status: "failed" }));
      throw new Error(result.error);
    }
    if (result.outcome === "aborted") {
      replaceState(stored, Object.freeze({ ...stored.state, status: "idle" }));
      // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
      return Object.freeze(
        createConditionalObject({
          outcome: "aborted",
          output: result.text,
          context,
          usedCapabilities: Object.freeze({}),
        } as const)
          .addOptional(
            !(result.contextUsage === undefined) ? { contextUsage: result.contextUsage } : undefined,
          )
          .finish(),
      );
    }
    replaceState(
      stored,
      Object.freeze({
        ...stored.state,
        status: "idle",
        contextSnapshotId: context.snapshotId,
        context,
        turns: Object.freeze([...stored.state.turns, Object.freeze({ input, output: result.text })]),
      }),
    );
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    return Object.freeze(
      createConditionalObject({
        outcome: "completed",
        output: result.text,
        context,
        usedCapabilities: Object.freeze({}),
      } as const)
        .addOptional(!(result.contextUsage === undefined) ? { contextUsage: result.contextUsage } : undefined)
        .finish(),
    );
  };
  const waits = (state: TestInteractionState): boolean => state.queuePaused || state.holds > 0;
  const interactionState = (trailId: string): TestInteractionState => {
    const existing = interactions.get(trailId);
    if (existing) return existing;
    getStored(trailId);
    const created: TestInteractionState = {
      phase: "idle",
      queuePaused: true,
      holds: 0,
      pending: [],
    };
    interactions.set(trailId, created);
    return created;
  };
  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  const interactionSnapshot = (trailId: string, state = interactionState(trailId)): InteractionSnapshot =>
    Object.freeze(
      createConditionalObject({
        sessionId: trailId,
        phase: state.phase,
        queuePaused: waits(state),
      } as const)
        .addOptional(state.active ? { active: Object.freeze({ ...state.active }) } : undefined)
        .add({
          pending: Object.freeze(state.pending.map((intent) => Object.freeze({ ...intent }))),
        } as const)
        .finish(),
    );
  const emitInteractionState = (trailId: string, state: TestInteractionState): void => {
    events.publish({
      type: "state",
      snapshot: interactionSnapshot(trailId, state),
    });
  };
  const persistAction = (trailId: string, turnId: string, event: AgentActionEvent): AgentActionEvent => {
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    const durableEvent = Object.freeze(
      createConditionalObject({
        ...event,
        actionId: `${turnId}:${event.actionId}`,
      } as const)
        .addOptional(
          event.parentActionId ? { parentActionId: `${turnId}:${event.parentActionId}` } : undefined,
        )
        .finish(),
    );
    const actions = actionsByTrail.get(trailId) ?? [];
    actionsByTrail.set(trailId, actions);
    const existingIndex = actions.findIndex((action) => action.actionId === durableEvent.actionId);
    const current = existingIndex < 0 ? undefined : actions[existingIndex];
    const occurredAt = timestamp();
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    const next: RuntimeTranscriptAction =
      durableEvent.type === "tool-start"
        ? Object.freeze(
            createConditionalObject({
              kind: "action",
              actionId: durableEvent.actionId,
              turnId,
            } as const)
              .addOptional(
                durableEvent.parentActionId ? { parentActionId: durableEvent.parentActionId } : undefined,
              )
              .add({
                name: durableEvent.name,
                status: "running",
                input: durableEvent.input,
                startedAt: occurredAt,
              } as const)
              .finish(),
          )
        : durableEvent.type === "tool-update"
          ? Object.freeze({
              ...(current ??
                createConditionalObject({
                  kind: "action" as const,
                  actionId: durableEvent.actionId,
                  turnId,
                } as const)
                  .addOptional(
                    durableEvent.parentActionId ? { parentActionId: durableEvent.parentActionId } : undefined,
                  )
                  .add({
                    name: durableEvent.name,
                    status: "running" as const,
                    startedAt: occurredAt,
                  } as const)
                  .finish()),
              update: durableEvent.update,
            })
          : Object.freeze({
              ...(current ??
                createConditionalObject({
                  kind: "action" as const,
                  actionId: durableEvent.actionId,
                  turnId,
                } as const)
                  .addOptional(
                    durableEvent.parentActionId ? { parentActionId: durableEvent.parentActionId } : undefined,
                  )
                  .add({
                    name: durableEvent.name,
                    startedAt: occurredAt,
                  } as const)
                  .finish()),
              status: durableEvent.isError ? ("failed" as const) : ("completed" as const),
              output: durableEvent.result,
              completedAt: occurredAt,
            });
    if (existingIndex < 0) actions.push(next);
    else actions[existingIndex] = next;
    return durableEvent;
  };
  const scheduleInteractionDrain = (trailId: string, state: TestInteractionState): void => {
    if (state.drain || waits(state) || state.pending.length === 0) return;
    const drain = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
      while (!waits(state)) {
        const intent = state.pending.shift();
        if (!intent) break;
        interactionSequence += 1;
        const turnId = `${trailId}:interaction:${String(interactionSequence)}`;
        state.active = {
          intentId: intent.intentId,
          turnId,
          text: intent.text,
          mode: intent.mode,
          startedAt: timestamp(),
        };
        state.phase = "running";
        emitInteractionState(trailId, state);
        events.publish({
          type: "turn-started",
          sessionId: trailId,
          intentId: intent.intentId,
          turnId,
          text: intent.text,
        });
        try {
          const result = await runTurn(trailId, intent.text, {
            onEvent: (event) => {
              const emitted =
                event.type === "tool-start" || event.type === "tool-update" || event.type === "tool-end"
                  ? persistAction(trailId, turnId, event)
                  : event;
              events.publish({
                type: "agent",
                sessionId: trailId,
                turnId,
                event: emitted,
              });
            },
          });
          if (result.outcome === "completed") {
            const turnIds = turnIdsByTrail.get(trailId) ?? [];
            turnIds.push(turnId);
            turnIdsByTrail.set(trailId, turnIds);
          }
          if (result.outcome === "aborted")
            state.pending.unshift(
              Object.freeze({
                ...intent,
                mode: "turn",
              }),
            );
          events.publish({
            type: "turn-settled",
            sessionId: trailId,
            intentId: intent.intentId,
            turnId,
            outcome: result.outcome === "aborted" ? "aborted" : "completed",
          });
        } catch (error) {
          events.publish({
            type: "turn-settled",
            sessionId: trailId,
            intentId: intent.intentId,
            turnId,
            outcome: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
        }
        delete state.active;
        state.phase = "idle";
        emitInteractionState(trailId, state);
      }
    });
    state.drain = drain;
    void drain.finally(() => {
      delete state.drain;
      if (!waits(state) && state.pending.length > 0) scheduleInteractionDrain(trailId, state);
    });
  };
  const inspectInteraction: NoesisRuntime["inspectInteraction"] = async (trailId) =>
    interactionSnapshot(trailId);
  const interact: NoesisRuntime["interact"] = async (
    trailId: string,
    command: InteractionCommand,
  ): Promise<InteractionDispatchResult> => {
    const state = interactionState(trailId);
    let effect: InteractionDispatchResult["effect"] = "idle";
    let restoredText: string | undefined;
    let intentId: string | undefined;
    if (command.type === "submit" || command.type === "enqueue") {
      interactionSequence += 1;
      intentId = `${trailId}:intent:${String(interactionSequence)}`;
      state.pending.push(
        Object.freeze({
          intentId,
          text: command.text,
          mode: "turn",
          status: "pending",
          createdAt: timestamp(),
        }),
      );
      if (command.type === "submit") state.queuePaused = false;
      effect = "queued";
      emitInteractionState(trailId, state);
      if (command.type === "submit") scheduleInteractionDrain(trailId, state);
    } else if (command.type === "reroute-pending") {
      const source = interactionState(command.sourceSessionId);
      const selected = source.pending.filter((intent) => command.intentIds.includes(intent.intentId));
      if (selected.length !== command.intentIds.length)
        throw new Error("A source intent is no longer pending");
      source.pending.splice(
        0,
        source.pending.length,
        ...source.pending.filter((intent) => !command.intentIds.includes(intent.intentId)),
      );
      for (const intent of selected) {
        interactionSequence += 1;
        state.pending.push(
          Object.freeze({ ...intent, intentId: `${trailId}:intent:${String(interactionSequence)}` }),
        );
      }
      effect = "rerouted";
      emitInteractionState(command.sourceSessionId, source);
      emitInteractionState(trailId, state);
    } else if (command.type === "steer" && state.active) {
      const queued = command.text === undefined ? state.pending.pop() : undefined;
      const text = command.text ?? queued?.text;
      if (text) {
        const receipt = await agent.steer(trailId, text);
        if (receipt.status === "consumed") {
          effect = "steered";
          intentId = queued?.intentId;
          events.publish({
            type: "steer-delivered",
            sessionId: trailId,
            intentId: queued?.intentId ?? `${trailId}:explicit-steer`,
            turnId: state.active.turnId,
            text,
            deliveredAt: timestamp(),
          });
        } else if (command.text !== undefined) {
          effect = "restored";
          restoredText = command.text;
        } else if (queued) {
          state.pending.push(queued);
          effect = "queued";
        }
        emitInteractionState(trailId, state);
      }
    } else if (command.type === "steer" && command.text !== undefined) {
      restoredText = command.text;
    } else if (command.type === "restore-newest") {
      const restored = state.pending.pop();
      if (restored) {
        effect = "restored";
        restoredText = restored.text;
        intentId = restored.intentId;
      }
      emitInteractionState(trailId, state);
    } else if (command.type === "take-back") {
      const at = state.pending.findIndex((entry) => entry.intentId === command.intentId);
      const [taken] = at < 0 ? [] : state.pending.splice(at, 1);
      if (taken) {
        effect = "restored";
        restoredText = taken.text;
        intentId = taken.intentId;
      }
      emitInteractionState(trailId, state);
    } else if (command.type === "resume-queue") {
      state.queuePaused = false;
      effect = "resumed";
      emitInteractionState(trailId, state);
      scheduleInteractionDrain(trailId, state);
    } else if (command.type === "pause-queue") {
      state.queuePaused = true;
      emitInteractionState(trailId, state);
    } else if (command.type === "interrupt") {
      state.queuePaused = true;
      const interrupts = state.active !== undefined && command.turnId === state.active.turnId;
      if (interrupts) {
        state.phase = "interrupting";
        effect = "interrupted";
      }
      emitInteractionState(trailId, state);
      if (interrupts) await agent.abort(trailId);
    }
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    return Object.freeze(
      createConditionalObject({
        effect,
        snapshot: interactionSnapshot(trailId, state),
      } as const)
        .addOptional(!(restoredText === undefined) ? { restoredText } : undefined)
        .addOptional(!(intentId === undefined) ? { intentId } : undefined)
        .finish(),
    );
  };
  const holdQueue: NoesisRuntime["holdQueue"] = (trailId, listener) => {
    const state = interactionState(trailId);
    state.holds += 1;
    listener({ type: "held", alreadyPaused: state.queuePaused && state.pending.length > 0 });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.holds -= 1;
      emitInteractionState(trailId, state);
      scheduleInteractionDrain(trailId, state);
    };
  };
  const signIns = createSignIns({
    ask: async () => ({ action: "cancel" }),
    signIn: async () => {
      throw new Error("Nothing to sign in to.");
    },
  });
  return Object.freeze<TestNoesisRuntime>({
    handshake: Object.freeze({
      protocolVersion: PROTOCOL_VERSION,
      home: "/test/noesis-home",
      instanceId: "instance_test",
      agentName: agent.name,
      agentDefaults: Object.freeze({
        provider: "test-provider",
        model: "test-model",
        thinkingLevel: "off",
      }),
    }),
    trustProject: async () => undefined,
    startTrail,
    listTrails,
    listTrailSummaries,
    getTrail: async (trailId: string) => getTrail(trailId),
    getTranscript,
    interact,
    holdQueue,
    inspectInteraction,
    readSession: async (trailId: string) =>
      await events.read(trailId, async () => ({
        trail: getTrail(trailId),
        transcript: await getTranscript(trailId),
        interaction: interactionSnapshot(trailId),
      })),
    followSession: events.follow,
    listRequests: requests.listRequests,
    followRequests: requests.followRequests,
    answerRequest: requests.answerRequest,
    proposeReviewRule: async () => ({ status: "unavailable", message: "There is no reviewer." }),
    readServerState: async () => {
      throw new Error("There is no server.");
    },
    listTriggers: async () => [],
    listTriggerRuns: async () => [],
    updateTrigger: async () => undefined,
    checkTrigger: async () => [],
    setTriggerEnabled: async () => undefined,
    runTrigger: async () => ({ status: "nothing_new" }),
    markTriggerRead: async () => undefined,
    pauseUnattended: async () => undefined,
    resumeUnattended: async () => undefined,
    followUnattended: (listener) => {
      listener({ unread: [] });
      return () => undefined;
    },
    resumeTrail,
    moveTrail,
    listProjects: async () => [],
    deleteTrail,
    discardTrailIfEmpty,
    forkTrail,
    runTurn,
    compact: async () => undefined,
    setTrailThinkingLevel: async (trailId, thinkingLevel) => {
      const stored = getStored(trailId);
      return replaceState(stored, Object.freeze({ ...stored.state, thinkingLevel }));
    },
    inspectContext: async () => {
      throw new Error("No context has been prepared for this session.");
    },
    readSubAgents: async () => Object.freeze({ sequence: 0, agents: Object.freeze([]) }),
    inspectSubAgent: async (_sessionId: string, agentId: string) => {
      throw new Error(`Subagent not found: ${agentId}`);
    },
    getSubAgentTranscript: async () => Object.freeze([]),
    followSubAgents: () => () => undefined,
    listSkills: async () => Object.freeze([]),
    inspectSkill: async () => undefined,
    listPrograms: async () => Object.freeze([]),
    inspectProgram: async () => undefined,
    listExecutions: async () => Object.freeze([]),
    inspectExecution: async () => undefined,
    listModelRoutes: async () => Object.freeze([]),
    refreshModelRoutes: async () => Object.freeze([]),
    providerAuthStatus: async (provider: string) =>
      Object.freeze({ provider, configured: true, source: "environment" }),
    disconnectProvider: async (provider: string) =>
      Object.freeze({ provider, configured: false, source: "none" }),
    signIn: signIns.signIn,
    cancelSignIn: signIns.cancelSignIn,
    listLearningActivity: async () => Object.freeze([]),
    inspectLearning: async () => Object.freeze({ activity: Object.freeze([]) }),
    inspectLearningAudit: async () => {
      throw new Error("The learning ledger is empty.");
    },
    reflect: async () => Object.freeze({ status: "nothing_new" }),
    compareReflection: async () => undefined,
    manageCapability: async () => {
      throw new Error("There is no Capability to manage.");
    },
    waitForLearningActivity: async () => undefined,
    listSurfaces: async () => [],
    setSurfaceOwner: async () => undefined,
    receiveFromSurface: async () => ({ status: "refused", reason: "no-owner" }),
    followSurface: () => () => undefined,
    settleSurfaceMessage: async () => undefined,
    listIntegrations: async () => ({
      installed: [],
      available: [],
      project: { directory: "/project", trusted: true },
    }),
    changeIntegration: async () => {
      throw new Error("There is no integration to change.");
    },
    listMcpServers: async () => Object.freeze([]),
    inspectMcpServer: async () => undefined,
    mutateMcp: async () => {
      throw new Error("There is no MCP server to change.");
    },
    get resumedTrailIds() {
      return Object.freeze([...resumedTrailIds]);
    },
    get failedTurnCount() {
      return failedTurnCount;
    },
  });
}
