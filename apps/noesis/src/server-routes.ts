import {
  ComposerAttachmentInputSchema,
  ComposerAttachmentSchema,
  ComposerFileInputSchema,
} from "@noesis/domain";
import type {
  ClientPortFrame,
  ClientPortRequest,
  ClientPortResult,
  ClientPortStream,
  NoesisClientPort,
} from "@noesis/protocol";
import { MAX_TRIGGER_RUNS } from "@noesis/protocol";
import { z } from "zod";
import { MAX_DESCRIPTION_CHARACTERS, TriggerNotifySchema } from "./trigger-files.ts";

/** A call to the client port whose arguments were checked and that has not started yet. */
export type ServerCall =
  | { readonly kind: "request"; readonly run: () => Promise<ClientPortResult> }
  | { readonly kind: "stream"; readonly start: (send: (frame: ClientPortFrame) => void) => () => void };

/** BOUNDARY: One member of the port. Checks the arguments a client sent and throws for bad ones. */
export type ServerRoute = (input: unknown) => ServerCall;

/** Fails to compile when the schema turns down something the port's own type allows. */
type Covers<Input, Schema extends z.ZodType> = Input extends z.output<Schema> ? unknown : never;

function request<Input extends readonly unknown[], Schema extends z.ZodType<Input>>(
  call: (...input: Input) => Promise<ClientPortResult>,
  schema: Schema & Covers<Input, Schema>,
): ServerRoute {
  return (input) => {
    const checked: Input = schema.parse(input);
    return { kind: "request", run: async () => await call(...checked) };
  };
}

function stream<Input extends readonly unknown[]>(
  start: (send: (frame: ClientPortFrame) => void, ...input: Input) => () => void,
  schema: z.ZodType<Input>,
): ServerRoute {
  return (input) => {
    const checked = schema.parse(input);
    return { kind: "stream", start: (send) => start(send, ...checked) };
  };
}

const id = z.string().min(1);
const none = z.tuple([]);
const oneId = z.tuple([id]);
const sequence = z.number().int().nonnegative();
const thinkingLevel = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const texts = z.array(z.string()).readonly();

const attachments = z
  .array(z.union([ComposerAttachmentInputSchema, ComposerFileInputSchema, ComposerAttachmentSchema]))
  .readonly()
  .exactOptional();
const interactionCommand = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.enum(["submit", "enqueue"]),
    intentId: id.max(200).exactOptional(),
    text: z.string(),
    attachments,
  }),
  z.strictObject({ type: z.literal("steer"), text: z.string().exactOptional(), attachments }),
  z.strictObject({ type: z.literal("reroute-pending"), sourceSessionId: id, intentIds: texts }),
  z.strictObject({ type: z.enum(["restore-newest", "resume-queue", "pause-queue"]) }),
  z.strictObject({ type: z.literal("take-back"), intentId: id }),
  z.strictObject({ type: z.literal("interrupt"), turnId: id }),
]);

const declined = z.strictObject({ action: z.enum(["decline", "cancel"]) });
const cancelled = z.strictObject({ action: z.literal("cancel") });
const requestAnswer = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("form"),
    result: z.union([
      z.strictObject({
        action: z.literal("accept"),
        values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), texts])),
      }),
      declined,
    ]),
  }),
  z.strictObject({
    kind: z.literal("url"),
    result: z.strictObject({ action: z.enum(["accept", "decline", "cancel"]) }),
  }),
  z.strictObject({ kind: z.literal("provider-sign-in"), result: cancelled }),
  z.strictObject({
    kind: z.literal("sign-in-prompt"),
    result: z.union([z.strictObject({ action: z.literal("accept"), value: z.string() }), cancelled]),
  }),
  z.strictObject({
    kind: z.literal("open-url"),
    result: z.strictObject({ action: z.literal("accept") }),
  }),
  z.strictObject({
    kind: z.literal("action"),
    result: z.union([
      z.strictObject({ action: z.literal("approve"), keepRule: z.literal(true).exactOptional() }),
      z.strictObject({ action: z.literal("deny"), reason: z.string().max(2_000).exactOptional() }),
    ]),
  }),
  z.strictObject({ kind: z.literal("unpresentable"), message: z.string() }),
]);

