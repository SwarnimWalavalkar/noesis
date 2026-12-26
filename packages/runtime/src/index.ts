import type {
  AgentContextUsage,
  AgentAssistantMessageBoundary,
  AgentRuntimeEvent,
  AgentThinkingLevel,
  FrozenTurnPlan,
} from "@noesis/agent-types";
import type { ContextSnapshot } from "@noesis/context";
import type { NoesisClientPort, TrailState } from "@noesis/protocol";

export * from "./capability-coordinator.ts";
export * from "./turn-intelligence.ts";
export * from "./turn-settlement.ts";
export * from "./transcript.ts";
export * from "./turn-interaction.ts";
export * from "./session-events.ts";
export * from "./client-requests.ts";
export * from "./sign-ins.ts";
export * from "./scheduled-execution.ts";
export * from "./session-compaction.ts";
export * from "./subagent-supervisor.ts";

export interface RunTurnOptions {
  readonly onEvent?: (event: AgentRuntimeEvent) => void;
  readonly thinkingLevel?: AgentThinkingLevel;
}

export interface TurnResult {
  readonly outcome: "completed" | "aborted";
  readonly output: string;
  readonly context: ContextSnapshot;
  readonly usedCapabilities: Readonly<Record<string, number>>;
  readonly contextUsage?: AgentContextUsage;
  readonly frozenTurnPlan?: FrozenTurnPlan;
  readonly assistantMessages?: readonly AgentAssistantMessageBoundary[];
}

/**
 * Adapter-neutral product runtime interface. The application composition root provides the only
 * production implementation; tests may supply narrow in-memory adapters at this seam.
 */
export interface NoesisRuntime extends NoesisClientPort {
  readonly listTrails: () => readonly TrailState[];
}

export * from "./attachments.ts";
