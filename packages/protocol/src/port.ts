import type {
  AgentContextInspection,
  AgentThinkingLevel,
  SubAgentInspection,
  SubAgentRuntimeEvent,
  SubAgentSummary,
} from "@noesis/agent-types";
import type { SessionFrame, SessionView } from "./events.ts";
import type { ProtocolHandshake } from "./handshake.ts";
import type {
  InteractionCommand,
  InteractionDispatchOptions,
  InteractionDispatchResult,
  InteractionSnapshot,
} from "./interaction.ts";
import type {
  CapabilityManagementIntent,
  CapabilityManagementResult,
  LearningActivitySummary,
  LearningAuditSnapshot,
  LearningInspection,
} from "./learning.ts";
import type {
  ExecutionDetail,
  ExecutionSummary,
  ProgramDetail,
  ProgramSummary,
  SkillDetail,
  SkillSummary,
} from "./library.ts";
import type {
  McpMutationIntent,
  McpMutationResult,
  McpScope,
  McpServerDetail,
  McpServerSummary,
} from "./mcp.ts";
import type { ModelRoute, ProviderAuthCallbacks, ProviderAuthStatus } from "./models.ts";
import type { ClientRequest, RequestAnswer, RequestAnswerResult } from "./requests.ts";
import type {
  RuntimeAgentDefaults,
  RuntimeTranscriptEntry,
  StartTrailInput,
  TrailState,
  TrailSummary,
} from "./sessions.ts";

/** Everything a client can ask of a Noesis runtime. Any number of clients may hold one port. */
export interface NoesisClientPort {
  readonly handshake: ProtocolHandshake;
  readonly agentDefaults: RuntimeAgentDefaults;
  readonly home?: string;
  readonly agentName?: string;

  readonly startTrail: (input: StartTrailInput) => Promise<TrailState>;
  /** Returns at most SESSION_PICKER_LIMIT sessions, newest activity first. */
  readonly listTrailSummaries: () => readonly TrailSummary[];
  readonly getTrail: (trailId: string) => TrailState;
  /** Loads the SQLite-authoritative conversation and action projection for this session. */
  readonly getTranscript: (trailId: string) => Promise<readonly RuntimeTranscriptEntry[]>;
  readonly resumeTrail: (trailId: string) => Promise<TrailState>;
  /** Removes an idle session from resumable/searchable history while preserving referenced audit evidence. */
  readonly deleteTrail: (trailId: string) => Promise<void>;
  /** Removes the session only when it has no visible conversation or recoverable queued work. */
  readonly discardTrailIfEmpty: (trailId: string) => Promise<boolean>;
  readonly forkTrail: (trailId: string, title?: string) => Promise<TrailState>;
  readonly setTrailThinkingLevel?: (
    trailId: string,
    thinkingLevel: AgentThinkingLevel,
  ) => Promise<TrailState>;
  readonly compact: (trailId: string, focus?: string) => Promise<void>;
  readonly inspectContext?: (sessionId: string) => Promise<AgentContextInspection>;

  readonly interact: (
    trailId: string,
    command: InteractionCommand,
    options?: InteractionDispatchOptions,
  ) => Promise<InteractionDispatchResult>;
  readonly inspectInteraction: (trailId: string) => Promise<InteractionSnapshot>;
  /** Reads a session together with the sequence number to follow it from. */
  readonly readSession: (sessionId: string) => Promise<SessionView>;
  /**
   * Follows one session until the returned function is called. With `after`, first sends the events
   * that came after that sequence number. Without it, sends only what happens from now on.
   */
  readonly followSession: (
    sessionId: string,
    listener: (frame: SessionFrame) => void,
    after?: number,
  ) => () => void;

  /** Questions waiting for a person, oldest first. */
  readonly listRequests: () => Promise<readonly ClientRequest[]>;
  /** Sends the waiting requests now and again after every change. */
  readonly followRequests: (listener: (pending: readonly ClientRequest[]) => void) => () => void;
  /** The first answer wins. A later one is told the request is already settled. */
  readonly answerRequest: (requestId: string, answer: RequestAnswer) => Promise<RequestAnswerResult>;

  readonly listSubAgents: () => Promise<readonly SubAgentSummary[]>;
  readonly inspectSubAgent: (agentId: string, taskId?: string) => Promise<SubAgentInspection>;
  readonly getSubAgentTranscript: (
    agentId: string,
    taskId?: string,
  ) => Promise<readonly RuntimeTranscriptEntry[]>;
  readonly subscribeSubAgents: (listener: (event: SubAgentRuntimeEvent) => void) => () => void;

  readonly listSkills?: () => Promise<readonly SkillSummary[]>;
  readonly inspectSkill?: (name: string) => Promise<SkillDetail | undefined>;
  readonly listPrograms?: () => Promise<readonly ProgramSummary[]>;
  readonly inspectProgram?: (mode: "script" | "workflow", name: string) => Promise<ProgramDetail | undefined>;
  readonly listExecutions?: (sessionId: string) => Promise<readonly ExecutionSummary[]>;
  readonly inspectExecution?: (
    sessionId: string,
    executionId: string,
  ) => Promise<ExecutionDetail | undefined>;

  readonly listModelRoutes?: () => readonly ModelRoute[];
  readonly refreshModelRoutes?: (signal?: AbortSignal) => Promise<readonly ModelRoute[]>;
  readonly providerAuthStatus?: (providerId: string) => Promise<ProviderAuthStatus>;
  readonly authenticateProvider?: (
    providerId: string,
    callbacks: ProviderAuthCallbacks,
  ) => Promise<ProviderAuthStatus>;
  readonly disconnectProvider?: (providerId: string) => Promise<ProviderAuthStatus>;

  readonly listLearningActivity?: (sessionId: string) => Promise<readonly LearningActivitySummary[]>;
  readonly inspectLearning?: (sessionId: string) => Promise<LearningInspection>;
  readonly inspectLearningAudit?: (sessionId: string) => Promise<LearningAuditSnapshot>;
  readonly manageCapability?: (intent: CapabilityManagementIntent) => Promise<CapabilityManagementResult>;
  readonly waitForLearningActivity?: (
    sessionId: string,
    jobId: string,
  ) => Promise<LearningActivitySummary | undefined>;

  readonly listMcpServers?: () => Promise<readonly McpServerSummary[]>;
  readonly inspectMcpServer?: (scope: McpScope, name: string) => Promise<McpServerDetail | undefined>;
  readonly mutateMcp?: (intent: McpMutationIntent, signal?: AbortSignal) => Promise<McpMutationResult>;
}
