import type { AgentContextInspection, AgentThinkingLevel, SubAgentInspection } from "@noesis/agent-types";
import type { SessionFrame, SessionView, SubAgentFrame, SubAgentView } from "./events.ts";
import type { ProtocolHandshake } from "./handshake.ts";
import type {
  InteractionCommand,
  InteractionDispatchOptions,
  InteractionDispatchResult,
  InteractionSnapshot,
  QueueHoldFrame,
} from "./interaction.ts";
import type {
  CapabilityManagementIntent,
  CapabilityManagementResult,
  LearningActivitySummary,
  LearningAuditSnapshot,
  LearningInspection,
  ReflectResult,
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
import type { IntegrationChange, IntegrationList } from "./integrations.ts";
import type { ModelRoute, ProviderAuthStatus } from "./models.ts";
import type { ClientRequest, RequestAnswer, RequestAnswerResult, ReviewRuleProposal } from "./requests.ts";
import type {
  ListTrailsInput,
  RuntimeTranscriptEntry,
  StartTrailInput,
  TrailState,
  TrailSummary,
} from "./sessions.ts";
import type { SignInFrame, SignInTarget } from "./sign-in.ts";
import type {
  SurfaceFrame,
  SurfaceInbound,
  SurfaceReceipt,
  SurfaceSettlement,
  SurfaceSummary,
} from "./surfaces.ts";
import type {
  RunTriggerResult,
  TriggerChange,
  TriggerCheckStep,
  TriggerRun,
  TriggerSummary,
  UnattendedState,
} from "./triggers.ts";
import type { ServerState } from "./wire.ts";

/** The members that send frames until stopped. Every other member besides the handshake is a request. */
export type ClientPortStream =
  | "followSession"
  | "followRequests"
  | "followSubAgents"
  | "followUnattended"
  | "followSurface"
  | "holdQueue"
  | "signIn";
export type ClientPortRequest = Exclude<keyof NoesisClientPort, ClientPortStream | "handshake">;
/** Anything a request can resolve to, and anything a stream can send. */
export type ClientPortResult = Awaited<ReturnType<NoesisClientPort[ClientPortRequest]>>;
export type ClientPortFrame =
  | SessionFrame
  | SubAgentFrame
  | SignInFrame
  | QueueHoldFrame
  | UnattendedState
  | SurfaceFrame
  | readonly ClientRequest[];

/**
 * Everything a client can ask of a Noesis runtime. Any number of clients may hold one port, and a
 * client may live in another process. So besides the handshake, every member is one of two things:
 *
 * - a request: JSON arguments in, a promise of a JSON result out;
 * - a stream, `signIn`, `holdQueue` and every `follow…`: JSON frames to a listener until the client
 *   calls the returned stop.
 *
 * Each session works in one project. A member that takes a session answers for that project, so a
 * client never has to say where a session is. A client need not share the runtime's disk: the one
 * path it names is the project directory.
 */
export interface NoesisClientPort {
  readonly handshake: ProtocolHandshake;

  /**
   * Trusts what the directory's own files select: its skills and its MCP servers. It holds until the
   * runtime stops, and only a client on the runtime's machine may grant it.
   */
  readonly trustProject: (directory: string) => Promise<void>;

  readonly startTrail: (input: StartTrailInput) => Promise<TrailState>;
  /** The directories the saved sessions work in that still exist, most recently used first. */
  readonly listProjects: () => Promise<readonly string[]>;
  /**
   * Sessions of one project, or of every project when no directory is given. Newest activity first.
   * Those that triggers started are a list of their own.
   */
  readonly listTrailSummaries: (input?: ListTrailsInput) => Promise<readonly TrailSummary[]>;
  readonly getTrail: (trailId: string) => Promise<TrailState>;
  /** Loads the SQLite-authoritative conversation and action projection for this session. */
  readonly getTranscript: (trailId: string) => Promise<readonly RuntimeTranscriptEntry[]>;
  /**
   * Opens a session to continue it. One whose turn is running in this runtime opens as it is, so a
   * second client can join. One left running by a process that died is refused, and so is one whose
   * directory is gone, with the code `directory-missing`.
   */
  readonly resumeTrail: (trailId: string) => Promise<TrailState>;
  /**
   * Continues a session in another directory because the one it worked in no longer exists, for
   * example after the project was renamed. Its past turns keep the directory they ran in.
   */
  readonly moveTrail: (trailId: string, directory: string) => Promise<TrailState>;
  /** Removes an idle session from resumable/searchable history while preserving referenced audit evidence. */
  readonly deleteTrail: (trailId: string) => Promise<void>;
  /**
   * Removes the session only when it has no visible conversation or recoverable queued work, and no
   * client follows it. A client stops its own follow first.
   */
  readonly discardTrailIfEmpty: (trailId: string) => Promise<boolean>;
  readonly forkTrail: (trailId: string, title?: string) => Promise<TrailState>;
  readonly setTrailThinkingLevel: (trailId: string, thinkingLevel: AgentThinkingLevel) => Promise<TrailState>;
  /** Queued messages wait until it ends. It goes on when the client that asked leaves. */
  readonly compact: (trailId: string, focus?: string) => Promise<void>;
  readonly inspectContext: (sessionId: string) => Promise<AgentContextInspection>;

  readonly interact: (
    trailId: string,
    command: InteractionCommand,
    options?: InteractionDispatchOptions,
  ) => Promise<InteractionDispatchResult>;
  /**
   * Keeps queued messages from starting until the returned function is called or the client goes
   * away, for example while a person picks the session they should go to.
   */
  readonly holdQueue: (sessionId: string, listener: (frame: QueueHoldFrame) => void) => () => void;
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
  /**
   * Asks for the sentence that would let the trigger behind a waiting action do this again without
   * asking. It changes nothing. The same request gets the same sentence.
   */
  readonly proposeReviewRule: (requestId: string) => Promise<ReviewRuleProposal>;

  /** Reads the subagents of the session's project, with the sequence number to follow them from. */
  readonly readSubAgents: (sessionId: string) => Promise<SubAgentView>;
  readonly inspectSubAgent: (
    sessionId: string,
    agentId: string,
    taskId?: string,
  ) => Promise<SubAgentInspection>;
  readonly getSubAgentTranscript: (
    sessionId: string,
    agentId: string,
    taskId?: string,
  ) => Promise<readonly RuntimeTranscriptEntry[]>;
  /** Follows every subagent of the session's project, with the same rules as `followSession`. */
  readonly followSubAgents: (
    sessionId: string,
    listener: (frame: SubAgentFrame) => void,
    after?: number,
  ) => () => void;

  /** What the server does now. It fails for a runtime that is no server. */
  readonly readServerState: () => Promise<ServerState>;

  /**
   * Every file in the home's `triggers` folder, also those that cannot run, by name. After them come
   * the ones whose file is gone, for as long as there is a record of their runs.
   */
  readonly listTriggers: () => Promise<readonly TriggerSummary[]>;
  /** The last runs of one trigger, newest first, also of one whose file is gone. */
  readonly listTriggerRuns: (name: string, limit?: number) => Promise<readonly TriggerRun[]>;
  /** Changes one thing in the trigger's file. */
  readonly updateTrigger: (name: string, change: TriggerChange) => Promise<void>;
  /**
   * Looks at everything a trigger needs to run, without running it. A webhook gets a signed delivery
   * that it checks and drops.
   */
  readonly checkTrigger: (name: string) => Promise<readonly TriggerCheckStep[]>;
  /** Writes `enabled` in the trigger's file. */
  readonly setTriggerEnabled: (name: string, enabled: boolean) => Promise<void>;
  /**
   * Starts one run now, also when the trigger is off. It is refused while triggers are paused and
   * while the trigger's last run still goes.
   */
  readonly runTrigger: (name: string) => Promise<RunTriggerResult>;
  /**
   * Marks the newest result of a trigger as read, or the one of a run, or without a name everything
   * that triggers left. An action that waits for the user stays.
   */
  readonly markTriggerRead: (name?: string, runId?: number) => Promise<void>;
  /** Stops every running turn that nobody started by hand, drops the queued ones, and starts no more. */
  readonly pauseUnattended: () => Promise<void>;
  /** Lets triggers fire again. What was due in between is not made up for. */
  readonly resumeUnattended: () => Promise<void>;
  /**
   * Sends the whole state now and again after every change. Reading a session marks what it has for
   * the user as read, and so does a turn the user starts there.
   */
  readonly followUnattended: (listener: (state: UnattendedState) => void) => () => void;

  readonly listSkills: (sessionId: string) => Promise<readonly SkillSummary[]>;
  readonly inspectSkill: (sessionId: string, name: string) => Promise<SkillDetail | undefined>;
  readonly listPrograms: (sessionId: string) => Promise<readonly ProgramSummary[]>;
  readonly inspectProgram: (
    sessionId: string,
    mode: "script" | "workflow",
    name: string,
  ) => Promise<ProgramDetail | undefined>;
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
  /**
   * Starts a reflection pass over the turns since the last one, in a session of its own. A dry run
   * carries out none of its decisions and can read from an earlier time on.
   */
  readonly reflect: (request?: { readonly dryRun?: { readonly since?: string } }) => Promise<ReflectResult>;
  /**
   * What a dry run decided, next to what per-turn reflection recorded for the same turns. Undefined
   * while the dry run still works.
   */
  readonly compareReflection: (sessionId: string) => Promise<string | undefined>;
  readonly manageCapability: (intent: CapabilityManagementIntent) => Promise<CapabilityManagementResult>;
  readonly waitForLearningActivity: (
    sessionId: string,
    jobId: string,
  ) => Promise<LearningActivitySummary | undefined>;

  /** The global MCP servers and those of the session's project. */
  readonly listMcpServers: (sessionId: string) => Promise<readonly McpServerSummary[]>;
  readonly inspectMcpServer: (
    sessionId: string,
    scope: McpScope,
    name: string,
  ) => Promise<McpServerDetail | undefined>;
  readonly mutateMcp: (sessionId: string, intent: McpMutationIntent) => Promise<McpMutationResult>;
  /** The global integrations and those of the session's project. */
  readonly listIntegrations: (sessionId: string) => Promise<IntegrationList>;
  readonly changeIntegration: (
    sessionId: string,
    change: IntegrationChange,
  ) => Promise<{ readonly message: string }>;

  /** The surfaces of the installed global integrations. */
  readonly listSurfaces: () => Promise<readonly SurfaceSummary[]>;
  /**
   * Says which account on a surface is the user, or with null that none is. Only a client on the
   * runtime's machine may. Messages that still wait for another owner fail, and the surface starts again.
   */
  readonly setSurfaceOwner: (surface: string, owner: string | null) => Promise<void>;
  /**
   * Takes what the owner wrote to a surface as their message in the session it belongs to: the one
   * that sent the message it answers, else the one of its conversation, else a new one.
   */
  readonly receiveFromSurface: (surface: string, message: SurfaceInbound) => Promise<SurfaceReceipt>;
  /** Sends the owner and the messages that wait for this surface, and then each new one. */
  readonly followSurface: (surface: string, listener: (frame: SurfaceFrame) => void) => () => void;
  /** Says what became of one message. Saying it again changes nothing. */
  readonly settleSurfaceMessage: (messageId: string, settlement: SurfaceSettlement) => Promise<void>;
}
