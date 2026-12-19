import type { AgentContextInspection, AgentThinkingLevel, SubAgentInspection } from "@noesis/agent-types";
import type { SessionFrame, SessionView, SubAgentFrame, SubAgentView } from "./events.ts";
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
import type { ModelRoute, ProviderAuthStatus } from "./models.ts";
import type { ClientRequest, RequestAnswer, RequestAnswerResult } from "./requests.ts";
import type { RuntimeTranscriptEntry, StartTrailInput, TrailState, TrailSummary } from "./sessions.ts";
import type { SignInFrame, SignInTarget } from "./sign-in.ts";

/** The members that send frames until stopped. Every other member besides the handshake is a request. */
export type ClientPortStream = "followSession" | "followRequests" | "followSubAgents" | "signIn";
export type ClientPortRequest = Exclude<keyof NoesisClientPort, ClientPortStream | "handshake">;
/** Anything a request can resolve to, and anything a stream can send. */
export type ClientPortResult = Awaited<ReturnType<NoesisClientPort[ClientPortRequest]>>;
export type ClientPortFrame = SessionFrame | SubAgentFrame | SignInFrame | readonly ClientRequest[];

/**
 * Everything a client can ask of a Noesis runtime. Any number of clients may hold one port, and a
 * client may live in another process. So besides the handshake, every member is one of two things:
 *
 * - a request: JSON arguments in, a promise of a JSON result out;
 * - a stream, `signIn` and every `follow…`: JSON frames to a listener until the client calls the
 *   returned stop.
 */
export interface NoesisClientPort {
  readonly handshake: ProtocolHandshake;

  readonly startTrail: (input: StartTrailInput) => Promise<TrailState>;
  /** Returns at most SESSION_PICKER_LIMIT sessions, newest activity first. */
  readonly listTrailSummaries: () => Promise<readonly TrailSummary[]>;
  readonly getTrail: (trailId: string) => Promise<TrailState>;
  /** Loads the SQLite-authoritative conversation and action projection for this session. */
  readonly getTranscript: (trailId: string) => Promise<readonly RuntimeTranscriptEntry[]>;
  /**
   * Opens a session to continue it. One whose turn is running in this runtime opens as it is, so a
   * second client can join. One left running by a process that died is refused.
   */
  readonly resumeTrail: (trailId: string) => Promise<TrailState>;
  /** Removes an idle session from resumable/searchable history while preserving referenced audit evidence. */
  readonly deleteTrail: (trailId: string) => Promise<void>;
  /**
   * Removes the session only when it has no visible conversation or recoverable queued work, and no
   * client follows it. A client stops its own follow first.
   */
  readonly discardTrailIfEmpty: (trailId: string) => Promise<boolean>;
  readonly forkTrail: (trailId: string, title?: string) => Promise<TrailState>;
  readonly setTrailThinkingLevel: (trailId: string, thinkingLevel: AgentThinkingLevel) => Promise<TrailState>;
  readonly compact: (trailId: string, focus?: string) => Promise<void>;
  readonly inspectContext: (sessionId: string) => Promise<AgentContextInspection>;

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
  /**
   * Sends the waiting requests now and again after every change. A client that shows them to a
   * person passes an id of its own choosing, the same one it answers with.
   */
  readonly followRequests: (
    listener: (pending: readonly ClientRequest[]) => void,
    clientId?: string,
  ) => () => void;
  /**
   * The first answer wins. A later one is told the request is already settled, except that the
   * client whose answer won is told `accepted` again, so it can repeat an answer whose reply was lost.
   */
  readonly answerRequest: (
    requestId: string,
    answer: RequestAnswer,
    clientId?: string,
  ) => Promise<RequestAnswerResult>;

  /** Reads the project's subagents together with the sequence number to follow them from. */
  readonly readSubAgents: () => Promise<SubAgentView>;
  readonly inspectSubAgent: (agentId: string, taskId?: string) => Promise<SubAgentInspection>;
  readonly getSubAgentTranscript: (
    agentId: string,
    taskId?: string,
  ) => Promise<readonly RuntimeTranscriptEntry[]>;
  /** Follows every subagent of the project, with the same rules as `followSession`. */
  readonly followSubAgents: (listener: (frame: SubAgentFrame) => void, after?: number) => () => void;

  readonly listSkills: () => Promise<readonly SkillSummary[]>;
  readonly inspectSkill: (name: string) => Promise<SkillDetail | undefined>;
  readonly listPrograms: () => Promise<readonly ProgramSummary[]>;
  readonly inspectProgram: (mode: "script" | "workflow", name: string) => Promise<ProgramDetail | undefined>;
  readonly listExecutions: (sessionId: string) => Promise<readonly ExecutionSummary[]>;
  readonly inspectExecution: (sessionId: string, executionId: string) => Promise<ExecutionDetail | undefined>;

  readonly listModelRoutes: () => Promise<readonly ModelRoute[]>;
  readonly refreshModelRoutes: () => Promise<readonly ModelRoute[]>;
  readonly providerAuthStatus: (providerId: string) => Promise<ProviderAuthStatus>;
  readonly disconnectProvider: (providerId: string) => Promise<ProviderAuthStatus>;

  /**
   * Signs in to a model provider or an MCP server. This is a stream: its questions arrive as
   * `sign-in-prompt` requests and everything else as frames. Stopping it cancels the sign-in.
   */
  readonly signIn: (target: SignInTarget, listener: (frame: SignInFrame) => void) => () => void;
  /** Cancels a running sign-in. One that already settled is left as it is. */
  readonly cancelSignIn: (signInId: string) => Promise<void>;

  readonly listLearningActivity: (sessionId: string) => Promise<readonly LearningActivitySummary[]>;
  readonly inspectLearning: (sessionId: string) => Promise<LearningInspection>;
  readonly inspectLearningAudit: (sessionId: string) => Promise<LearningAuditSnapshot>;
  readonly manageCapability: (intent: CapabilityManagementIntent) => Promise<CapabilityManagementResult>;
  readonly waitForLearningActivity: (
    sessionId: string,
    jobId: string,
  ) => Promise<LearningActivitySummary | undefined>;

  readonly listMcpServers: () => Promise<readonly McpServerSummary[]>;
  readonly inspectMcpServer: (scope: McpScope, name: string) => Promise<McpServerDetail | undefined>;
  readonly mutateMcp: (intent: McpMutationIntent) => Promise<McpMutationResult>;
}