const mcpScope = z.enum(["global", "project"]);
const mcpServer = { scope: mcpScope, name: id };
const integrationChange = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("install"), name: id }),
  z.strictObject({
    type: z.literal("configure"),
    directory: id,
    enabled: z.boolean().exactOptional(),
    settings: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), texts]).nullable())
      .readonly()
      .exactOptional(),
  }),
  z.strictObject({ type: z.literal("remove"), directory: id }),
]);
/** Text of a surface's own choosing that names a conversation, a message, or an account there. */
const surfaceText = id.max(500);
const surfaceInbound = z.strictObject({
  conversation: surfaceText,
  messageId: surfaceText,
  sender: surfaceText,
  text: z.string().min(1).max(100_000),
  replyTo: surfaceText.exactOptional(),
});
const surfaceSettlement = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("delivered"),
    conversation: surfaceText,
    platformIds: z.array(surfaceText).min(1).max(1000).readonly(),
  }),
  z.strictObject({ status: z.literal("failed"), error: z.string().min(1).max(2_000) }),
]);
const mcpMutation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.enum(["add-local", "edit-local"]), ...mcpServer, command: texts }),
  z.strictObject({
    type: z.enum(["add-remote", "edit-remote"]),
    ...mcpServer,
    url: z.string(),
    oauth: z.boolean(),
  }),
  z.strictObject({ type: z.enum(["logout", "reconnect", "remove"]), ...mcpServer }),
  z.strictObject({ type: z.literal("set-enabled"), ...mcpServer, enabled: z.boolean() }),
  z.strictObject({ type: z.literal("reload") }),
]);
const signInTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("provider"), providerId: id, requestId: id.exactOptional() }),
  z.strictObject({ kind: z.literal("mcp"), sessionId: id, ...mcpServer }),
]);

const triggerChange = z.union([
  z.strictObject({ name: id }),
  z.strictObject({ description: z.string().max(MAX_DESCRIPTION_CHARACTERS) }),
  z.strictObject({ notify: TriggerNotifySchema }),
]);

const binding = { capabilityId: id, expectedBindingRevision: z.number().int() };
const capabilityIntent = z.union([
  z.strictObject({ type: z.enum(["pause", "resume"]), ...binding }),
  z.strictObject({
    type: z.literal("set-activation-mode"),
    ...binding,
    mode: z.enum(["relevant", "always"]),
  }),
  z.strictObject({ type: z.literal("set-scope"), ...binding, scope: z.literal("global") }),
  z.strictObject({
    type: z.literal("set-scope"),
    ...binding,
    scope: z.enum(["session", "project"]),
    sessionId: id,
  }),
  z.strictObject({
    type: z.literal("restore"),
    ...binding,
    target: z.strictObject({
      kind: z.literal("capability_revision"),
      capabilityId: id,
      capabilityRevisionId: id,
      bundleDigest: id,
    }),
  }),
  z.strictObject({ type: z.enum(["approve", "deny"]), gateRequestId: id }),
  z.strictObject({ type: z.literal("change"), gateRequestId: id, instruction: z.string() }),
]);

/** Every member of the port besides the handshake, with a check of the arguments it is sent. */
export function createServerRoutes(port: NoesisClientPort) {
  return {
    trustProject: request(port.trustProject, oneId),
    startTrail: request(
      port.startTrail,
      z.tuple([
        z.strictObject({
          title: z.string(),
          directory: id.exactOptional(),
          provider: z.string().exactOptional(),
          model: z.string().exactOptional(),
          thinkingLevel: thinkingLevel.exactOptional(),
        }),
      ]),
    ),
    listProjects: request(port.listProjects, none),
    listTrailSummaries: request(
      port.listTrailSummaries,
      z.tuple([
        z
          .strictObject({
            directory: id.exactOptional(),
            startedBy: z.literal("trigger").exactOptional(),
            limit: z.number().int().positive().exactOptional(),
          })
          .optional(),
      ]),
    ),
    getTrail: request(port.getTrail, oneId),
    getTranscript: request(port.getTranscript, oneId),
    resumeTrail: request(port.resumeTrail, oneId),
    moveTrail: request(port.moveTrail, z.tuple([id, id])),
    deleteTrail: request(port.deleteTrail, oneId),
    discardTrailIfEmpty: request(port.discardTrailIfEmpty, oneId),
    forkTrail: request(port.forkTrail, z.tuple([id, z.string().optional()])),
    setTrailThinkingLevel: request(port.setTrailThinkingLevel, z.tuple([id, thinkingLevel])),
    compact: request(port.compact, z.tuple([id, z.string().optional()])),
    inspectContext: request(port.inspectContext, oneId),
    interact: request(
      port.interact,
      z.tuple([
        id,
        interactionCommand,
        z.strictObject({ thinkingLevel: thinkingLevel.exactOptional() }).optional(),
      ]),
    ),
    holdQueue: stream((send, sessionId) => port.holdQueue(sessionId, send), oneId),
    inspectInteraction: request(port.inspectInteraction, oneId),
    readSession: request(port.readSession, oneId),
    followSession: stream(
      (send, sessionId, after?: number) => port.followSession(sessionId, send, after),
      z.tuple([id, sequence.optional()]),
    ),
    listRequests: request(port.listRequests, none),
    followRequests: stream(port.followRequests, z.tuple([id.optional()])),
    answerRequest: request(port.answerRequest, z.tuple([id, requestAnswer, id.optional()])),
    proposeReviewRule: request(port.proposeReviewRule, oneId),
    readSubAgents: request(port.readSubAgents, oneId),
    inspectSubAgent: request(port.inspectSubAgent, z.tuple([id, id, id.optional()])),
    getSubAgentTranscript: request(port.getSubAgentTranscript, z.tuple([id, id, id.optional()])),
    followSubAgents: stream(
      (send, sessionId, after?: number) => port.followSubAgents(sessionId, send, after),
      z.tuple([id, sequence.optional()]),
    ),
    readServerState: request(port.readServerState, none),
    listTriggers: request(port.listTriggers, none),
    listTriggerRuns: request(
      port.listTriggerRuns,
      z.tuple([id, z.number().int().positive().max(MAX_TRIGGER_RUNS).optional()]),
    ),
    updateTrigger: request(port.updateTrigger, z.tuple([id, triggerChange])),
    checkTrigger: request(port.checkTrigger, oneId),
    setTriggerEnabled: request(port.setTriggerEnabled, z.tuple([id, z.boolean()])),
    runTrigger: request(port.runTrigger, oneId),
    markTriggerRead: request(port.markTriggerRead, z.tuple([id.optional(), sequence.optional()])),
    pauseUnattended: request(port.pauseUnattended, none),
    resumeUnattended: request(port.resumeUnattended, none),
    followUnattended: stream(port.followUnattended, none),
    listSkills: request(port.listSkills, oneId),
    inspectSkill: request(port.inspectSkill, z.tuple([id, id])),
    listPrograms: request(port.listPrograms, oneId),
    inspectProgram: request(port.inspectProgram, z.tuple([id, z.enum(["script", "workflow"]), id])),
    listExecutions: request(port.listExecutions, oneId),
    inspectExecution: request(port.inspectExecution, z.tuple([id, id])),
    listModelRoutes: request(port.listModelRoutes, none),
    refreshModelRoutes: request(port.refreshModelRoutes, none),
    providerAuthStatus: request(port.providerAuthStatus, oneId),
    disconnectProvider: request(port.disconnectProvider, oneId),
    signIn: stream((send, target) => port.signIn(target, send), z.tuple([signInTarget])),
    cancelSignIn: request(port.cancelSignIn, oneId),
    listLearningActivity: request(port.listLearningActivity, oneId),
    inspectLearning: request(port.inspectLearning, oneId),
    inspectLearningAudit: request(port.inspectLearningAudit, oneId),
    reflect: request(
      port.reflect,
      z.tuple([
        z
          .strictObject({
            dryRun: z.strictObject({ since: z.iso.datetime().exactOptional() }).exactOptional(),
          })
          .optional(),
      ]),
    ),
    compareReflection: request(port.compareReflection, oneId),
    manageCapability: request(port.manageCapability, z.tuple([capabilityIntent])),
    waitForLearningActivity: request(port.waitForLearningActivity, z.tuple([id, id])),
    listMcpServers: request(port.listMcpServers, oneId),
    inspectMcpServer: request(port.inspectMcpServer, z.tuple([id, mcpScope, id])),
    mutateMcp: request(port.mutateMcp, z.tuple([id, mcpMutation])),
    listIntegrations: request(port.listIntegrations, oneId),
    changeIntegration: request(port.changeIntegration, z.tuple([id, integrationChange])),
    listSurfaces: request(port.listSurfaces, none),
    setSurfaceOwner: request(port.setSurfaceOwner, z.tuple([id.max(64), surfaceText.nullable()])),
    receiveFromSurface: request(port.receiveFromSurface, z.tuple([id.max(64), surfaceInbound])),
    followSurface: stream((send, surface) => port.followSurface(surface, send), z.tuple([id.max(64)])),
    settleSurfaceMessage: request(port.settleSurfaceMessage, z.tuple([id, surfaceSettlement])),
  } satisfies Record<ClientPortRequest | ClientPortStream, ServerRoute>;
}
