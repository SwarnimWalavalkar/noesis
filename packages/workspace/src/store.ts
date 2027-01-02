import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ComposerAttachmentsSchema, composerContentDigest } from "@noesis/domain";
import type { DatabaseRow } from "./database.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream, type Dirent } from "node:fs";
import { link, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  type AgentAddress,
  ScriptProgramManifestSchema,
  WorkflowProgramManifestSchema,
} from "@noesis/agent-types";
import {
  createConditionalObject,
  type ArtifactImportRequest,
  type ActorRef,
  type ArtifactFileRef,
  ArtifactFileRefSchema,
  type ArtifactWriteRequest,
  canonicalJson,
  type DatabaseRowRef,
  type DatabaseTable,
  type DataSensitivity,
  type DefinitionMetadataCommitRequest,
  type DefinitionMetadataCommitResult,
  type DefinitionMetadataPort,
  type DefinitionMetadataRecord,
  type DefinitionPublicationRequest,
  type DefinitionWriteRequest,
  declaredAuthorityFor,
  type EvidenceKind,
  type EvidenceRef,
  EvidenceRefSchema,
  type EvidenceRevisionRef,
  type EvidenceWriteRequest,
  type FileRevisionRef,
  FileRevisionRefSchema,
  sha256,
  type JsonValue,
  JsonValueSchema,
} from "@noesis/domain";
import { z } from "zod";
import { createWorkspaceAuthorityBoundary } from "./authority-state.ts";
import { createDetachedRunStore } from "./detached-runs.ts";
import { createSurfaceStore } from "./surfaces.ts";
import { closeRun, createRunJournalStore } from "./run-journals.ts";
import { createReflectionStateStore, createTurnReadStore } from "./reflection-state.ts";
import { createTriggerStateStore } from "./trigger-state.ts";
import { createBackup, inspectWorkspaceIntegrity } from "./backup.ts";
import { createCapabilityLifecycleStore } from "./capability-lifecycle.ts";
import {
  liveRuntimeOwner,
  openWorkspaceDatabase,
  optionalString,
  parseJson,
  requiredNumber,
  requiredString,
  type WorkspaceDatabase,
} from "./database.ts";
import {
  decodeActionReview,
  decodeCodeExecution,
  decodeAgentMailboxMessage,
  decodeFileRevisionRef,
  decodeMessage,
  decodeModelCall,
  decodeOptional,
  decodeOutcome,
  decodeSearchConfiguration,
  decodeSearchDocument,
  decodeSession,
  decodeSubAgent,
  decodeSubAgentModelCall,
  decodeSubAgentTask,
  decodeSubAgentTimeline,
  decodeToolCall,
  decodeUserIntent,
  decodeWorkflowPhaseRun,
  decodeWorkflowRun,
  JsonRecordSchema,
  SearchConfigurationSchema,
  SensitivitySchema,
} from "./decoders.ts";
import { createProtectedTurnPlanStore } from "./turn-plan-store.ts";
import { createDurableJobStore } from "./jobs.ts";
import { createMcpConnectionCycleAllocator } from "./mcp-connection-cycles.ts";
import {
  initializeWorkspaceDirectories,
  pathInside,
  safeRelativePath,
  workspacePaths,
  workspaceRelative,
} from "./paths.ts";
import { createProtectedWorkspaceRuntime, registerWorkspaceRuntimeInternals } from "./protected-runtime.ts";
import type {
  ActionReviewDecision,
  ActionReviewRecord,
  CanonicalSearchSource,
  AgentMailboxMessageRecord,
  CodeExecutionRecord,
  ContextCheckpointRecord,
  MessageRecord,
  ModelCallRecord,
  NoesisWorkspaceStore,
  OperationalRepositories,
  OutcomeRecord,
  SearchConfiguration,
  SearchDocument,
  SearchSourceScope,
  RecentSessionRecord,
  SessionRecord,
  SubAgentModelCallRecord,
  SubAgentRecord,
  SubAgentTaskRecord,
  SubAgentTimelineRecord,
  ToolCallRecord,
  UserIntentRecord,
  WorkflowPhaseRunRecord,
  WorkflowRunRecord,
  WorkspacePaths,
} from "./types.ts";
export interface WorkspaceStoreOptions {
  readonly now?: () => string;
  readonly createId?: (prefix: string) => string;
  readonly recoverInterruptedOperations?: boolean;
  readonly runtimeOwnerId?: string;
  readonly afterRuntimeOwnerAcquiredForTesting?: () => void;
  readonly afterDefinitionCommitForTesting?: () => void;
}
const ActorSchema = z.strictObject({
  actorId: z.string().min(1),
  kind: z.enum(["user", "noesis", "external_system", "system"]),
});
const SearchSourceScopeSchema = z.enum([
  "session_or_outcome",
  "message",
  "tool_output",
]) satisfies z.ZodType<SearchSourceScope>;
// Conditions on a row of `sessions`, and one on a row of `messages`.
const VISIBLE_SESSION = `(json_type(sessions.metadata_json, '$.deletedAt') IS NULL
  AND json_extract(sessions.metadata_json, '$.kind') IS NOT 'subagent'
  AND json_extract(sessions.metadata_json, '$.hidden') IS NOT 1)`;
const TRIGGER_SESSION = `(json_type(sessions.metadata_json, '$.trigger') IS NOT NULL)`;
const SESSION_HAS_ACTIVITY = `(
  EXISTS(SELECT 1 FROM messages WHERE messages.session_id = sessions.session_id)
  OR EXISTS(SELECT 1 FROM foreground_turns WHERE foreground_turns.session_id = sessions.session_id)
  OR EXISTS(
    SELECT 1 FROM user_intents
    WHERE user_intents.session_id = sessions.session_id AND user_intents.status != 'withdrawn'
  ))`;
const SHOWN_MESSAGE = "json_extract(messages.metadata_json, '$.presentation') IS NOT 'reasoning'";
const SESSION_PREVIEW_CHARACTERS = 500;
const ACTION_REVIEW_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// BOUNDARY: Operational identities canonicalize arbitrary adapter payloads into durable JSON.
const persistedJsonValue = (value: unknown): JsonValue | undefined => {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? undefined : JsonValueSchema.parse(JSON.parse(encoded));
};
const immutableToolCallIdentity = (
  record: ToolCallRecord,
  sequence: number,
  timelineSequence = record.timelineSequence,
) => ({
  toolCallId: record.toolCallId,
  sessionId: record.sessionId,
  turnId: record.turnId ?? null,
  messageId: record.messageId ?? null,
  parentToolCallId: record.parentToolCallId ?? null,
  toolName: record.toolName,
  request: persistedJsonValue(record.request),
  sequence,
  timelineSequence: timelineSequence ?? null,
  sensitivity: record.sensitivity,
  createdAt: record.createdAt,
});
const persistedToolCall = (
  record: ToolCallRecord,
  sequence: number,
  timelineSequence = record.timelineSequence,
) => ({
  ...immutableToolCallIdentity(record, sequence, timelineSequence),
  executionId: record.executionId ?? null,
  update: persistedJsonValue(record.update),
  response: persistedJsonValue(record.response),
  status: record.status,
  completedAt: record.completedAt ?? null,
});
const databaseRef = <Table extends DatabaseTable>(table: Table, rowId: string): DatabaseRowRef<Table> => ({
  kind: "database_row",
  table,
  rowId,
});
function evidenceReferenceIdentity(reference: EvidenceRef): string {
  switch (reference.kind) {
    case "database_row":
      return `${reference.kind}:${reference.table}:${reference.rowId}`;
    case "file_revision":
    case "evidence_revision":
      return `${reference.kind}:${reference.revisionId}`;
    case "artifact_file":
      return `${reference.kind}:${reference.artifactId}`;
  }
}
const PRIMARY_KEY_BY_TABLE = {
  sessions: "session_id",
  messages: "message_id",
  tool_calls: "tool_call_id",
  outcomes: "outcome_id",
  jobs: "job_id",
  working_adjustments: "adjustment_id",
  experiments: "experiment_id",
  experiment_trials: "trial_id",
  feedback_signals: "signal_id",
  experiment_observations: "observation_id",
  experiment_research_runs: "run_id",
  experiment_outcomes: "operation_id",
  successor_lineage_inputs: "input_id",
  preflight_plans: "plan_id",
  preflight_reports: "preflight_id",
  evaluations: "evaluation_id",
  activation_pointers: "pointer_id",
  search_configuration: "configuration_id",
  activity_log: "activity_id",
  file_revisions: "revision_id",
  capabilities: "capability_id",
  capability_revisions: "capability_revision_id",
  capability_bindings: "capability_id",
  capability_feedback: "feedback_id",
  capability_gate_requests: "gate_request_id",
} satisfies Readonly<Record<DatabaseTable, string>>;
function quoteSqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
function permitsTransition(
  transitions: Readonly<Record<string, readonly string[]>>,
  from: string,
  to: string,
): boolean {
  return transitions[from]?.includes(to) ?? false;
}
function assertStoredReference(
  database: DatabaseSync,
  ref: EvidenceRef | DatabaseRowRef | FileRevisionRef,
): void {
  if (ref.kind === "database_row") {
    const key = PRIMARY_KEY_BY_TABLE[ref.table];
    if (database.prepare(`SELECT 1 FROM ${ref.table} WHERE ${key} = ?`).get(ref.rowId) === undefined)
      throw new Error(`Missing database reference ${ref.table}/${ref.rowId}`);
    return;
  }
  if (ref.kind === "artifact_file") {
    const row = database
      .prepare("SELECT path, media_type FROM artifacts WHERE artifact_id = ?")
      .get(ref.artifactId);
    if (
      row === undefined ||
      requiredString(row, "path") !== ref.path ||
      requiredString(row, "media_type") !== ref.mediaType
    )
      throw new Error(`Missing or mismatched artifact reference ${ref.artifactId}`);
    return;
  }
  const row = database
    .prepare(
      "SELECT revision_kind, working_path, snapshot_path, content_digest, evidence_kind FROM file_revisions WHERE revision_id = ?",
    )
    .get(ref.revisionId);
  if (
    row === undefined ||
    requiredString(row, "working_path") !== ref.workingPath ||
    requiredString(row, "snapshot_path") !== ref.snapshotPath ||
    requiredString(row, "content_digest") !== ref.contentDigest
  )
    throw new Error(`Missing or mismatched file revision reference ${ref.revisionId}`);
  if (
    ref.kind === "evidence_revision" &&
    (requiredString(row, "revision_kind") !== "evidence" ||
      requiredString(row, "evidence_kind") !== ref.evidenceKind)
  )
    throw new Error(`Mismatched evidence revision reference ${ref.revisionId}`);
  if (ref.kind === "file_revision" && requiredString(row, "revision_kind") === "evidence")
    throw new Error(`Definition reference ${ref.revisionId} points to evidence`);
}
export async function createWorkspaceStore(
  root: string,
  options: WorkspaceStoreOptions = {},
): Promise<NoesisWorkspaceStore> {
  const paths = workspacePaths(root);
  await initializeWorkspaceDirectories(paths);
  const now = options.now ?? (() => new Date().toISOString());
  const createId = options.createId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  const database = await openWorkspaceDatabase(paths, now);
  const db = database.connection;
  const authority = createWorkspaceAuthorityBoundary(database, now);
  const mcpConnectionCycles = createMcpConnectionCycleAllocator(database, now);
  const capabilities = createCapabilityLifecycleStore({
    database,
    now,
    assertStoredReference: (reference) => assertStoredReference(db, reference),
  });
  const runtimeOwnerId = options.recoverInterruptedOperations
    ? (options.runtimeOwnerId ?? createId("runtime_owner"))
    : undefined;
  let runtimeOwnerAcquired = false;
  const releaseRuntimeOwner = (): void => {
    if (!runtimeOwnerId || !runtimeOwnerAcquired) return;
    database.transaction(() => {
      db.prepare("DELETE FROM runtime_owner WHERE singleton = 1 AND owner_id = ? AND pid = ?").run(
        runtimeOwnerId,
        process.pid,
      );
    });
    runtimeOwnerAcquired = false;
  };
  const acquireRuntimeOwner = (): void => {
    if (runtimeOwnerId) {
      database.transaction(() => {
        const current = liveRuntimeOwner(db);
        if (current)
          throw Object.assign(
            new Error(
              `Workspace already has a live runtime owner (${current.ownerId}, pid ${String(current.pid)})`,
            ),
            { code: "home-in-use" },
          );
        db.prepare(`INSERT INTO runtime_owner(singleton, owner_id, pid, acquired_at)
           VALUES (1, ?, ?, ?)
           ON CONFLICT(singleton) DO UPDATE SET
             owner_id = excluded.owner_id,
             pid = excluded.pid,
             acquired_at = excluded.acquired_at`).run(runtimeOwnerId, process.pid, now());
      });
      runtimeOwnerAcquired = true;
    }
  };
  // BOUNDARY: Activity callers supply JSON-serializable provenance which is persisted atomically here.
  const recordActivity = (
    actor: ActorRef,
    activityKind: string,
    subjectKind: string,
    subjectId: string,
    references: unknown = [],
  ): DatabaseRowRef<"activity_log"> => {
    ActorSchema.parse(actor);
    const activityId = createId("activity");
    db.prepare(`INSERT INTO activity_log(
        activity_id, actor_id, actor_kind, activity_kind, subject_kind, subject_id, references_json, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      activityId,
      actor.actorId,
      actor.kind,
      activityKind,
      subjectKind,
      subjectId,
      JSON.stringify(references),
      now(),
    );
    return databaseRef("activity_log", activityId);
  };
  const systemActor: ActorRef = { actorId: "workspace-store", kind: "system" };
  /** Ends one running turn whose process is gone. The caller holds the transaction. */
  const interruptTurn = (turnId: string, sessionId: string, interruptedAt: string): void => {
    const runningCalls = db
      .prepare(`SELECT tool_call_id
         FROM tool_calls
         WHERE turn_id = ? AND status IN ('requested', 'running')
         ORDER BY action_sequence, tool_call_id`)
      .all(turnId);
    for (const call of runningCalls) {
      const toolCallId = requiredString(call, "tool_call_id");
      db.prepare(`UPDATE tool_calls
         SET status = 'failed',
             response_json = '{"error":"Runtime exited before turn settled","reason":"interrupted"}',
             completed_at = ?
         WHERE tool_call_id = ? AND status IN ('requested', 'running')`).run(interruptedAt, toolCallId);
      recordActivity(systemActor, "tool_call.interrupted", "tool_call", toolCallId, [
        { sessionId, turnId, reason: "interrupted" },
      ]);
    }
    db.prepare(`UPDATE foreground_turns
       SET status = 'aborted', settled_at = ?
       WHERE turn_id = ? AND status = 'running'`).run(interruptedAt, turnId);
    closeRun(db, { turnId }, interruptedAt);
    recordActivity(systemActor, "foreground_turn.interrupted", "foreground_turn", turnId, [
      {
        sessionId,
        reason: "interrupted",
        toolCallIds: runningCalls.map((call) => requiredString(call, "tool_call_id")),
      },
    ]);
  };
  /**
   * Ends what the process that died left running. A turn with a journal stays as it is, because the
   * runtime continues it or ends it with a reason. A subagent task has the same rule.
   */
  const recoverInterruptedRuntimeSessions = (interruptedAt: string): number =>
    database.transaction(() => {
      db.exec(`DELETE FROM run_journals
         WHERE run_id NOT IN (SELECT turn_id FROM foreground_turns WHERE status = 'running')
           AND run_id NOT IN (SELECT task_id FROM sub_agent_tasks WHERE status = 'running')`);
      const runningTurns = db
        .prepare(`SELECT turn_id, session_id
           FROM foreground_turns
           WHERE status = 'running' AND turn_id NOT IN (SELECT run_id FROM run_journals)
           ORDER BY admitted_at, turn_id`)
        .all();
      for (const row of runningTurns)
        interruptTurn(requiredString(row, "turn_id"), requiredString(row, "session_id"), interruptedAt);
      const runningSessions = db
        .prepare(`SELECT session_id
           FROM sessions
           WHERE status = 'running'
             AND session_id NOT IN (SELECT session_id FROM foreground_turns WHERE status = 'running')
           ORDER BY created_at, session_id`)
        .all();
      for (const row of runningSessions) {
        const sessionId = requiredString(row, "session_id");
        const interruptedTurnIds = runningTurns
          .filter((turn) => requiredString(turn, "session_id") === sessionId)
          .map((turn) => requiredString(turn, "turn_id"));
        db.prepare(`UPDATE sessions
           SET status = 'aborted', updated_at = ?
           WHERE session_id = ? AND status = 'running'`).run(interruptedAt, sessionId);
        recordActivity(systemActor, "session.interrupted", "session", sessionId, [
          {
            reason: "runtime_owner_recovery",
            interruptedTurnIds,
          },
        ]);
      }
      return runningSessions.length;
    });
  const pathsForDefinition = (
    workingPath: string,
    forcedArea?: "candidate" | "active",
  ): {
    readonly absolute: string;
    readonly stored: string;
  } => {
    let requested = safeRelativePath(workingPath);
    if (requested.startsWith(`definitions${join("", "/")}`))
      requested = requested.slice("definitions/".length);
    if (forcedArea) {
      const areaPrefix = `${forcedArea === "candidate" ? "candidates" : "active"}/`;
      if (requested.startsWith(areaPrefix)) requested = requested.slice(areaPrefix.length);
      requested = join(forcedArea === "candidate" ? "candidates" : "active", requested);
    }
    const first = requested.split(/[\\/]/u)[0];
    const allowed = new Set([
      "config",
      "profile-memory",
      "prompts",
      "skills",
      "capabilities",
      "tools",
      "programs",
      "evals",
      "candidates",
      "active",
    ]);
    if (!first || !allowed.has(first))
      throw new Error(`Definition path must use a canonical definition directory: ${workingPath}`);
    const absolute = pathInside(paths.definitions, requested);
    return { absolute, stored: workspaceRelative(paths, absolute) };
  };
  const persistAtomically = async (path: string, bytes: Uint8Array): Promise<void> => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, path);
      const directory = await open(dirname(path), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await unlink(temporary).catch(ignoreMissing);
    }
  };
  const inspectFile = async (
    path: string,
    signal?: AbortSignal,
  ): Promise<{ readonly byteLength: number; readonly contentDigest: string }> => {
    const hash = createHash("sha256");
    let byteLength = 0;
    for await (const chunk of createReadStream(path, signal ? { signal } : {})) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(bytes);
      byteLength += bytes.byteLength;
    }
    return Object.freeze({ byteLength, contentDigest: hash.digest("hex") });
  };
  const persistFileAtomically = async (
    path: string,
    sourcePath: string,
    request?: ArtifactImportRequest,
  ): Promise<{ readonly byteLength: number; readonly contentDigest: string }> => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      request?.signal?.throwIfAborted();
      const source = await open(sourcePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      try {
        const before = await source.stat();
        if (!before.isFile()) throw new Error("Artifact source must be a regular file");
        const expected = request?.expectedSource;
        if (
          expected &&
          (expected.byteLength !== before.size ||
            expected.mtimeMs !== before.mtimeMs ||
            expected.ctimeMs !== before.ctimeMs ||
            expected.ino !== before.ino ||
            expected.dev !== before.dev)
        )
          throw new Error("Attachment changed since selection; detach and attach it again.");
        await pipeline(
          before.size
            ? source.createReadStream({ autoClose: false, start: 0, end: before.size - 1 })
            : Readable.from([]),
          createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
          request?.signal ? { signal: request.signal } : {},
        );
        const after = await source.stat();
        const selectedPath = await stat(sourcePath);
        if (
          selectedPath.ino !== before.ino ||
          selectedPath.dev !== before.dev ||
          selectedPath.ctimeMs !== before.ctimeMs ||
          after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs
        )
          throw new Error("Artifact source changed while being imported");
      } finally {
        await source.close();
      }
      const inspected = await inspectFile(temporary, request?.signal);
      try {
        const existing = await inspectFile(path, request?.signal);
        if (existing.contentDigest !== inspected.contentDigest)
          throw new Error(`Artifact path already contains different bytes: ${path}`);
        return inspected;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      const handle = await open(temporary, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      request?.signal?.throwIfAborted();
      // Publication begins a non-cancellable completion boundary: register the
      // artifact rather than unlinking a path another caller may already reuse.
      try {
        await link(temporary, path);
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        const existing = await inspectFile(path, request?.signal);
        if (existing.contentDigest !== inspected.contentDigest)
          throw new Error(`Artifact path already contains different bytes: ${path}`);
        return existing;
      }
      const directory = await open(dirname(path), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      return inspected;
    } finally {
      await unlink(temporary).catch(ignoreMissing);
    }
  };
  const latestRevisionFor = (workingPath: string): FileRevisionRef | undefined => {
    const row = db
      .prepare(`SELECT revision_id, working_path, snapshot_path, content_digest
         FROM file_revisions WHERE working_path = ? ORDER BY recorded_at DESC, revision_id DESC LIMIT 1`)
      .get(workingPath);
    return row === undefined ? undefined : decodeFileRevisionRef(row);
  };
  const insertRevision = (request: {
    readonly revisionId: string;
    readonly revisionKind: "definition" | "candidate" | "active" | "evidence";
    readonly workingPath: string;
    readonly snapshotPath: string;
    readonly contentDigest: string;
    readonly actor: ActorRef;
    readonly reason?: string;
    readonly predecessorRevisionId?: string;
    readonly evidenceKind?: EvidenceRevisionRef["evidenceKind"];
    readonly supersedesRevisionId?: string;
    readonly sensitivity: DataSensitivity;
    readonly provenanceRefs: readonly EvidenceRef[];
  }): void => {
    db.prepare(`INSERT INTO file_revisions(
        revision_id, revision_kind, working_path, snapshot_path, content_digest,
        predecessor_revision_id, actor_id, actor_kind, reason, recorded_at,
        evidence_kind, supersedes_revision_id, sensitivity, provenance_refs_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      request.revisionId,
      request.revisionKind,
      request.workingPath,
      request.snapshotPath,
      request.contentDigest,
      request.predecessorRevisionId ?? null,
      request.actor.actorId,
      request.actor.kind,
      request.reason ?? null,
      now(),
      request.evidenceKind ?? null,
      request.supersedesRevisionId ?? null,
      request.sensitivity,
      JSON.stringify(request.provenanceRefs),
    );
    recordActivity(
      request.actor,
      request.revisionKind === "evidence" ? "evidence.appended" : "definition.revision_recorded",
      "file_revision",
      request.revisionId,
      request.predecessorRevisionId ? [{ revisionId: request.predecessorRevisionId }] : [],
    );
  };
  const recordDefinitionBytes = async (
    request: DefinitionWriteRequest,
    revisionKind: "definition" | "candidate" | "active",
    forcedArea?: "candidate" | "active",
    writeWorkingFile = true,
  ): Promise<FileRevisionRef> => {
    ActorSchema.parse(request.actor);
    for (const ref of request.provenanceRefs ?? []) assertStoredReference(db, ref);
    const target = pathsForDefinition(request.workingPath, forcedArea);
    const bytes = Uint8Array.from(request.bytes);
    const contentDigest = sha256(bytes);
    const latest = latestRevisionFor(target.stored);
    if (writeWorkingFile) await persistAtomically(target.absolute, bytes);
    if (latest?.contentDigest === contentDigest) return latest;
    const revisionId = createId("revision");
    const snapshotAbsolute = join(paths.revisions, revisionId, basename(target.absolute) || "content");
    await persistAtomically(snapshotAbsolute, bytes);
    const snapshotPath = workspaceRelative(paths, snapshotAbsolute);
    const predecessorRevisionId = request.predecessorRevisionId ?? latest?.revisionId;
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    database.transaction(() =>
      insertRevision(
        createConditionalObject({
          revisionId,
          revisionKind,
          workingPath: target.stored,
          snapshotPath,
          contentDigest,
          actor: request.actor,
        } as const)
          .addOptional(!(request.reason === undefined) ? { reason: request.reason } : undefined)
          .addOptional(!(predecessorRevisionId === undefined) ? { predecessorRevisionId } : undefined)
          .add({
            sensitivity: request.sensitivity ?? "normal",
            provenanceRefs: request.provenanceRefs ?? [],
          } as const)
          .finish(),
      ),
    );
    return { kind: "file_revision", revisionId, workingPath: target.stored, snapshotPath, contentDigest };
  };
  const recordDirectEdit = async (
    workingPath: string,
    actor: ActorRef,
    reason?: string,
  ): Promise<FileRevisionRef> => {
    const target = pathsForDefinition(workingPath);
    const bytes = await readFile(target.absolute);
    const previous = db
      .prepare(`SELECT sensitivity, provenance_refs_json FROM file_revisions
         WHERE working_path = ? ORDER BY recorded_at DESC, revision_id DESC LIMIT 1`)
      .get(target.stored);
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    return await recordDefinitionBytes(
      createConditionalObject({
        workingPath: target.stored,
        bytes,
        actor,
      } as const)
        .addOptional(!(reason === undefined) ? { reason } : undefined)
        .add({
          sensitivity:
            previous === undefined
              ? "normal"
              : z.enum(["normal", "private", "secret"]).parse(requiredString(previous, "sensitivity")),
          provenanceRefs:
            previous === undefined
              ? []
              : z.array(EvidenceRefSchema).parse(parseJson(requiredString(previous, "provenance_refs_json"))),
        } as const)
        .finish(),
      target.stored.startsWith("definitions/candidates/")
        ? "candidate"
        : target.stored.startsWith("definitions/active/")
          ? "active"
          : "definition",
      undefined,
      false,
    );
  };
  const appendEvidence = async <Kind extends EvidenceKind>(
    request: EvidenceWriteRequest<Kind>,
  ): Promise<EvidenceRevisionRef<Kind>> => {
    ActorSchema.parse(request.actor);
    for (const ref of request.provenanceRefs ?? []) assertStoredReference(db, ref);
    for (const revisionId of [request.predecessorRevisionId, request.supersedesRevisionId]) {
      if (revisionId === undefined) continue;
      const predecessor = db
        .prepare("SELECT revision_kind FROM file_revisions WHERE revision_id = ?")
        .get(revisionId);
      if (predecessor === undefined || requiredString(predecessor, "revision_kind") !== "evidence")
        throw new Error(`Evidence revision ${revisionId} is missing or is not evidence`);
    }
    const logicalPath = safeRelativePath(request.workingPath);
    const bytes = Uint8Array.from(request.bytes);
    const revisionId = createId("evidence");
    const evidenceAbsolute = join(paths.evidence, logicalPath, revisionId, "content");
    await persistAtomically(evidenceAbsolute, bytes);
    const snapshotPath = workspaceRelative(paths, evidenceAbsolute);
    const workingPath = snapshotPath;
    const contentDigest = sha256(bytes);
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    database.transaction(() =>
      insertRevision(
        createConditionalObject({
          revisionId,
          revisionKind: "evidence",
          workingPath,
          snapshotPath,
          contentDigest,
          actor: request.actor,
        } as const)
          .addOptional(!(request.reason === undefined) ? { reason: request.reason } : undefined)
          .addOptional(
            !(request.predecessorRevisionId === undefined)
              ? {
                  predecessorRevisionId: request.predecessorRevisionId,
                }
              : undefined,
          )
          .add({
            evidenceKind: request.evidenceKind,
          } as const)
          .addOptional(
            !(request.supersedesRevisionId === undefined)
              ? {
                  supersedesRevisionId: request.supersedesRevisionId,
                }
              : undefined,
          )
          .add({
            sensitivity: request.sensitivity ?? "private",
            provenanceRefs: request.provenanceRefs ?? [],
          } as const)
          .finish(),
      ),
    );
    return {
      kind: "evidence_revision",
      revisionId,
      workingPath,
      snapshotPath,
      contentDigest,
      evidenceKind: request.evidenceKind,
    };
  };
  const recordArtifact = (
    request: Pick<ArtifactWriteRequest, "path" | "mediaType" | "actor" | "relationshipRefs">,
    storedPath: string,
    byteLength: number,
    contentDigest: string,
  ): ArtifactFileRef => {
    const existingArtifact = db
      .prepare(`SELECT artifact_id, media_type, content_digest, actor_id, actor_kind,
          relationship_refs_json FROM artifacts WHERE path = ?`)
      .get(storedPath);
    if (existingArtifact !== undefined) {
      if (
        requiredString(existingArtifact, "media_type") !== request.mediaType ||
        requiredString(existingArtifact, "content_digest") !== contentDigest ||
        requiredString(existingArtifact, "actor_id") !== request.actor.actorId ||
        requiredString(existingArtifact, "actor_kind") !== request.actor.kind ||
        requiredString(existingArtifact, "relationship_refs_json") !==
          JSON.stringify(request.relationshipRefs)
      )
        throw new Error(`Artifact path already belongs to different metadata: ${request.path}`);
      return {
        kind: "artifact_file",
        artifactId: requiredString(existingArtifact, "artifact_id"),
        path: storedPath,
        mediaType: request.mediaType,
      };
    }
    const artifactId = createId("artifact");
    database.transaction(() => {
      db.prepare(`INSERT INTO artifacts(
          artifact_id, path, media_type, byte_length, content_digest, actor_id, actor_kind,
          relationship_refs_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        artifactId,
        storedPath,
        request.mediaType,
        byteLength,
        contentDigest,
        request.actor.actorId,
        request.actor.kind,
        JSON.stringify(request.relationshipRefs),
        now(),
      );
      recordActivity(request.actor, "artifact.recorded", "artifact", artifactId, request.relationshipRefs);
    });
    return { kind: "artifact_file", artifactId, path: storedPath, mediaType: request.mediaType };
  };
  const writeArtifact = async (request: ArtifactWriteRequest): Promise<ArtifactFileRef> => {
    ActorSchema.parse(request.actor);
    for (const ref of request.relationshipRefs) assertStoredReference(db, ref);
    const artifactAbsolute = pathInside(paths.artifacts, request.path);
    const storedPath = workspaceRelative(paths, artifactAbsolute);
    const bytes = Uint8Array.from(request.bytes);
    const contentDigest = sha256(bytes);
    try {
      const existing = await readFile(artifactAbsolute);
      if (sha256(existing) !== contentDigest)
        throw new Error(`Artifact path already contains different bytes: ${request.path}`);
    } catch (error) {
      if (!isMissing(error)) throw error;
      await persistAtomically(artifactAbsolute, bytes);
    }
    return recordArtifact(request, storedPath, bytes.length, contentDigest);
  };
  const importArtifact = async (request: ArtifactImportRequest): Promise<ArtifactFileRef> => {
    ActorSchema.parse(request.actor);
    for (const ref of request.relationshipRefs) assertStoredReference(db, ref);
    const artifactAbsolute = pathInside(paths.artifacts, request.path);
    const storedPath = workspaceRelative(paths, artifactAbsolute);
    const inspected = await persistFileAtomically(artifactAbsolute, request.sourcePath, request);
    return recordArtifact(request, storedPath, inspected.byteLength, inspected.contentDigest);
  };
  const readVerifiedFile = async (storedPath: string, expectedDigest?: string): Promise<Uint8Array> => {
    const bytes = await readFile(pathInside(paths.root, storedPath));
    if (expectedDigest && sha256(bytes) !== expectedDigest)
      throw new Error(`Immutable file digest mismatch: ${storedPath}`);
    return bytes;
  };
  const resolveRevision = async (revisionId: string): Promise<FileRevisionRef | undefined> => {
    const row = db
      .prepare(`SELECT revision_id, working_path, snapshot_path, content_digest
         FROM file_revisions WHERE revision_id = ? AND revision_kind != 'evidence'`)
      .get(revisionId);
    return row === undefined ? undefined : decodeFileRevisionRef(row);
  };
  const removeUnregisteredSnapshots = async (): Promise<number> => {
    const registered = new Set(
      db
        .prepare("SELECT snapshot_path FROM file_revisions WHERE snapshot_path LIKE 'revisions/%'")
        .all()
        .map((row) => requiredString(row, "snapshot_path").split(/[\\/]/u)[1])
        .filter((value): value is string => value !== undefined),
    );
    let removed = 0;
    for (const entry of await readdir(paths.revisions, { withFileTypes: true })) {
      if (entry.isDirectory() && !registered.has(entry.name)) {
        await rm(join(paths.revisions, entry.name), { recursive: true, force: true });
        removed += 1;
      }
    }
    return removed;
  };
  const operational = createOperationalRepositories(
    database,
    recordActivity,
    readVerifiedFile,
    interruptTurn,
  );
  const jobs = createDurableJobStore(database, recordActivity, (reference) =>
    assertStoredReference(db, reference),
  );
  const definitionMetadataRepository = createDefinitionMetadataRepository(database, recordActivity, now);
  const definitionMetadata: DefinitionMetadataPort = Object.freeze({
    getCurrent: definitionMetadataRepository.getCurrent,
    getByRevisionId: definitionMetadataRepository.getByRevisionId,
    listCurrent: definitionMetadataRepository.listCurrent,
    listRevisions: definitionMetadataRepository.listRevisions,
  });
  const cleanupPublication = async (publicationId: string, revisionId: string): Promise<void> => {
    const row = db
      .prepare("SELECT staged_path, snapshot_path FROM definition_publications WHERE publication_id = ?")
      .get(publicationId);
    if (row === undefined) return;
    const removed = database.transaction(() => {
      const current = db
        .prepare("SELECT 1 FROM definition_current_pointers WHERE definition_revision_id = ?")
        .get(revisionId);
      if (current !== undefined) return false;
      db.prepare("DELETE FROM definition_publications WHERE publication_id = ?").run(publicationId);
      db.prepare("DELETE FROM activity_log WHERE subject_kind = 'file_revision' AND subject_id = ?").run(
        revisionId,
      );
      db.prepare("DELETE FROM file_revisions WHERE revision_id = ?").run(revisionId);
      return true;
    });
    if (!removed) return;
    await rm(dirname(pathInside(paths.root, requiredString(row, "staged_path"))), {
      recursive: true,
      force: true,
    });
    await rm(dirname(pathInside(paths.root, requiredString(row, "snapshot_path"))), {
      recursive: true,
      force: true,
    });
  };
  const recoverPendingPublications = async (): Promise<number> => {
    const rows = db
      .prepare(`SELECT publications.* FROM definition_publications AS publications
         JOIN definition_current_pointers AS current
           ON current.namespace = publications.namespace
          AND current.definition_id = publications.definition_id
          AND current.definition_revision_id = publications.revision_id
         WHERE publications.status != 'published'`)
      .all();
    let recovered = 0;
    for (const row of rows) {
      const snapshotPath = requiredString(row, "snapshot_path");
      const digest = requiredString(row, "content_digest");
      const bytes = await readVerifiedFile(snapshotPath, digest);
      await persistAtomically(pathsForDefinition(requiredString(row, "working_path")).absolute, bytes);
      database.transaction(() => {
        db.prepare(
          "UPDATE definition_publications SET status = 'published', published_at = ? WHERE publication_id = ?",
        ).run(now(), requiredString(row, "publication_id"));
      });
      await rm(dirname(pathInside(paths.root, requiredString(row, "staged_path"))), {
        recursive: true,
        force: true,
      });
      recovered += 1;
    }
    return recovered;
  };
  const cleanupAbandonedPublications = async (): Promise<number> => {
    const rows = db
      .prepare(`SELECT publication_id, revision_id FROM definition_publications
         WHERE status IN ('staged', 'rejected')
           AND revision_id NOT IN (SELECT definition_revision_id FROM definition_current_pointers)`)
      .all();
    for (const row of rows)
      await cleanupPublication(requiredString(row, "publication_id"), requiredString(row, "revision_id"));
    return rows.length;
  };
  const publishDefinition = async (
    request: DefinitionPublicationRequest,
  ): Promise<DefinitionMetadataCommitResult> => {
    ActorSchema.parse(request.activity.actor);
    for (const ref of request.provenanceRefs ?? []) assertStoredReference(db, ref);
    const target = pathsForDefinition(request.workingPath);
    const bytes = Uint8Array.from(request.bytes);
    const contentDigest = sha256(bytes);
    const publicationId = createId("publication");
    const revisionId = createId("revision");
    const stagedAbsolute = join(paths.staging, "publications", publicationId, "content");
    const snapshotAbsolute = join(paths.revisions, revisionId, basename(target.absolute) || "content");
    try {
      await persistAtomically(stagedAbsolute, bytes);
      await persistAtomically(snapshotAbsolute, bytes);
    } catch (error) {
      await rm(dirname(stagedAbsolute), { recursive: true, force: true });
      await rm(dirname(snapshotAbsolute), { recursive: true, force: true });
      throw error;
    }
    const stagedPath = workspaceRelative(paths, stagedAbsolute);
    const snapshotPath = workspaceRelative(paths, snapshotAbsolute);
    const definitionRevision: FileRevisionRef = {
      kind: "file_revision",
      revisionId,
      workingPath: target.stored,
      snapshotPath,
      contentDigest,
    };
    try {
      database.transaction(() => {
        db.prepare(`INSERT INTO definition_publications(
          publication_id, namespace, definition_id, revision, revision_id, staged_path,
          working_path, snapshot_path, content_digest, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?)`).run(
          publicationId,
          request.namespace,
          request.definitionId,
          request.revision,
          revisionId,
          stagedPath,
          target.stored,
          snapshotPath,
          contentDigest,
          now(),
        );
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        insertRevision(
          createConditionalObject({
            revisionId,
            revisionKind: "definition",
            workingPath: target.stored,
            snapshotPath,
            contentDigest,
            actor: request.activity.actor,
          } as const)
            .addOptional(
              !(request.activity.reason === undefined) ? { reason: request.activity.reason } : undefined,
            )
            .addOptional(
              !(request.expectedCurrentRevisionId === undefined)
                ? {
                    predecessorRevisionId: request.expectedCurrentRevisionId,
                  }
                : undefined,
            )
            .add({
              sensitivity: request.sensitivity ?? "normal",
              provenanceRefs: request.provenanceRefs ?? [],
            } as const)
            .finish(),
        );
      });
    } catch (error) {
      await rm(dirname(stagedAbsolute), { recursive: true, force: true });
      await rm(dirname(snapshotAbsolute), { recursive: true, force: true });
      throw error;
    }
    let committed: DefinitionMetadataCommitResult;
    try {
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      committed = await definitionMetadataRepository.commitRevision(
        createConditionalObject({
          namespace: request.namespace,
          definitionId: request.definitionId,
          revision: request.revision,
          definitionRevision,
        } as const)
          .addOptional(
            !(request.expectedCurrentRevisionId === undefined)
              ? {
                  expectedCurrentRevisionId: request.expectedCurrentRevisionId,
                }
              : undefined,
          )
          .add({
            activity: request.activity,
          } as const)
          .finish(),
      );
    } catch (error) {
      db.prepare("UPDATE definition_publications SET status = 'rejected' WHERE publication_id = ?").run(
        publicationId,
      );
      await cleanupPublication(publicationId, revisionId);
      throw error;
    }
    if (!committed.ok) {
      db.prepare("UPDATE definition_publications SET status = 'rejected' WHERE publication_id = ?").run(
        publicationId,
      );
      await cleanupPublication(publicationId, revisionId);
      return committed;
    }
    db.prepare("UPDATE definition_publications SET status = 'committed' WHERE publication_id = ?").run(
      publicationId,
    );
    options.afterDefinitionCommitForTesting?.();
    await persistAtomically(target.absolute, bytes);
    db.prepare(
      "UPDATE definition_publications SET status = 'published', published_at = ? WHERE publication_id = ?",
    ).run(now(), publicationId);
    await rm(dirname(stagedAbsolute), { recursive: true, force: true });
    return committed;
  };
  const definitionPublications = Object.freeze({
    publish: publishDefinition,
    recoverPending: recoverPendingPublications,
    cleanupAbandoned: cleanupAbandonedPublications,
  });
  const search = createSearchIndex(database, paths);
  const readDatabaseRow = async (ref: DatabaseRowRef): Promise<DatabaseRow | undefined> => {
    const row = db
      .prepare(`SELECT * FROM ${ref.table} WHERE ${PRIMARY_KEY_BY_TABLE[ref.table]} = ?`)
      .get(ref.rowId);
    return row;
  };
  const getArtifactMetadata = async (artifactId: string): Promise<ArtifactFileRef | undefined> => {
    const row = db
      .prepare("SELECT artifact_id, path, media_type FROM artifacts WHERE artifact_id = ?")
      .get(artifactId);
    return row === undefined
      ? undefined
      : ArtifactFileRefSchema.parse({
          kind: "artifact_file",
          artifactId: requiredString(row, "artifact_id"),
          path: requiredString(row, "path"),
          mediaType: requiredString(row, "media_type"),
        });
  };
  const protectedTurnPlans = createProtectedTurnPlanStore({
    database,
    recordActivity,
    assertStoredReference: (reference) => assertStoredReference(db, reference),
  });
  const workspace: NoesisWorkspaceStore = Object.freeze({
    paths,
    capabilities,
    reads: Object.freeze({
      readDatabaseRow,
      listWorkingFiles: async (workingDirectory: string) => {
        const root = pathsForDefinition(workingDirectory).absolute;
        const files: string[] = [];
        const unsupported: string[] = [];
        const visit = async (relative: string): Promise<void> => {
          let entries: Dirent[];
          try {
            entries = await readdir(join(root, relative), { withFileTypes: true });
          } catch (error) {
            if (isMissing(error)) return;
            throw error;
          }
          for (const entry of entries) {
            // Editors leave dotfiles, and the store's atomic writes leave <name>.<pid>.<uuid>.tmp files.
            if (
              entry.name.startsWith(".") ||
              /\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/u.test(entry.name)
            )
              continue;
            const path = relative ? `${relative}/${entry.name}` : entry.name;
            if (entry.isDirectory()) await visit(path);
            else if (entry.isFile()) files.push(path);
            else unsupported.push(path);
          }
        };
        await visit("");
        return Object.freeze({
          files: Object.freeze(files.sort()),
          unsupported: Object.freeze(unsupported.sort()),
        });
      },
      readWorkingFile: async (workingPath: string) => {
        try {
          return await readFile(pathsForDefinition(workingPath).absolute);
        } catch (error) {
          if (isMissing(error)) return undefined;
          throw error;
        }
      },
      latestWorkingRevision: async (workingPath: string) => {
        const revision = latestRevisionFor(pathsForDefinition(workingPath).stored);
        if (!revision) return undefined;
        const row = db
          .prepare("SELECT actor_id, actor_kind FROM file_revisions WHERE revision_id = ?")
          .get(revision.revisionId);
        if (!row) return undefined;
        return Object.freeze({
          revision,
          actor: ActorSchema.parse({
            actorId: requiredString(row, "actor_id"),
            kind: requiredString(row, "actor_kind"),
          }),
        });
      },
      readRevision: async (ref: FileRevisionRef) => {
        FileRevisionRefSchema.parse(ref);
        const registered = await resolveRevision(ref.revisionId);
        if (!registered || JSON.stringify(registered) !== JSON.stringify(ref))
          throw new Error(`File revision reference does not match authoritative metadata: ${ref.revisionId}`);
        return await readVerifiedFile(ref.snapshotPath, ref.contentDigest);
      },
      readEvidence: async (ref: EvidenceRevisionRef) => {
        const row = db
          .prepare(`SELECT snapshot_path, content_digest, evidence_kind FROM file_revisions
             WHERE revision_id = ? AND revision_kind = 'evidence'`)
          .get(ref.revisionId);
        if (
          row === undefined ||
          requiredString(row, "snapshot_path") !== ref.snapshotPath ||
          requiredString(row, "content_digest") !== ref.contentDigest ||
          requiredString(row, "evidence_kind") !== ref.evidenceKind
        )
          throw new Error(`Evidence reference does not match authoritative metadata: ${ref.revisionId}`);
        return await readVerifiedFile(ref.snapshotPath, ref.contentDigest);
      },
      inspectArtifact: async (ref: ArtifactFileRef) => {
        ArtifactFileRefSchema.parse(ref);
        assertStoredReference(db, ref);
        const row = db
          .prepare("SELECT byte_length, content_digest FROM artifacts WHERE artifact_id = ?")
          .get(ref.artifactId);
        if (!row) throw new Error("Missing artifact");
        const byteLength = requiredNumber(row, "byte_length");
        const file = await open(
          pathInside(paths.root, ref.path),
          fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
        );
        try {
          const info = await file.stat();
          if (!info.isFile() || info.size !== byteLength)
            throw new Error("Artifact file does not match authoritative metadata");
        } finally {
          await file.close();
        }
        return { byteLength, contentDigest: requiredString(row, "content_digest") };
      },
      readArtifact: async (ref: ArtifactFileRef, maxBytes?: number) => {
        ArtifactFileRefSchema.parse(ref);
        const row = db
          .prepare(
            "SELECT path, content_digest, media_type, byte_length FROM artifacts WHERE artifact_id = ?",
          )
          .get(ref.artifactId);
        if (
          row === undefined ||
          requiredString(row, "path") !== ref.path ||
          requiredString(row, "media_type") !== ref.mediaType
        )
          throw new Error(`Artifact reference does not match authoritative metadata: ${ref.artifactId}`);
        if (maxBytes === undefined)
          return await readVerifiedFile(ref.path, requiredString(row, "content_digest"));
        z.number()
          .int()
          .nonnegative()
          .max(100 * 1024 * 1024)
          .parse(maxBytes);
        const expectedLength = requiredNumber(row, "byte_length");
        if (expectedLength > maxBytes) throw new Error("Artifact exceeds byte limit");
        const handle = await open(
          pathInside(paths.root, ref.path),
          fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
        );
        try {
          const status = await handle.stat();
          if (!status.isFile()) throw new Error("Artifact is not a regular file");
          if (status.size !== expectedLength) throw new Error(`Immutable file digest mismatch: ${ref.path}`);
          const bytes = Buffer.alloc(Math.min(expectedLength + 1, maxBytes + 1));
          let length = 0;
          while (length < bytes.length) {
            const read = await handle.read(bytes, length, bytes.length - length, null);
            if (read.bytesRead === 0) break;
            length += read.bytesRead;
          }
          if (length > maxBytes) throw new Error("Artifact exceeds byte limit");
          if (length !== expectedLength) throw new Error(`Immutable file digest mismatch: ${ref.path}`);
          const result = bytes.subarray(0, length);
          if (sha256(result) !== requiredString(row, "content_digest"))
            throw new Error(`Immutable file digest mismatch: ${ref.path}`);
          return result;
        } finally {
          await handle.close();
        }
      },
    }),
    definitions: Object.freeze({
      recordWorkingDefinition: async (request: DefinitionWriteRequest) =>
        await recordDefinitionBytes(request, "definition"),
      recordCandidateDefinition: async (request: DefinitionWriteRequest) =>
        await recordDefinitionBytes(request, "candidate", "candidate"),
      removeWorkingFile: async (workingPath: string, keepDirectory: string) => {
        const target = pathsForDefinition(workingPath).absolute;
        const keep = pathsForDefinition(keepDirectory).absolute;
        await rm(target, { force: true });
        // Removing the last file in a subfolder removes the subfolder too.
        for (let parent = dirname(target); parent.startsWith(`${keep}/`); parent = dirname(parent)) {
          const removed = await rmdir(parent).then(
            () => true,
            (cause: unknown) => {
              // A folder that still holds files, or is already gone, stays as it is.
              if (isMissing(cause) || isAlreadyExists(cause) || isNotEmpty(cause)) return false;
              throw cause;
            },
          );
          if (!removed) break;
        }
      },
    }),
    definitionMetadata,
    definitionPublications,
    revisions: Object.freeze({ resolveRevision, removeUnregisteredSnapshots }),
    evidence: Object.freeze({ appendEvidence }),
    artifacts: Object.freeze({ writeArtifact, importArtifact }),
    jobs,
    declaredAuthority: declaredAuthorityFor,
    operational,
    search,
    recordDirectEdit,
    inspectIntegrity: async () => await inspectWorkspaceIntegrity(paths, db),
    backup: async (backupRoot: string) => await createBackup(paths, db, backupRoot, now()),
    freeze: () => db.exec("PRAGMA query_only = ON"),
    close: () => {
      db.exec("PRAGMA query_only = OFF");
      releaseRuntimeOwner();
      database.close();
    },
    unsafeDatabasePathForTesting: paths.database,
    getArtifactMetadata,
  });
  try {
    acquireRuntimeOwner();
    options.afterRuntimeOwnerAcquiredForTesting?.();
    // What a live owner is publishing looks unfinished to every other process that opens the home.
    if (runtimeOwnerId || !liveRuntimeOwner(db)) {
      await recoverPendingPublications();
      await cleanupAbandonedPublications();
    }
    if (options.recoverInterruptedOperations) {
      const interruptedAt = now();
      recoverInterruptedRuntimeSessions(interruptedAt);
      await operational.modelCalls.interruptRunning(interruptedAt);
      await operational.codeExecutions.interruptRunning(interruptedAt);
      await operational.workflows.interruptRunning(interruptedAt);
      await operational.actionReviews.cancelWaiting(interruptedAt);
      await operational.actionReviews.deleteExpired(interruptedAt);
    }
    registerWorkspaceRuntimeInternals(
      workspace,
      Object.freeze({
        authority,
        mcpConnectionCycles,
        protectedRuntime: createProtectedWorkspaceRuntime({
          workspaceRoot: paths.root,
          authority,
          turnPlans: protectedTurnPlans,
        }),
      }),
    );
    return workspace;
  } catch (error) {
    try {
      releaseRuntimeOwner();
    } catch {
      // Preserve the initialization failure. Exact-owner cleanup is best effort if SQLite itself failed.
    }
    try {
      database.close();
    } catch {
      // Preserve the initialization failure if closing the partially initialized database also fails.
    }
    throw error;
  }
}
interface DefinitionMetadataRepository extends DefinitionMetadataPort {
  readonly commitRevision: (
    request: DefinitionMetadataCommitRequest,
  ) => Promise<DefinitionMetadataCommitResult>;
}
function createDefinitionMetadataRepository(
  database: WorkspaceDatabase,
  /** BOUNDARY: The workspace activity writer owns serialization of revision provenance. */
  recordActivity: (
    actor: ActorRef,
    activityKind: string,
    subjectKind: string,
    subjectId: string,
    references?: unknown,
  ) => DatabaseRowRef<"activity_log">,
  now: () => string,
): DefinitionMetadataRepository {
  const db = database.connection;
  const decode = (row: DatabaseRow | undefined): DefinitionMetadataRecord => {
    const predecessorRevisionId = optionalString(row, "predecessor_revision_id");
    const definitionRevision = decodeFileRevisionRef(row);
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    return Object.freeze(
      createConditionalObject({
        namespace: requiredString(row, "namespace"),
        definitionId: requiredString(row, "definition_id"),
        revision: requiredNumber(row, "revision"),
        definitionRevision,
        fileRevisionRow: databaseRef("file_revisions", definitionRevision.revisionId),
        activityRow: databaseRef("activity_log", requiredString(row, "activity_id")),
      } as const)
        .addOptional(!(predecessorRevisionId === undefined) ? { predecessorRevisionId } : undefined)
        .finish(),
    );
  };
  const selectMetadata = `SELECT
    metadata.namespace,
    metadata.definition_id,
    metadata.revision,
    metadata.predecessor_revision_id,
    metadata.activity_id,
    revisions.revision_id,
    revisions.working_path,
    revisions.snapshot_path,
    revisions.content_digest
  FROM definition_revision_metadata AS metadata
  JOIN file_revisions AS revisions
    ON revisions.revision_id = metadata.definition_revision_id`;
  const getCurrent = async (
    namespace: string,
    definitionId: string,
  ): Promise<DefinitionMetadataRecord | undefined> => {
    const row = db
      .prepare(`${selectMetadata}
         JOIN definition_current_pointers AS current
           ON current.namespace = metadata.namespace
          AND current.definition_id = metadata.definition_id
          AND current.revision = metadata.revision
          AND current.definition_revision_id = metadata.definition_revision_id
         WHERE metadata.namespace = ? AND metadata.definition_id = ?`)
      .get(namespace, definitionId);
    return row === undefined ? undefined : decode(row);
  };
  const listCurrent = async (namespace: string): Promise<readonly DefinitionMetadataRecord[]> =>
    db
      .prepare(`${selectMetadata}
         JOIN definition_current_pointers AS current
           ON current.namespace = metadata.namespace
          AND current.definition_id = metadata.definition_id
          AND current.revision = metadata.revision
          AND current.definition_revision_id = metadata.definition_revision_id
         WHERE metadata.namespace = ?
         ORDER BY metadata.definition_id`)
      .all(namespace)
      .map(decode);
  const getByRevisionId = async (
    definitionRevisionId: string,
  ): Promise<DefinitionMetadataRecord | undefined> => {
    const row = db
      .prepare(`${selectMetadata} WHERE metadata.definition_revision_id = ?`)
      .get(definitionRevisionId);
    return row === undefined ? undefined : decode(row);
  };
  const listRevisions = async (
    namespace: string,
    definitionId: string,
  ): Promise<readonly DefinitionMetadataRecord[]> =>
    db
      .prepare(`${selectMetadata}
         WHERE metadata.namespace = ? AND metadata.definition_id = ?
         ORDER BY metadata.revision`)
      .all(namespace, definitionId)
      .map(decode);
  const commitRevision = async (
    request: DefinitionMetadataCommitRequest,
  ): Promise<DefinitionMetadataCommitResult> => {
    if (request.namespace.trim() === "" || request.definitionId.trim() === "") {
      throw new Error("Definition metadata requires a namespace and definition ID");
    }
    if (!Number.isInteger(request.revision) || request.revision <= 0) {
      throw new Error("Definition metadata revision must be a positive integer");
    }
    ActorSchema.parse(request.activity.actor);
    assertStoredReference(db, request.definitionRevision);
    return database.transaction(() => {
      const current = db
        .prepare(`SELECT revision, definition_revision_id
           FROM definition_current_pointers WHERE namespace = ? AND definition_id = ?`)
        .get(request.namespace, request.definitionId);
      const currentRevisionId =
        current === undefined ? undefined : requiredString(current, "definition_revision_id");
      if (currentRevisionId !== undefined) {
        const publication = db
          .prepare("SELECT status FROM definition_publications WHERE revision_id = ?")
          .get(currentRevisionId);
        if (publication !== undefined && requiredString(publication, "status") !== "published") {
          return {
            ok: false,
            error: {
              code: "conflict",
              message: `Current ${request.namespace}/${request.definitionId} revision is still publishing`,
            },
          };
        }
      }
      if (currentRevisionId !== request.expectedCurrentRevisionId) {
        return {
          ok: false,
          error: {
            code: "conflict",
            message: `Current ${request.namespace}/${request.definitionId} revision changed`,
          },
        };
      }
      const expectedRevision = (current === undefined ? 0 : requiredNumber(current, "revision")) + 1;
      if (request.revision !== expectedRevision) {
        return {
          ok: false,
          error: {
            code: "conflict",
            message: `Expected ${request.namespace}/${request.definitionId} revision ${expectedRevision}`,
          },
        };
      }
      const revisionRow = db
        .prepare("SELECT predecessor_revision_id FROM file_revisions WHERE revision_id = ?")
        .get(request.definitionRevision.revisionId);
      if (revisionRow === undefined) throw new Error("Definition revision disappeared during commit");
      const recordedPredecessor = optionalString(revisionRow, "predecessor_revision_id");
      if (recordedPredecessor !== currentRevisionId) {
        return {
          ok: false,
          error: {
            code: "conflict",
            message: `Definition snapshot predecessor does not match the current ${request.namespace}/${request.definitionId} pointer`,
          },
        };
      }
      const activityRow = recordActivity(
        request.activity.actor,
        request.activity.kind,
        request.namespace,
        request.definitionId,
        [
          request.definitionRevision,
          ...(request.activity.reason ? [{ reason: request.activity.reason }] : []),
        ],
      );
      db.prepare(`INSERT INTO definition_revision_metadata(
          namespace, definition_id, revision, definition_revision_id,
          predecessor_revision_id, activity_id
        ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        request.namespace,
        request.definitionId,
        request.revision,
        request.definitionRevision.revisionId,
        currentRevisionId ?? null,
        activityRow.rowId,
      );
      db.prepare(`INSERT INTO definition_current_pointers(
          namespace, definition_id, revision, definition_revision_id, updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(namespace, definition_id) DO UPDATE SET
          revision = excluded.revision,
          definition_revision_id = excluded.definition_revision_id,
          updated_at = excluded.updated_at`).run(
        request.namespace,
        request.definitionId,
        request.revision,
        request.definitionRevision.revisionId,
        now(),
      );
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      return {
        ok: true,
        value: Object.freeze(
          createConditionalObject({
            namespace: request.namespace,
            definitionId: request.definitionId,
            revision: request.revision,
            definitionRevision: Object.freeze({ ...request.definitionRevision }),
            fileRevisionRow: databaseRef("file_revisions", request.definitionRevision.revisionId),
            activityRow,
          } as const)
            .addOptional(
              !(currentRevisionId === undefined) ? { predecessorRevisionId: currentRevisionId } : undefined,
            )
            .finish(),
        ),
      };
    });
  };
  return Object.freeze({ getCurrent, getByRevisionId, listCurrent, listRevisions, commitRevision });
}
function createOperationalRepositories(
  database: WorkspaceDatabase,
  /** BOUNDARY: The workspace activity writer owns serialization of operational provenance. */
  recordActivity: (
    actor: ActorRef,
    activityKind: string,
    subjectKind: string,
    subjectId: string,
    references?: unknown,
  ) => void,
  readRevisionBytes: (storedPath: string, expectedDigest?: string) => Promise<Uint8Array>,
  interruptTurn: (turnId: string, sessionId: string, interruptedAt: string) => void,
): NoesisWorkspaceStore["operational"] {
  const db = database.connection;
  const systemActor: ActorRef = { actorId: "workspace-store", kind: "system" };
  const checkpointUsageSchema = z.strictObject({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    estimatedCost: z.number().nonnegative(),
  });
  const decodeContextCheckpoint = (row: DatabaseRow | undefined): ContextCheckpointRecord => {
    const checkpointId = requiredString(row, "checkpoint_id");
    if (
      db.prepare("SELECT 1 FROM context_checkpoint_seals WHERE checkpoint_id = ?").get(checkpointId) ===
      undefined
    )
      throw new Error(`Context checkpoint ${checkpointId} is not sealed`);
    const previousCheckpointId = optionalString(row, "previous_checkpoint_id");
    const firstRetainedMessageId = optionalString(row, "first_retained_message_id");
    const sourceRows = db
      .prepare(`SELECT source.ordinal, source.message_id, source.content_digest,
                message.session_id AS message_session_id, message.content AS message_content
         FROM context_checkpoint_sources AS source
         LEFT JOIN messages AS message ON message.message_id = source.message_id
         WHERE source.checkpoint_id = ?
         ORDER BY source.ordinal ASC`)
      .all(checkpointId);
    const sources = sourceRows.map((source) =>
      Object.freeze({
        messageId: requiredString(source, "message_id"),
        contentDigest: requiredString(source, "content_digest"),
      }),
    );
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    const checkpoint = Object.freeze(
      createConditionalObject({
        checkpointId,
        sessionId: requiredString(row, "session_id"),
      } as const)
        .addOptional(!(previousCheckpointId === undefined) ? { previousCheckpointId } : undefined)
        .add({
          summaryKind: z.enum(["legacy_snapshot", "note_delta"]).parse(requiredString(row, "summary_kind")),
          summary: requiredString(row, "summary"),
          summaryDigest: requiredString(row, "summary_digest"),
          sourceDigest: requiredString(row, "source_digest"),
          sources: Object.freeze(sources),
        } as const)
        .addOptional(!(firstRetainedMessageId === undefined) ? { firstRetainedMessageId } : undefined)
        .add({
          lastCoveredMessageId: requiredString(row, "last_covered_message_id"),
          tokenBudget: z.number().int().positive().parse(requiredNumber(row, "token_budget")),
          estimatedSummaryTokens: z
            .number()
            .int()
            .positive()
            .parse(requiredNumber(row, "estimated_summary_tokens")),
          sensitivity: SensitivitySchema.parse(requiredString(row, "sensitivity")),
          provider: requiredString(row, "provider"),
          model: requiredString(row, "model"),
          thinkingLevel: z
            .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
            .parse(requiredString(row, "thinking_level")),
          usage: Object.freeze(checkpointUsageSchema.parse(parseJson(requiredString(row, "usage_json")))),
          createdAt: requiredString(row, "created_at"),
        } as const)
        .finish(),
    );
    if (sources.length === 0) throw new Error(`Context checkpoint ${checkpointId} has no source provenance`);
    if (sha256(checkpoint.summary) !== checkpoint.summaryDigest)
      throw new Error(`Context checkpoint ${checkpointId} failed summary digest verification`);
    if (sha256(canonicalJson(checkpoint.sources)) !== checkpoint.sourceDigest)
      throw new Error(`Context checkpoint ${checkpointId} failed source digest verification`);
    if (checkpoint.lastCoveredMessageId !== checkpoint.sources.at(-1)?.messageId)
      throw new Error(`Context checkpoint ${checkpointId} has an invalid covered-message boundary`);
    for (const [ordinal, source] of sourceRows.entries()) {
      const messageId = requiredString(source, "message_id");
      if (requiredNumber(source, "ordinal") !== ordinal)
        throw new Error(`Context checkpoint ${checkpointId} has non-contiguous source provenance`);
      if (
        requiredString(source, "message_session_id") !== checkpoint.sessionId ||
        sha256(requiredString(source, "message_content")) !== requiredString(source, "content_digest")
      )
        throw new Error(`Context checkpoint ${checkpointId} source ${messageId} failed verification`);
    }
    return checkpoint;
  };
  const getContextCheckpoint = async (checkpointId: string): Promise<ContextCheckpointRecord | undefined> => {
    const row = db.prepare("SELECT * FROM context_checkpoints WHERE checkpoint_id = ?").get(checkpointId);
    return row === undefined ? undefined : decodeContextCheckpoint(row);
  };
  const getActiveContextCheckpoint = async (
    sessionId: string,
  ): Promise<ContextCheckpointRecord | undefined> => {
    const row = db
      .prepare(`SELECT checkpoint.*
         FROM session_context_state AS state
         JOIN context_checkpoints AS checkpoint
           ON checkpoint.checkpoint_id = state.active_checkpoint_id
         WHERE state.session_id = ?`)
      .get(sessionId);
    return row === undefined ? undefined : decodeContextCheckpoint(row);
  };
  const getContextCheckpointLineage = async (
    checkpointId: string,
  ): Promise<readonly ContextCheckpointRecord[]> => {
    const lineage: ContextCheckpointRecord[] = [];
    const seen = new Set<string>();
    let currentId: string | undefined = checkpointId;
    while (currentId !== undefined) {
      if (seen.has(currentId)) throw new Error(`Context checkpoint lineage contains a cycle at ${currentId}`);
      if (lineage.length >= 4096) throw new Error("Context checkpoint lineage exceeds its safety bound");
      seen.add(currentId);
      const checkpoint = await getContextCheckpoint(currentId);
      if (!checkpoint) throw new Error(`Context checkpoint lineage is missing ${currentId}`);
      lineage.push(checkpoint);
      currentId = checkpoint.previousCheckpointId;
    }
    return Object.freeze(lineage.reverse());
  };
  const activateContextCheckpoint: NoesisWorkspaceStore["operational"]["contextCheckpoints"]["activate"] =
    async ({ checkpoint, expectedActiveCheckpointId, expectedContextMessageIds }) =>
      database.transaction(() => {
        z.string().min(1).parse(checkpoint.checkpointId);
        z.string().min(1).parse(checkpoint.sessionId);
        z.enum(["legacy_snapshot", "note_delta"]).parse(checkpoint.summaryKind);
        z.string().min(1).max(32000).parse(checkpoint.summary);
        z.string()
          .regex(/^[a-f0-9]{64}$/u)
          .parse(checkpoint.summaryDigest);
        z.string()
          .regex(/^[a-f0-9]{64}$/u)
          .parse(checkpoint.sourceDigest);
        z.number().int().positive().max(1000000).parse(checkpoint.tokenBudget);
        z.number().int().positive().parse(checkpoint.estimatedSummaryTokens);
        SensitivitySchema.parse(checkpoint.sensitivity);
        checkpointUsageSchema.parse(checkpoint.usage);
        if (checkpoint.sources.length === 0)
          throw new Error("A context checkpoint must cover at least one message");
        const sourceMessageIds = checkpoint.sources.map((source) => source.messageId);
        if (new Set(sourceMessageIds).size !== sourceMessageIds.length)
          throw new Error("A context checkpoint cannot repeat a source message");
        if (checkpoint.lastCoveredMessageId !== checkpoint.sources.at(-1)?.messageId)
          throw new Error("A context checkpoint's last covered message must be its final source");
        if (sha256(checkpoint.summary) !== checkpoint.summaryDigest)
          throw new Error(`Context checkpoint ${checkpoint.checkpointId} failed summary digest verification`);
        if (sha256(canonicalJson(checkpoint.sources)) !== checkpoint.sourceDigest)
          throw new Error(`Context checkpoint ${checkpoint.checkpointId} failed source digest verification`);
        if (checkpoint.previousCheckpointId !== expectedActiveCheckpointId)
          throw new Error("A context checkpoint must extend the expected active checkpoint");
        if (db.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(checkpoint.sessionId) === undefined)
          throw new Error(`Unknown context checkpoint session ${checkpoint.sessionId}`);
        const activeRow = db
          .prepare("SELECT active_checkpoint_id FROM session_context_state WHERE session_id = ?")
          .get(checkpoint.sessionId);
        const activeCheckpointId =
          activeRow === undefined ? undefined : requiredString(activeRow, "active_checkpoint_id");
        if (activeCheckpointId !== expectedActiveCheckpointId)
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          return Object.freeze(
            createConditionalObject({
              status: "conflict" as const,
            } as const)
              .addOptional(!(activeCheckpointId === undefined) ? { activeCheckpointId } : undefined)
              .finish(),
          );
        if (new Set(expectedContextMessageIds).size !== expectedContextMessageIds.length)
          throw new Error("Expected context cannot repeat a message");
        if (sourceMessageIds.length > expectedContextMessageIds.length)
          throw new Error("Context checkpoint sources exceed the expected context");
        for (const [ordinal, sourceMessageId] of sourceMessageIds.entries()) {
          if (expectedContextMessageIds[ordinal] !== sourceMessageId)
            throw new Error("Context checkpoint sources must be an exact prefix of the expected context");
        }
        const expectedFirstRetainedMessageId = expectedContextMessageIds[sourceMessageIds.length];
        if (checkpoint.firstRetainedMessageId !== expectedFirstRetainedMessageId)
          throw new Error("Context checkpoint retained tail must immediately follow its covered sources");
        const expectedMessages = new Map<string, DatabaseRow>();
        const expectedMessageChunkSize = 500;
        for (let start = 0; start < expectedContextMessageIds.length; start += expectedMessageChunkSize) {
          const chunk = expectedContextMessageIds.slice(start, start + expectedMessageChunkSize);
          const messagePlaceholders = chunk.map(() => "?").join(", ");
          for (const row of db
            .prepare(`SELECT message_id, session_id, content
               FROM messages
               WHERE message_id IN (${messagePlaceholders})`)
            .all(...chunk))
            expectedMessages.set(requiredString(row, "message_id"), row);
        }
        if (
          expectedMessages.size !== expectedContextMessageIds.length ||
          [...expectedMessages.values()].some(
            (message) => requiredString(message, "session_id") !== checkpoint.sessionId,
          )
        )
          throw new Error("Expected context contains a message missing from the checkpoint session");
        const existing = db
          .prepare("SELECT * FROM context_checkpoints WHERE checkpoint_id = ?")
          .get(checkpoint.checkpointId);
        if (existing !== undefined) {
          const decoded = decodeContextCheckpoint(existing);
          if (!isDeepStrictEqual(decoded, checkpoint))
            throw new Error(`Context checkpoint identity collision: ${checkpoint.checkpointId}`);
        } else {
          for (const source of checkpoint.sources) {
            const message = expectedMessages.get(source.messageId);
            if (message === undefined || sha256(requiredString(message, "content")) !== source.contentDigest)
              throw new Error(`Context checkpoint source ${source.messageId} is missing or changed`);
          }
          if (checkpoint.firstRetainedMessageId !== undefined) {
            if (expectedMessages.get(checkpoint.firstRetainedMessageId) === undefined)
              throw new Error(
                `Context checkpoint retained message ${checkpoint.firstRetainedMessageId} is missing`,
              );
          }
          db.prepare(`INSERT INTO context_checkpoints(
              checkpoint_id, session_id, previous_checkpoint_id, summary_kind, summary, summary_digest,
              source_digest, first_retained_message_id, last_covered_message_id, token_budget,
              estimated_summary_tokens, sensitivity, provider, model, thinking_level, usage_json,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            checkpoint.checkpointId,
            checkpoint.sessionId,
            checkpoint.previousCheckpointId ?? null,
            checkpoint.summaryKind,
            checkpoint.summary,
            checkpoint.summaryDigest,
            checkpoint.sourceDigest,
            checkpoint.firstRetainedMessageId ?? null,
            checkpoint.lastCoveredMessageId,
            checkpoint.tokenBudget,
            checkpoint.estimatedSummaryTokens,
            checkpoint.sensitivity,
            checkpoint.provider,
            checkpoint.model,
            checkpoint.thinkingLevel,
            canonicalJson(checkpoint.usage),
            checkpoint.createdAt,
          );
          const insertSource =
            db.prepare(`INSERT INTO context_checkpoint_sources(checkpoint_id, ordinal, message_id, content_digest)
             VALUES (?, ?, ?, ?)`);
          for (const [ordinal, source] of checkpoint.sources.entries())
            insertSource.run(checkpoint.checkpointId, ordinal, source.messageId, source.contentDigest);
          db.prepare("INSERT INTO context_checkpoint_seals(checkpoint_id, sealed_at) VALUES (?, ?)").run(
            checkpoint.checkpointId,
            checkpoint.createdAt,
          );
        }
        db.prepare(`INSERT INTO session_context_state(session_id, active_checkpoint_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             active_checkpoint_id = excluded.active_checkpoint_id,
             updated_at = excluded.updated_at`).run(
          checkpoint.sessionId,
          checkpoint.checkpointId,
          checkpoint.createdAt,
        );
        recordActivity(
          systemActor,
          "context_checkpoint.activated",
          "context_checkpoint",
          checkpoint.checkpointId,
          checkpoint.sources,
        );
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze({ status: "activated" as const, checkpoint });
      });
  const registerTurnTimelineEntry = (
    turnId: string,
    timelineSequence: number,
    entryKind: "message" | "tool_call",
    entryId: string,
  ): void => {
    z.number().int().nonnegative().parse(timelineSequence);
    const existingByPosition = db
      .prepare(`SELECT entry_kind, entry_id
         FROM turn_timeline_entries
         WHERE turn_id = ? AND timeline_sequence = ?`)
      .get(turnId, timelineSequence);
    if (existingByPosition !== undefined) {
      if (
        requiredString(existingByPosition, "entry_kind") !== entryKind ||
        requiredString(existingByPosition, "entry_id") !== entryId
      )
        throw new Error(`Turn ${turnId} timeline position ${String(timelineSequence)} is already occupied`);
      return;
    }
    const existingByEntry = db
      .prepare(`SELECT turn_id, timeline_sequence
         FROM turn_timeline_entries
         WHERE entry_kind = ? AND entry_id = ?`)
      .get(entryKind, entryId);
    if (existingByEntry !== undefined) {
      if (
        requiredString(existingByEntry, "turn_id") !== turnId ||
        requiredNumber(existingByEntry, "timeline_sequence") !== timelineSequence
      )
        throw new Error(`Timeline entry ${entryKind}:${entryId} already has a different position`);
      return;
    }
    db.prepare(`INSERT INTO turn_timeline_entries(turn_id, timeline_sequence, entry_kind, entry_id)
       VALUES (?, ?, ?, ?)`).run(turnId, timelineSequence, entryKind, entryId);
  };
  const putSession = async (record: SessionRecord): Promise<DatabaseRowRef> => {
    database.transaction(() => {
      db.prepare(`INSERT INTO sessions(
          session_id, parent_session_id, project_root, title, status, provider, model, runtime,
          created_at, updated_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          title = excluded.title, status = excluded.status, provider = excluded.provider,
          model = excluded.model, runtime = excluded.runtime, updated_at = excluded.updated_at,
          metadata_json = excluded.metadata_json`).run(
        record.sessionId,
        record.parentSessionId ?? null,
        record.projectRoot ?? null,
        record.title,
        record.status,
        record.provider,
        record.model,
        record.runtime,
        record.createdAt,
        record.updatedAt,
        JSON.stringify(record.metadata),
      );
      recordActivity(systemActor, "session.put", "session", record.sessionId);
    });
    return databaseRef("sessions", record.sessionId);
  };
  const sessionHasConversationActivity = (sessionId: string): boolean =>
    db.prepare(`SELECT 1 FROM sessions WHERE session_id = ? AND ${SESSION_HAS_ACTIVITY}`).get(sessionId) !==
    undefined;
  /** Which of these sessions some recorded evidence cites. Reads every JSON column once, however many are asked for. */
  const sessionsCitedAsEvidence = (sessionIds: readonly string[]): ReadonlySet<string> => {
    const cited = new Set<string>();
    if (sessionIds.length === 0) return cited;
    const columns = db
      .prepare(`SELECT schema.name AS table_name, column.name AS column_name
        FROM sqlite_schema AS schema
        JOIN pragma_table_info(schema.name) AS column
        WHERE schema.type = 'table'
          AND schema.name NOT LIKE 'sqlite_%'
          AND substr(column.name, -5) = '_json'`)
      .all();
    for (const row of columns) {
      const table = quoteSqlIdentifier(requiredString(row, "table_name"));
      const column = quoteSqlIdentifier(requiredString(row, "column_name"));
      const references = db
        .prepare(`SELECT DISTINCT json_extract(reference.value, '$.rowId') AS session_id
          FROM ${table} AS record,
            json_tree(
              CASE WHEN instr(record.${column}, '"sessions"') > 0 AND json_valid(record.${column})
                THEN record.${column} ELSE NULL END
            ) AS reference
          WHERE reference.type = 'object'
            AND json_extract(reference.value, '$.kind') = 'database_row'
            AND json_extract(reference.value, '$.table') = 'sessions'
            AND json_extract(reference.value, '$.rowId') IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(sessionIds));
      for (const reference of references) cited.add(requiredString(reference, "session_id"));
    }
    return cited;
  };
  const removeSessionSearchDocuments = (sessionId: string): void => {
    db.prepare(`DELETE FROM search_fts
      WHERE document_id IN (SELECT document_id FROM search_documents WHERE session_id = ?)`).run(sessionId);
    db.prepare("DELETE FROM search_documents WHERE session_id = ?").run(sessionId);
  };
  const deleteSessionRecord = (
    sessionId: string,
    deletedAt: string,
    cited = sessionsCitedAsEvidence([sessionId]),
  ): "purged" | "retained-for-audit" | "missing" => {
    const row = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
    if (row === undefined) return "missing";
    const session = decodeSession(row);
    if (session.status === "running") throw new Error(`Running session ${sessionId} cannot be deleted`);
    const existingDeletedAt = session.metadata["deletedAt"];
    if (typeof existingDeletedAt === "string") return "retained-for-audit";
    removeSessionSearchDocuments(sessionId);
    const purged =
      !cited.has(sessionId) &&
      Number(
        db
          .prepare(`DELETE FROM sessions
        WHERE session_id = ?
          AND NOT EXISTS(SELECT 1 FROM sessions WHERE parent_session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM messages WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM tool_calls WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM outcomes WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM foreground_turns WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM user_intents WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM codemode_executions WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM workflow_runs WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM model_calls WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM context_checkpoints WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM session_context_state WHERE session_id = ?)
          AND NOT EXISTS(SELECT 1 FROM frozen_turn_plans WHERE session_id = ?)`)
          .run(
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
            sessionId,
          ).changes,
      ) === 1;
    if (purged) {
      recordActivity(systemActor, "session.purged", "session", sessionId);
      return "purged";
    }
    // Nothing is shown anywhere for a session that is gone, and no answer finds it any more.
    db.prepare("DELETE FROM surface_messages WHERE session_id = ?").run(sessionId);
    db.prepare("UPDATE sessions SET metadata_json = ?, updated_at = ? WHERE session_id = ?").run(
      JSON.stringify({ ...session.metadata, deletedAt }),
      deletedAt,
      sessionId,
    );
    recordActivity(systemActor, "session.deleted", "session", sessionId);
    return "retained-for-audit";
  };
  const deleteSession = async (
    sessionId: string,
    deletedAt: string,
  ): Promise<"purged" | "retained-for-audit" | "missing"> =>
    database.transaction(() => deleteSessionRecord(sessionId, deletedAt));
  const deleteEmptySession = async (sessionId: string, deletedAt: string): Promise<boolean> =>
    database.transaction(() => {
      const session = db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(sessionId);
      if (session === undefined || requiredString(session, "status") === "running") return false;
      if (sessionHasConversationActivity(sessionId)) return false;
      return deleteSessionRecord(sessionId, deletedAt) !== "missing";
    });
  const deleteEmptySessions = async (deletedAt: string): Promise<number> =>
    database.transaction(() => {
      const empty = db
        .prepare(`SELECT session_id FROM sessions
           WHERE ${VISIBLE_SESSION} AND NOT ${SESSION_HAS_ACTIVITY} AND status != 'running'`)
        .all()
        .map((row) => requiredString(row, "session_id"));
      const cited = sessionsCitedAsEvidence(empty);
      for (const sessionId of empty) deleteSessionRecord(sessionId, deletedAt, cited);
      return empty.length;
    });
  const deleteSilentRuns: OperationalRepositories["sessions"]["deleteSilentRuns"] = async ({
    before,
    silence,
    deletedAt,
  }) =>
    database.transaction(() => {
      const silent = db
        .prepare(`SELECT session_id FROM sessions
           WHERE ${VISIBLE_SESSION} AND ${TRIGGER_SESSION}
             AND json_type(metadata_json, '$.trigger.session') IS NULL
             AND status != 'running' AND updated_at < ?
             AND NOT EXISTS(SELECT 1 FROM sessions AS fork WHERE fork.parent_session_id = sessions.session_id
               AND json_extract(fork.metadata_json, '$.kind') IS NOT 'subagent')
             AND NOT EXISTS(SELECT 1 FROM unread_results WHERE unread_results.session_id = sessions.session_id)
             AND NOT EXISTS(SELECT 1 FROM detached_runs JOIN workflow_runs USING (run_id)
               WHERE workflow_runs.session_id = sessions.session_id AND detached_runs.state != 'told')
             AND NOT EXISTS(SELECT 1 FROM user_intents WHERE user_intents.session_id = sessions.session_id
               AND (user_intents.source = 'client' OR user_intents.status IN ('pending', 'dispatching')))
             AND ? = (SELECT trim(messages.content) FROM messages
               WHERE messages.session_id = sessions.session_id AND messages.role = 'assistant'
               ORDER BY messages.created_at DESC, messages.rowid DESC LIMIT 1)`)
        .all(before, silence)
        .map((row) => requiredString(row, "session_id"));
      const cited = sessionsCitedAsEvidence(silent);
      for (const sessionId of silent) deleteSessionRecord(sessionId, deletedAt, cited);
      return silent.length;
    });
  const moveSessionToProject = async (
    sessionId: string,
    projectRoot: string,
    movedAt: string,
  ): Promise<SessionRecord> =>
    database.transaction(() => {
      const row = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
      if (row === undefined) throw new Error(`Session ${sessionId} does not exist`);
      const session = decodeSession(row);
      if (session.status === "running") throw new Error(`Running session ${sessionId} cannot be moved`);
      if (session.projectRoot === undefined)
        throw new Error(`Session ${sessionId} has no project directory to move from`);
      db.prepare(`INSERT INTO session_project_moves(session_id, from_root, to_root, moved_at)
         VALUES (?, ?, ?, ?)`).run(sessionId, session.projectRoot, projectRoot, movedAt);
      db.prepare("UPDATE sessions SET project_root = ? WHERE session_id = ?").run(projectRoot, sessionId);
      recordActivity(systemActor, "session.moved", "session", sessionId);
      return Object.freeze({ ...session, projectRoot });
    });
  const putMessage = async (record: MessageRecord): Promise<DatabaseRowRef> => {
    database.transaction(() => {
      const turnId =
        typeof record.metadata["turnId"] === "string" && record.metadata["turnId"].length > 0
          ? record.metadata["turnId"]
          : undefined;
      if (record.timelineSequence !== undefined && turnId === undefined)
        throw new Error(`Message ${record.messageId} has a timeline position without a turn`);
      if (record.timelineSequence !== undefined && turnId !== undefined) {
        const turn = db.prepare("SELECT session_id FROM foreground_turns WHERE turn_id = ?").get(turnId);
        if (turn === undefined || requiredString(turn, "session_id") !== record.sessionId)
          throw new Error(`Message ${record.messageId} turn does not belong to its session`);
      }
      db.prepare(`INSERT INTO messages(message_id, session_id, role, content, sensitivity, created_at, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        record.messageId,
        record.sessionId,
        record.role,
        record.content,
        record.sensitivity,
        record.createdAt,
        JSON.stringify(record.metadata),
      );
      if (record.timelineSequence !== undefined && turnId !== undefined)
        registerTurnTimelineEntry(turnId, record.timelineSequence, "message", record.messageId);
      recordActivity(systemActor, "message.append", "message", record.messageId);
    });
    return databaseRef("messages", record.messageId);
  };
  const getUserIntent = (intentId: string, sessionId: string): UserIntentRecord | undefined =>
    decodeOptional(
      db
        .prepare("SELECT * FROM user_intents WHERE intent_id = ? AND session_id = ?")
        .get(intentId, sessionId),
      decodeUserIntent,
    );
  const targetTurnStatus = (
    turnId: string | undefined,
    sessionId: string,
  ): "running" | "completed" | "aborted" | "failed" | undefined => {
    if (turnId === undefined) return undefined;
    const target = db
      .prepare("SELECT session_id, status FROM foreground_turns WHERE turn_id = ?")
      .get(turnId);
    if (target === undefined) return undefined;
    if (requiredString(target, "session_id") !== sessionId)
      throw new Error(`Foreground turn ${turnId} does not belong to session ${sessionId}`);
    return z.enum(["running", "completed", "aborted", "failed"]).parse(requiredString(target, "status"));
  };
  const userIntentMessageState = (intent: UserIntentRecord): "missing" | "verified" => {
    if (intent.targetTurnId === undefined) return "missing";
    const messages = db
      .prepare(`SELECT content, metadata_json
         FROM messages
         WHERE session_id = ?
           AND role = 'user'
           AND json_valid(metadata_json)
           AND json_extract(metadata_json, '$.turnId') = ?
           AND json_extract(metadata_json, '$.sourceIntentId') = ?`)
      .all(intent.sessionId, intent.targetTurnId, intent.intentId);
    if (messages.length === 0) return "missing";
    for (const message of messages) {
      if (
        composerContentDigest(
          requiredString(message, "content"),
          ComposerAttachmentsSchema.parse(
            JSON.parse(requiredString(message, "metadata_json"))["attachments"] ?? [],
          ),
        ) !== intent.contentDigest
      )
        throw new Error(`User intent ${intent.intentId} durable message content does not match its digest`);
    }
    return "verified";
  };
  const deliverUserIntent = (
    intent: UserIntentRecord,
    deliveredAt: string,
    activityType: string,
  ): UserIntentRecord | undefined => {
    if (intent.targetTurnId === undefined) return undefined;
    if (userIntentMessageState(intent) !== "verified")
      throw new Error(`User intent ${intent.intentId} has no matching durable user message`);
    const delivered = db
      .prepare(`UPDATE user_intents
         SET status = 'delivered', text = NULL, attachments_json = '[]', delivered_at = ?, unresolved_at = NULL, updated_at = ?
         WHERE intent_id = ? AND session_id = ? AND status IN ('dispatching', 'unresolved')
           AND target_turn_id = ?`)
      .run(deliveredAt, deliveredAt, intent.intentId, intent.sessionId, intent.targetTurnId);
    if (Number(delivered.changes) !== 1) return undefined;
    recordActivity(systemActor, activityType, "user_intent", intent.intentId, [
      { targetTurnId: intent.targetTurnId },
    ]);
    return getUserIntent(intent.intentId, intent.sessionId);
  };
  const enqueueUserIntent = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["enqueue"]>[0],
  ): Promise<UserIntentRecord> =>
    database.transaction(() => {
      const intentId = z.string().min(1).parse(request.intentId);
      const sessionId = z.string().min(1).parse(request.sessionId);
      const attachments = ComposerAttachmentsSchema.parse(request.attachments ?? []);
      for (const attachment of attachments) {
        if (attachment.mimeType !== attachment.artifact.mediaType)
          throw new Error("Attachment MIME does not match artifact");
        assertStoredReference(db, attachment.artifact);
      }
      if (attachments.length === 0) z.string().trim().min(1).parse(request.text);
      const createdAt = z.string().min(1).parse(request.createdAt);
      const contentDigest = composerContentDigest(request.text, request.attachments);
      const existing = getUserIntent(intentId, sessionId);
      if (existing !== undefined) {
        if (
          existing.contentDigest !== contentDigest ||
          existing.queuedBehindTurnId !== request.queuedBehindTurnId
        )
          throw new Error(`User intent ${intentId} already exists with a different identity`);
        return existing;
      }
      const colliding = db.prepare("SELECT session_id FROM user_intents WHERE intent_id = ?").get(intentId);
      if (colliding !== undefined)
        throw new Error(`User intent ${intentId} already belongs to another session`);
      if (request.queuedBehindTurnId !== undefined) {
        const queuedBehind = db
          .prepare("SELECT session_id FROM foreground_turns WHERE turn_id = ?")
          .get(request.queuedBehindTurnId);
        if (queuedBehind === undefined || requiredString(queuedBehind, "session_id") !== sessionId)
          throw new Error(`User intent ${intentId} queued-behind turn does not belong to its session`);
      }
      const queueSequence = requiredNumber(
        db
          .prepare(`SELECT COALESCE(MAX(queue_sequence), 0) + 1 AS next_sequence
             FROM user_intents
             WHERE session_id = ?`)
          .get(sessionId),
        "next_sequence",
      );
      db.prepare(`INSERT INTO user_intents(
          intent_id, session_id, source, text, attachments_json, content_digest, delivery_mode, status, queue_sequence,
          queued_behind_turn_id, target_turn_id, created_at, updated_at,
          promoted_at, delivered_at, unresolved_at, withdrawn_at, attempt_count, surface, surface_conversation,
          surface_sender
        ) VALUES (?, ?, ?, ?, ?, ?, 'turn', 'pending', ?, ?, NULL, ?, ?, NULL, NULL, NULL, NULL, 0, ?, ?, ?)`).run(
        intentId,
        sessionId,
        request.source ?? "client",
        request.text,
        JSON.stringify(attachments),
        contentDigest,
        queueSequence,
        request.queuedBehindTurnId ?? null,
        createdAt,
        createdAt,
        request.surface?.name ?? null,
        request.surface?.conversation ?? null,
        request.surface?.sender ?? null,
      );
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      recordActivity(systemActor, "user_intent.enqueued", "user_intent", intentId, [
        createConditionalObject({
          sessionId,
          mode: "turn",
        } as const)
          .addOptional(
            request.queuedBehindTurnId ? { queuedBehindTurnId: request.queuedBehindTurnId } : undefined,
          )
          .finish(),
      ]);
      const inserted = getUserIntent(intentId, sessionId);
      if (inserted === undefined) throw new Error(`User intent ${intentId} disappeared after enqueue`);
      return inserted;
    });
  const reroutePendingUserIntents = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["reroutePending"]>[0],
  ): Promise<readonly UserIntentRecord[]> =>
    database.transaction(() => {
      const sourceSessionId = z.string().min(1).parse(request.sourceSessionId);
      const destinationSessionId = z.string().min(1).parse(request.destinationSessionId);
      if (sourceSessionId === destinationSessionId)
        throw new Error("Pending user intents can only be rerouted into a different session");
      const reroutedAt = z.string().min(1).parse(request.reroutedAt);
      if (db.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(destinationSessionId) === undefined)
        throw new Error(`Destination session ${destinationSessionId} does not exist`);
      const sourceIds = new Set<string>();
      const destinationIds = new Set<string>();
      const pairs = request.intents.map((item) => {
        const sourceIntentId = z.string().min(1).parse(item.sourceIntentId);
        const destinationIntentId = z.string().min(1).parse(item.destinationIntentId);
        if (sourceIds.has(sourceIntentId)) throw new Error(`Duplicate source intent ${sourceIntentId}`);
        if (destinationIds.has(destinationIntentId))
          throw new Error(`Duplicate destination intent ${destinationIntentId}`);
        sourceIds.add(sourceIntentId);
        destinationIds.add(destinationIntentId);
        const source = getUserIntent(sourceIntentId, sourceSessionId);
        if (source === undefined) throw new Error(`Source user intent ${sourceIntentId} does not exist`);
        return { source, destinationIntentId };
      });
      pairs.sort((left, right) => left.source.queueSequence - right.source.queueSequence);
      let nextSequence = requiredNumber(
        db
          .prepare(`SELECT COALESCE(MAX(queue_sequence), 0) + 1 AS next_sequence
             FROM user_intents
             WHERE session_id = ?`)
          .get(destinationSessionId),
        "next_sequence",
      );
      const rerouted: UserIntentRecord[] = [];
      for (const { source, destinationIntentId } of pairs) {
        const existing = getUserIntent(destinationIntentId, destinationSessionId);
        if (existing !== undefined) {
          if (
            source.status !== "withdrawn" ||
            existing.status !== "pending" ||
            existing.contentDigest !== source.contentDigest ||
            existing.createdAt !== source.createdAt
          )
            throw new Error(
              `Destination user intent ${destinationIntentId} already exists with a different reroute identity`,
            );
          rerouted.push(existing);
          nextSequence = Math.max(nextSequence, existing.queueSequence + 1);
          continue;
        }
        const collision = db
          .prepare("SELECT session_id FROM user_intents WHERE intent_id = ?")
          .get(destinationIntentId);
        if (collision !== undefined)
          throw new Error(
            `Destination user intent ${destinationIntentId} already belongs to another session`,
          );
        if (source.status !== "pending" || source.deliveryMode !== "turn" || source.text === undefined)
          throw new Error(`Source user intent ${source.intentId} is no longer pending`);
        const withdrawn = db
          .prepare(`UPDATE user_intents
             SET status = 'withdrawn', withdrawn_at = ?, updated_at = ?
             WHERE intent_id = ? AND session_id = ? AND status = 'pending' AND delivery_mode = 'turn'`)
          .run(reroutedAt, reroutedAt, source.intentId, sourceSessionId);
        if (Number(withdrawn.changes) !== 1)
          throw new Error(`Source user intent ${source.intentId} changed during reroute`);
        db.prepare(`INSERT INTO user_intents(
            intent_id, session_id, source, text, attachments_json, content_digest, delivery_mode, status,
            queue_sequence, queued_behind_turn_id, target_turn_id, created_at, updated_at,
            promoted_at, delivered_at, unresolved_at, withdrawn_at, attempt_count,
            surface, surface_conversation, surface_sender
          ) SELECT ?, ?, ?, ?, ?, ?, 'turn', 'pending', ?, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, 0,
              surface, surface_conversation, surface_sender
            FROM user_intents WHERE intent_id = ?`).run(
          destinationIntentId,
          destinationSessionId,
          source.source,
          source.text,
          JSON.stringify(source.attachments ?? []),
          source.contentDigest,
          nextSequence,
          source.createdAt,
          reroutedAt,
          // Where it came from moves with it, so its turn still answers on the surface.
          source.intentId,
        );
        recordActivity(systemActor, "user_intent.rerouted_from", "user_intent", source.intentId, [
          { destinationSessionId, destinationIntentId },
        ]);
        recordActivity(systemActor, "user_intent.rerouted_to", "user_intent", destinationIntentId, [
          { sourceSessionId, sourceIntentId: source.intentId },
        ]);
        const inserted = getUserIntent(destinationIntentId, destinationSessionId);
        if (inserted === undefined)
          throw new Error(`Destination user intent ${destinationIntentId} disappeared after reroute`);
        rerouted.push(inserted);
        nextSequence += 1;
      }
      return Object.freeze(rerouted);
    });
  const enqueueAndPromoteUserIntentToSteer = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["enqueueAndPromoteToSteer"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const intentId = z.string().min(1).parse(request.intentId);
      const sessionId = z.string().min(1).parse(request.sessionId);
      const attachments = ComposerAttachmentsSchema.parse(request.attachments ?? []);
      for (const attachment of attachments) {
        if (attachment.mimeType !== attachment.artifact.mediaType)
          throw new Error("Attachment MIME does not match artifact");
        assertStoredReference(db, attachment.artifact);
      }
      if (attachments.length === 0) z.string().trim().min(1).parse(request.text);
      const text = request.text;
      const targetTurnId = z.string().min(1).parse(request.targetTurnId);
      const createdAt = z.string().min(1).parse(request.createdAt);
      const promotedAt = z.string().min(1).parse(request.promotedAt);
      const contentDigest = composerContentDigest(text, attachments);
      const existing = getUserIntent(intentId, sessionId);
      if (existing !== undefined) {
        if (
          existing.contentDigest !== contentDigest ||
          existing.queuedBehindTurnId !== targetTurnId ||
          existing.createdAt !== createdAt ||
          existing.deliveryMode !== "steer" ||
          existing.targetTurnId !== targetTurnId ||
          existing.promotedAt !== promotedAt
        )
          throw new Error(`User intent ${intentId} already exists with a different identity`);
        return existing;
      }
      const colliding = db.prepare("SELECT session_id FROM user_intents WHERE intent_id = ?").get(intentId);
      if (colliding !== undefined)
        throw new Error(`User intent ${intentId} already belongs to another session`);
      const target = db
        .prepare("SELECT session_id, status FROM foreground_turns WHERE turn_id = ?")
        .get(targetTurnId);
      if (
        target === undefined ||
        requiredString(target, "session_id") !== sessionId ||
        requiredString(target, "status") !== "running"
      )
        return undefined;
      const queueSequence = requiredNumber(
        db
          .prepare(`SELECT COALESCE(MAX(queue_sequence), 0) + 1 AS next_sequence
             FROM user_intents
             WHERE session_id = ?`)
          .get(sessionId),
        "next_sequence",
      );
      db.prepare(`INSERT INTO user_intents(
          intent_id, session_id, text, attachments_json, content_digest, delivery_mode, status, queue_sequence,
          queued_behind_turn_id, target_turn_id, created_at, updated_at,
          held_at, promoted_at, delivered_at, unresolved_at, withdrawn_at, steer_origin, attempt_count
        ) VALUES (?, ?, ?, ?, ?, 'steer', 'dispatching', ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, 'explicit', 1)`).run(
        intentId,
        sessionId,
        text,
        JSON.stringify(attachments),
        contentDigest,
        queueSequence,
        targetTurnId,
        targetTurnId,
        createdAt,
        promotedAt,
        promotedAt,
      );
      recordActivity(systemActor, "user_intent.enqueued", "user_intent", intentId, [
        { sessionId, mode: "turn", queuedBehindTurnId: targetTurnId },
      ]);
      recordActivity(systemActor, "user_intent.promoted_to_steer", "user_intent", intentId, [
        { targetTurnId },
      ]);
      const inserted = getUserIntent(intentId, sessionId);
      if (inserted === undefined)
        throw new Error(`User intent ${intentId} disappeared after atomic steer promotion`);
      return inserted;
    });
  const holdExplicitUserIntentSteer = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["holdExplicitSteer"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const intentId = z.string().min(1).parse(request.intentId);
      const sessionId = z.string().min(1).parse(request.sessionId);
      const attachments = ComposerAttachmentsSchema.parse(request.attachments ?? []);
      for (const attachment of attachments) {
        if (attachment.mimeType !== attachment.artifact.mediaType)
          throw new Error("Attachment MIME does not match artifact");
        assertStoredReference(db, attachment.artifact);
      }
      if (attachments.length === 0) z.string().trim().min(1).parse(request.text);
      const text = request.text;
      const targetTurnId = z.string().min(1).parse(request.targetTurnId);
      const createdAt = z.string().min(1).parse(request.createdAt);
      const heldAt = z.string().min(1).parse(request.heldAt);
      const contentDigest = composerContentDigest(text, attachments);
      const existing = getUserIntent(intentId, sessionId);
      if (existing !== undefined) {
        if (
          existing.contentDigest !== contentDigest ||
          existing.targetTurnId !== targetTurnId ||
          existing.createdAt !== createdAt ||
          existing.heldAt !== heldAt ||
          existing.steerOrigin !== "explicit"
        )
          throw new Error(`User intent ${intentId} already exists with a different identity`);
        return existing;
      }
      const target = db
        .prepare("SELECT session_id, status FROM foreground_turns WHERE turn_id = ?")
        .get(targetTurnId);
      if (
        target === undefined ||
        requiredString(target, "session_id") !== sessionId ||
        requiredString(target, "status") !== "running"
      )
        return undefined;
      const queueSequence = requiredNumber(
        db
          .prepare(`SELECT COALESCE(MAX(queue_sequence), 0) + 1 AS next_sequence
             FROM user_intents WHERE session_id = ?`)
          .get(sessionId),
        "next_sequence",
      );
      db.prepare(`INSERT INTO user_intents(
          intent_id, session_id, text, attachments_json, content_digest, delivery_mode, status, queue_sequence,
          queued_behind_turn_id, target_turn_id, created_at, updated_at,
          held_at, promoted_at, delivered_at, unresolved_at, withdrawn_at, steer_origin, attempt_count
        ) VALUES (?, ?, ?, ?, ?, 'steer', 'held', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 'explicit', 0)`).run(
        intentId,
        sessionId,
        text,
        JSON.stringify(attachments),
        contentDigest,
        queueSequence,
        targetTurnId,
        targetTurnId,
        createdAt,
        heldAt,
        heldAt,
      );
      recordActivity(systemActor, "user_intent.held_explicit_steer", "user_intent", intentId, [
        { targetTurnId },
      ]);
      const inserted = getUserIntent(intentId, sessionId);
      if (inserted === undefined) throw new Error(`User intent ${intentId} disappeared after hold`);
      return inserted;
    });
  const holdNewestPendingUserIntentToSteer = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["holdNewestPendingToSteer"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const target = db
        .prepare("SELECT session_id, status FROM foreground_turns WHERE turn_id = ?")
        .get(request.targetTurnId);
      if (
        target === undefined ||
        requiredString(target, "session_id") !== request.sessionId ||
        requiredString(target, "status") !== "running"
      )
        return undefined;
      const candidate = db
        .prepare(`SELECT intent_id FROM user_intents
           WHERE session_id = ? AND status = 'pending' AND delivery_mode = 'turn' AND source = 'client'
           ORDER BY queue_sequence DESC LIMIT 1`)
        .get(request.sessionId);
      if (candidate === undefined) return undefined;
      const intentId = requiredString(candidate, "intent_id");
      const held = db
        .prepare(`UPDATE user_intents
           SET status = 'held', delivery_mode = 'steer', target_turn_id = ?, held_at = ?,
               steer_origin = 'queued', updated_at = ?
           WHERE intent_id = ? AND session_id = ? AND status = 'pending' AND delivery_mode = 'turn'`)
        .run(request.targetTurnId, request.heldAt, request.heldAt, intentId, request.sessionId);
      if (Number(held.changes) !== 1) return undefined;
      recordActivity(systemActor, "user_intent.held_queued_steer", "user_intent", intentId, [
        { targetTurnId: request.targetTurnId },
      ]);
      return getUserIntent(intentId, request.sessionId);
    });
  const activateHeldUserIntentSteer = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["activateHeldSteer"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const current = getUserIntent(request.intentId, request.sessionId);
      if (current === undefined) return undefined;
      if (current.status === "dispatching")
        return current.targetTurnId === request.targetTurnId ? current : undefined;
      if (
        current.status !== "held" ||
        current.deliveryMode !== "steer" ||
        current.targetTurnId !== request.targetTurnId
      )
        return undefined;
      const target = db
        .prepare("SELECT session_id, status FROM foreground_turns WHERE turn_id = ?")
        .get(request.targetTurnId);
      if (
        target === undefined ||
        requiredString(target, "session_id") !== request.sessionId ||
        requiredString(target, "status") !== "running"
      )
        return undefined;
      const activated = db
        .prepare(`UPDATE user_intents
           SET status = 'dispatching', promoted_at = ?, updated_at = ?, attempt_count = attempt_count + 1
           WHERE intent_id = ? AND session_id = ? AND status = 'held'
             AND delivery_mode = 'steer' AND target_turn_id = ?`)
        .run(
          request.promotedAt,
          request.promotedAt,
          request.intentId,
          request.sessionId,
          request.targetTurnId,
        );
      if (Number(activated.changes) !== 1) return undefined;
      recordActivity(systemActor, "user_intent.held_steer_activated", "user_intent", request.intentId, [
        { targetTurnId: request.targetTurnId },
      ]);
      return getUserIntent(request.intentId, request.sessionId);
    });
  const releaseHeldUserIntentSteer = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["releaseHeldSteer"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const current = getUserIntent(request.intentId, request.sessionId);
      if (
        current === undefined ||
        current.status !== "held" ||
        current.deliveryMode !== "steer" ||
        current.targetTurnId !== request.targetTurnId
      )
        return undefined;
      if (current.steerOrigin === "queued") {
        db.prepare(`UPDATE user_intents
           SET status = 'pending', delivery_mode = 'turn', target_turn_id = NULL,
               held_at = NULL, steer_origin = NULL, updated_at = ?
           WHERE intent_id = ? AND session_id = ? AND status = 'held'`).run(
          request.releasedAt,
          request.intentId,
          request.sessionId,
        );
        recordActivity(systemActor, "user_intent.held_steer_requeued", "user_intent", request.intentId);
      } else {
        db.prepare(`UPDATE user_intents
           SET status = 'withdrawn', delivery_mode = 'turn', target_turn_id = NULL,
               held_at = NULL, steer_origin = NULL, withdrawn_at = ?, updated_at = ?
           WHERE intent_id = ? AND session_id = ? AND status = 'held'`).run(
          request.releasedAt,
          request.releasedAt,
          request.intentId,
          request.sessionId,
        );
        recordActivity(
          systemActor,
          "user_intent.held_explicit_steer_withdrawn",
          "user_intent",
          request.intentId,
        );
      }
      return getUserIntent(request.intentId, request.sessionId);
    });
  const claimOldestPendingUserIntent = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["claimOldestPending"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      z.string().min(1).parse(request.sessionId);
      z.string().min(1).parse(request.targetTurnId);
      z.string().min(1).parse(request.claimedAt);
      const candidate = db
        .prepare(`SELECT intent_id
           FROM user_intents
           WHERE session_id = ? AND status = 'pending' AND delivery_mode = 'turn'
             AND (source = 'client' OR ?)
           ORDER BY source != 'client', queue_sequence
           LIMIT 1`)
        .get(request.sessionId, request.onlyFromClients ? 0 : 1);
      if (candidate === undefined) return undefined;
      const intentId = requiredString(candidate, "intent_id");
      const collidingTarget = db
        .prepare("SELECT session_id FROM foreground_turns WHERE turn_id = ?")
        .get(request.targetTurnId);
      if (collidingTarget !== undefined)
        throw new Error(`Foreground turn ${request.targetTurnId} already exists`);
      const claimed = db
        .prepare(`UPDATE user_intents
           SET status = 'dispatching', target_turn_id = ?, updated_at = ?,
               attempt_count = attempt_count + 1
           WHERE intent_id = ? AND session_id = ?
             AND status = 'pending' AND delivery_mode = 'turn'`)
        .run(request.targetTurnId, request.claimedAt, intentId, request.sessionId);
      if (Number(claimed.changes) !== 1) return undefined;
      recordActivity(systemActor, "user_intent.claimed", "user_intent", intentId, [
        { targetTurnId: request.targetTurnId },
      ]);
      return getUserIntent(intentId, request.sessionId);
    });
  const promoteNewestPendingUserIntent = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["promoteNewestPendingToSteer"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const target = db
        .prepare("SELECT session_id, status FROM foreground_turns WHERE turn_id = ?")
        .get(request.targetTurnId);
      if (
        target === undefined ||
        requiredString(target, "session_id") !== request.sessionId ||
        requiredString(target, "status") !== "running"
      )
        return undefined;
      const candidate = db
        .prepare(`SELECT intent_id
           FROM user_intents
           WHERE session_id = ? AND status = 'pending' AND delivery_mode = 'turn' AND source = 'client'
           ORDER BY queue_sequence DESC
           LIMIT 1`)
        .get(request.sessionId);
      if (candidate === undefined) return undefined;
      const intentId = requiredString(candidate, "intent_id");
      const promoted = db
        .prepare(`UPDATE user_intents
           SET status = 'dispatching', delivery_mode = 'steer', target_turn_id = ?,
               promoted_at = ?, steer_origin = 'queued', updated_at = ?,
               attempt_count = attempt_count + 1
           WHERE intent_id = ? AND session_id = ?
             AND status = 'pending' AND delivery_mode = 'turn'`)
        .run(request.targetTurnId, request.promotedAt, request.promotedAt, intentId, request.sessionId);
      if (Number(promoted.changes) !== 1) return undefined;
      recordActivity(systemActor, "user_intent.promoted_to_steer", "user_intent", intentId, [
        { targetTurnId: request.targetTurnId },
      ]);
      return getUserIntent(intentId, request.sessionId);
    });
  const withdrawUserIntentInTransaction = (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["withdraw"]>[0],
  ): UserIntentRecord | undefined => {
    const withdrawn = db
      .prepare(`UPDATE user_intents
           SET status = 'withdrawn', delivery_mode = 'turn', target_turn_id = NULL,
               held_at = NULL, promoted_at = NULL, unresolved_at = NULL, steer_origin = NULL,
               withdrawn_at = ?, updated_at = ?
           WHERE intent_id = ? AND session_id = ? AND status IN ('pending', 'unresolved')`)
      .run(request.withdrawnAt, request.withdrawnAt, request.intentId, request.sessionId);
    if (Number(withdrawn.changes) !== 1) return undefined;
    recordActivity(systemActor, "user_intent.withdrawn", "user_intent", request.intentId);
    return getUserIntent(request.intentId, request.sessionId);
  };
  const withdrawUserIntent = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["withdraw"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => withdrawUserIntentInTransaction(request));
  const withdrawUnconsumedSteerDispatch = async (
    request: Parameters<
      NoesisWorkspaceStore["operational"]["userIntents"]["withdrawUnconsumedSteerDispatch"]
    >[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      z.string().min(1).parse(request.sessionId);
      z.string().min(1).parse(request.intentId);
      z.string().min(1).parse(request.targetTurnId);
      z.string().min(1).parse(request.withdrawnAt);
      const current = getUserIntent(request.intentId, request.sessionId);
      if (current === undefined) return undefined;
      if (current.status === "withdrawn")
        return current.queuedBehindTurnId === request.targetTurnId ? current : undefined;
      if (
        current.status !== "dispatching" ||
        current.deliveryMode !== "steer" ||
        current.targetTurnId !== request.targetTurnId
      )
        return undefined;
      const withdrawn = db
        .prepare(`UPDATE user_intents
           SET status = 'withdrawn', delivery_mode = 'turn', target_turn_id = NULL,
               held_at = NULL, promoted_at = NULL, unresolved_at = NULL, steer_origin = NULL,
               withdrawn_at = ?, updated_at = ?
           WHERE intent_id = ? AND session_id = ?
             AND status = 'dispatching' AND delivery_mode = 'steer' AND target_turn_id = ?`)
        .run(
          request.withdrawnAt,
          request.withdrawnAt,
          request.intentId,
          request.sessionId,
          request.targetTurnId,
        );
      if (Number(withdrawn.changes) !== 1) return undefined;
      recordActivity(systemActor, "user_intent.withdrawn_unconsumed_steer", "user_intent", request.intentId, [
        { targetTurnId: request.targetTurnId },
      ]);
      return getUserIntent(request.intentId, request.sessionId);
    });
  const markUserIntentDelivered = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["markDelivered"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const current = getUserIntent(request.intentId, request.sessionId);
      if (current === undefined) return undefined;
      if (current.status === "delivered")
        return current.targetTurnId === request.targetTurnId && userIntentMessageState(current) === "verified"
          ? current
          : undefined;
      if (
        (current.status !== "dispatching" && current.status !== "unresolved") ||
        current.targetTurnId !== request.targetTurnId
      )
        return undefined;
      if (current.deliveryMode === "steer")
        throw new Error("Steer delivery must be committed with recordSteerDelivery");
      if (targetTurnStatus(request.targetTurnId, request.sessionId) !== "completed") return undefined;
      return deliverUserIntent(current, request.deliveredAt, "user_intent.delivered");
    });
  const recordSteerDelivery = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["recordSteerDelivery"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const current = getUserIntent(request.intentId, request.sessionId);
      if (current === undefined || current.targetTurnId !== request.targetTurnId) return undefined;
      if (composerContentDigest(request.text, request.attachments) !== current.contentDigest)
        throw new Error(`Steer delivery text for intent ${request.intentId} does not match its digest`);
      if (
        current.status !== "dispatching" &&
        current.status !== "unresolved" &&
        current.status !== "delivered"
      )
        return undefined;
      if (current.deliveryMode !== "steer") return undefined;
      const messageId = `${request.targetTurnId}:steer:${request.intentId}`;
      if (current.status === "delivered") {
        const existing = decodeOptional(
          db
            .prepare(`SELECT m.*, timeline.timeline_sequence
               FROM messages AS m
               LEFT JOIN turn_timeline_entries AS timeline
                 ON timeline.entry_kind = 'message' AND timeline.entry_id = m.message_id
               WHERE m.message_id = ?`)
            .get(messageId),
          decodeMessage,
        );
        return userIntentMessageState(current) === "verified" &&
          existing?.timelineSequence === request.timelineSequence
          ? current
          : undefined;
      }
      const target = db
        .prepare("SELECT session_id FROM foreground_turns WHERE turn_id = ?")
        .get(request.targetTurnId);
      if (target === undefined || requiredString(target, "session_id") !== request.sessionId)
        throw new Error(`User intent ${request.intentId} target turn does not belong to its session`);
      const metadata = Object.freeze({
        turnId: request.targetTurnId,
        sourceIntentId: request.intentId,
        deliveryMode: "steer",
        ...createConditionalObject({})
          .addOptional(request.attachments?.length ? { attachments: request.attachments } : undefined)
          .finish(),
      });
      const existingMessage = decodeOptional(
        db
          .prepare(`SELECT m.*, timeline.timeline_sequence
             FROM messages AS m
             LEFT JOIN turn_timeline_entries AS timeline
               ON timeline.entry_kind = 'message' AND timeline.entry_id = m.message_id
             WHERE m.message_id = ?`)
          .get(messageId),
        decodeMessage,
      );
      if (existingMessage === undefined) {
        db.prepare(`INSERT INTO messages(message_id, session_id, role, content, sensitivity, created_at, metadata_json)
           VALUES (?, ?, 'user', ?, ?, ?, ?)`).run(
          messageId,
          request.sessionId,
          request.text,
          request.sensitivity,
          request.deliveredAt,
          JSON.stringify(metadata),
        );
        registerTurnTimelineEntry(request.targetTurnId, request.timelineSequence, "message", messageId);
        recordActivity(systemActor, "message.append", "message", messageId);
      } else if (
        existingMessage.sessionId !== request.sessionId ||
        existingMessage.role !== "user" ||
        existingMessage.content !== request.text ||
        existingMessage.sensitivity !== request.sensitivity ||
        existingMessage.createdAt !== request.deliveredAt ||
        existingMessage.timelineSequence !== request.timelineSequence ||
        !isDeepStrictEqual(existingMessage.metadata, metadata)
      ) {
        throw new Error(`Steer delivery message ${messageId} already exists with different content`);
      }
      const refreshed = getUserIntent(request.intentId, request.sessionId);
      if (refreshed === undefined) return undefined;
      if (refreshed.status === "delivered")
        return userIntentMessageState(refreshed) === "verified" ? refreshed : undefined;
      return deliverUserIntent(refreshed, request.deliveredAt, "user_intent.delivered");
    });
  const markUserIntentUnresolved = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["markUnresolved"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const current = getUserIntent(request.intentId, request.sessionId);
      if (current === undefined) return undefined;
      if (current.status === "delivered")
        return current.targetTurnId === request.targetTurnId && userIntentMessageState(current) === "verified"
          ? current
          : undefined;
      if (current.status === "unresolved")
        return current.targetTurnId === request.targetTurnId ? current : undefined;
      if (current.status !== "dispatching" || current.targetTurnId !== request.targetTurnId) return undefined;
      if (
        userIntentMessageState(current) === "verified" &&
        targetTurnStatus(current.targetTurnId, current.sessionId) === "completed"
      )
        return deliverUserIntent(
          current,
          request.unresolvedAt,
          "user_intent.delivery_confirmed_while_marking_unresolved",
        );
      const unresolved = db
        .prepare(`UPDATE user_intents
           SET status = 'unresolved', unresolved_at = ?, updated_at = ?
           WHERE intent_id = ? AND session_id = ? AND status = 'dispatching'
             AND target_turn_id = ?`)
        .run(
          request.unresolvedAt,
          request.unresolvedAt,
          request.intentId,
          request.sessionId,
          request.targetTurnId,
        );
      if (Number(unresolved.changes) !== 1) return undefined;
      recordActivity(systemActor, "user_intent.delivery_unresolved", "user_intent", request.intentId, [
        { targetTurnId: request.targetTurnId },
      ]);
      return getUserIntent(request.intentId, request.sessionId);
    });
  const releaseUnconsumedUserIntentDispatch = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["releaseUnconsumedDispatch"]>[0],
  ): Promise<UserIntentRecord | undefined> =>
    database.transaction(() => {
      const current = getUserIntent(request.intentId, request.sessionId);
      if (current === undefined) return undefined;
      if (
        current.status === "pending" &&
        current.deliveryMode === "turn" &&
        current.targetTurnId === undefined
      )
        return current;
      if (current.status !== "dispatching") return undefined;
      const messageState = userIntentMessageState(current);
      const turnStatus = targetTurnStatus(current.targetTurnId, current.sessionId);
      if (messageState === "verified" && turnStatus === "completed")
        return deliverUserIntent(
          current,
          request.releasedAt,
          "user_intent.delivery_confirmed_during_release",
        );
      const hasCrashVisibleDispatch = messageState === "verified";
      const released = hasCrashVisibleDispatch
        ? db
            .prepare(`UPDATE user_intents
               SET status = 'unresolved', unresolved_at = ?, updated_at = ?
               WHERE intent_id = ? AND session_id = ? AND status = 'dispatching'`)
            .run(request.releasedAt, request.releasedAt, request.intentId, request.sessionId)
        : db
            .prepare(`UPDATE user_intents
               SET status = 'pending', delivery_mode = 'turn', target_turn_id = NULL,
                   held_at = NULL, promoted_at = NULL, steer_origin = NULL, updated_at = ?
               WHERE intent_id = ? AND session_id = ? AND status = 'dispatching'`)
            .run(request.releasedAt, request.intentId, request.sessionId);
      if (Number(released.changes) !== 1) return undefined;
      recordActivity(
        systemActor,
        hasCrashVisibleDispatch ? "user_intent.delivery_unresolved" : "user_intent.dispatch_released",
        "user_intent",
        request.intentId,
      );
      return getUserIntent(request.intentId, request.sessionId);
    });
  const recoverDispatchingUserIntents = async (
    request: Parameters<NoesisWorkspaceStore["operational"]["userIntents"]["recoverDispatching"]>[0],
  ): Promise<{
    readonly released: number;
    readonly delivered: number;
    readonly unresolved: number;
  }> =>
    database.transaction(() => {
      let released = 0;
      let delivered = 0;
      let unresolved = 0;
      const continues = ({ targetTurnId }: UserIntentRecord): boolean =>
        request.continuedTurnId !== undefined && targetTurnId === request.continuedTurnId;
      const heldRows = db
        .prepare(`SELECT * FROM user_intents
           WHERE session_id = ? AND status = 'held'
           ORDER BY queue_sequence`)
        .all(request.sessionId)
        .map(decodeUserIntent)
        .filter((intent) => !continues(intent));
      for (const intent of heldRows) {
        if (intent.steerOrigin === "queued") {
          db.prepare(`UPDATE user_intents
             SET status = 'pending', delivery_mode = 'turn', target_turn_id = NULL,
                 held_at = NULL, steer_origin = NULL, updated_at = ?
             WHERE intent_id = ? AND session_id = ? AND status = 'held'`).run(
            request.recoveredAt,
            intent.intentId,
            request.sessionId,
          );
          recordActivity(systemActor, "user_intent.recovered_pending", "user_intent", intent.intentId);
          released += 1;
          continue;
        }
        db.prepare(`UPDATE user_intents
           SET status = 'unresolved', unresolved_at = ?, updated_at = ?
           WHERE intent_id = ? AND session_id = ? AND status = 'held'`).run(
          request.recoveredAt,
          request.recoveredAt,
          intent.intentId,
          request.sessionId,
        );
        recordActivity(systemActor, "user_intent.recovered_unresolved", "user_intent", intent.intentId);
        unresolved += 1;
      }
      const rows = db
        .prepare(`SELECT *
           FROM user_intents
           WHERE session_id = ? AND status = 'dispatching'
           ORDER BY queue_sequence`)
        .all(request.sessionId)
        .map(decodeUserIntent)
        .filter((intent) => !continues(intent));
      for (const intent of rows) {
        const turnStatus = targetTurnStatus(intent.targetTurnId, request.sessionId);
        const messageState = userIntentMessageState(intent);
        if (messageState === "verified" && turnStatus === "completed") {
          deliverUserIntent(intent, request.recoveredAt, "user_intent.recovered_delivered");
          delivered += 1;
          continue;
        }
        if (intent.deliveryMode === "steer" || messageState === "verified" || turnStatus !== undefined) {
          db.prepare(`UPDATE user_intents
             SET status = 'unresolved', unresolved_at = ?, updated_at = ?
             WHERE intent_id = ? AND session_id = ? AND status = 'dispatching'`).run(
            request.recoveredAt,
            request.recoveredAt,
            intent.intentId,
            request.sessionId,
          );
          recordActivity(systemActor, "user_intent.recovered_unresolved", "user_intent", intent.intentId);
          unresolved += 1;
          continue;
        }
        db.prepare(`UPDATE user_intents
           SET status = 'pending', delivery_mode = 'turn', target_turn_id = NULL,
               held_at = NULL, promoted_at = NULL, steer_origin = NULL, updated_at = ?
           WHERE intent_id = ? AND session_id = ? AND status = 'dispatching'`).run(
          request.recoveredAt,
          intent.intentId,
          request.sessionId,
        );
        recordActivity(systemActor, "user_intent.recovered_pending", "user_intent", intent.intentId);
        released += 1;
      }
      return Object.freeze({ released, delivered, unresolved });
    });
  const putToolCall = async (record: ToolCallRecord): Promise<DatabaseRowRef> => {
    database.transaction(() => {
      const currentRow = db
        .prepare(`SELECT calls.*, timeline.timeline_sequence
           FROM tool_calls AS calls
           LEFT JOIN turn_timeline_entries AS timeline
             ON timeline.entry_kind = 'tool_call' AND timeline.entry_id = calls.tool_call_id
           WHERE calls.tool_call_id = ?`)
        .get(record.toolCallId);
      const current = currentRow === undefined ? undefined : decodeToolCall(currentRow);
      if (record.timelineSequence !== undefined && record.turnId === undefined)
        throw new Error(`Tool call ${record.toolCallId} has a timeline position without a turn`);
      if (record.turnId) {
        const turn = db
          .prepare("SELECT session_id FROM foreground_turns WHERE turn_id = ?")
          .get(record.turnId);
        if (turn === undefined || requiredString(turn, "session_id") !== record.sessionId)
          throw new Error(`Tool call ${record.toolCallId} turn does not belong to its session`);
      }
      if (record.parentToolCallId) {
        const parent = db
          .prepare("SELECT session_id, turn_id FROM tool_calls WHERE tool_call_id = ?")
          .get(record.parentToolCallId);
        if (
          parent === undefined ||
          requiredString(parent, "session_id") !== record.sessionId ||
          optionalString(parent, "turn_id") !== record.turnId
        )
          throw new Error(`Tool call ${record.toolCallId} parent does not share its session and turn`);
      }
      if (record.executionId) {
        const execution = db
          .prepare("SELECT session_id, turn_id FROM codemode_executions WHERE execution_id = ?")
          .get(record.executionId);
        if (
          execution === undefined ||
          requiredString(execution, "session_id") !== record.sessionId ||
          optionalString(execution, "turn_id") !== record.turnId
        )
          throw new Error(`Tool call ${record.toolCallId} execution does not share its session and turn`);
      }
      if (currentRow !== undefined) {
        if (!current) throw new Error(`Tool call ${record.toolCallId} could not be decoded`);
        if (current.sequence === undefined)
          throw new Error(`Tool call ${record.toolCallId} has no durable action sequence`);
        const from = current.status;
        const allowed = {
          requested: ["running", "completed", "failed", "denied", "ambiguous"],
          running: ["completed", "failed", "denied", "ambiguous"],
          completed: [],
          failed: [],
          denied: [],
          ambiguous: [],
        } satisfies Readonly<Record<string, readonly ToolCallRecord["status"][]>>;
        if (from !== record.status && !permitsTransition(allowed, from, record.status))
          throw new Error(`Invalid tool-call transition ${from} -> ${record.status}`);
        if (current.executionId && current.executionId !== record.executionId)
          throw new Error(`Tool call ${record.toolCallId} changed its execution lineage`);
        if (record.sequence !== undefined && record.sequence !== current.sequence)
          throw new Error(`Tool call ${record.toolCallId} changed its action sequence`);
        if (record.timelineSequence !== undefined && record.timelineSequence !== current.timelineSequence)
          throw new Error(`Tool call ${record.toolCallId} changed its turn timeline position`);
        if (
          !isDeepStrictEqual(
            immutableToolCallIdentity(current, current.sequence),
            immutableToolCallIdentity(record, current.sequence, current.timelineSequence),
          )
        )
          throw new Error(`Tool call ${record.toolCallId} changed its immutable identity`);
        if (
          allowed[from]?.length === 0 &&
          !isDeepStrictEqual(
            persistedToolCall(current, current.sequence),
            persistedToolCall(record, current.sequence, current.timelineSequence),
          )
        )
          throw new Error(`Terminal tool call ${record.toolCallId} is immutable`);
      }
      const actionSequence =
        current === undefined
          ? requiredNumber(
              db
                .prepare(`SELECT COALESCE(MAX(action_sequence), 0) + 1 AS next_sequence
                   FROM tool_calls
                   WHERE session_id = ?`)
                .get(record.sessionId),
              "next_sequence",
            )
          : (() => {
              if (current.sequence === undefined)
                throw new Error(`Tool call ${record.toolCallId} has no durable action sequence`);
              return current.sequence;
            })();
      db.prepare(`INSERT INTO tool_calls(
          tool_call_id, session_id, turn_id, message_id, parent_tool_call_id, execution_id,
          tool_name, request_json, update_json, response_json, action_sequence,
          status, sensitivity, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool_call_id) DO UPDATE SET
          execution_id = excluded.execution_id, update_json = excluded.update_json,
          response_json = excluded.response_json, status = excluded.status,
          completed_at = excluded.completed_at`).run(
        record.toolCallId,
        record.sessionId,
        record.turnId ?? null,
        record.messageId ?? null,
        record.parentToolCallId ?? null,
        record.executionId ?? null,
        record.toolName,
        JSON.stringify(record.request),
        record.update === undefined ? null : JSON.stringify(record.update),
        record.response === undefined ? null : JSON.stringify(record.response),
        actionSequence,
        record.status,
        record.sensitivity,
        record.createdAt,
        record.completedAt ?? null,
      );
      const timelineSequence = record.timelineSequence ?? current?.timelineSequence;
      if (timelineSequence !== undefined && record.turnId !== undefined)
        registerTurnTimelineEntry(record.turnId, timelineSequence, "tool_call", record.toolCallId);
      recordActivity(systemActor, "tool_call.put", "tool_call", record.toolCallId);
    });
    return databaseRef("tool_calls", record.toolCallId);
  };
  const readProgramDefinition = async (program: {
    readonly mode: "script" | "workflow";
    /** Namespaces to look in. A workflow run does not say which owner its definition has. */
    readonly owners: readonly string[];
    readonly anyFolder?: boolean;
    readonly name: string;
    readonly revision: number;
    readonly definitionRevisionId: string;
  }): Promise<JsonValue> => {
    const definition = [...program.owners, ...(program.anyFolder ? ["folder:*"] : [])]
      .map((owner) =>
        db
          .prepare(`SELECT revision.snapshot_path, revision.content_digest
           FROM definition_revision_metadata AS metadata
           JOIN file_revisions AS revision
             ON revision.revision_id = metadata.definition_revision_id
           WHERE metadata.namespace ${owner === "folder:*" ? "GLOB" : "="} ?
             AND metadata.definition_id = ?
             AND metadata.revision = ?
             AND metadata.definition_revision_id = ?`)
          .get(
            `program:${owner}:${program.mode}`,
            program.name,
            program.revision,
            program.definitionRevisionId,
          ),
      )
      .find((row) => row !== undefined);
    if (definition === undefined)
      throw new Error("Operational record must reference one exact Program revision");
    return JsonValueSchema.parse(
      JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(
          await readRevisionBytes(
            requiredString(definition, "snapshot_path"),
            requiredString(definition, "content_digest"),
          ),
        ),
      ),
    );
  };
  const putCodeExecution = async (record: CodeExecutionRecord): Promise<void> => {
    if (record.program) {
      if (record.program.projectId !== undefined && record.projectId !== record.program.projectId)
        throw new Error(`Codemode execution ${record.executionId} Program project does not match its owner`);
      const manifest = ScriptProgramManifestSchema.parse(
        await readProgramDefinition({
          ...record.program,
          owners: [
            record.program.folderId !== undefined
              ? `folder:${record.program.folderId}`
              : (record.program.projectId ?? "global"),
          ],
        }),
      );
      if (
        manifest.name !== record.program.name ||
        manifest.revision !== record.program.revision ||
        manifest.sourceRevision.contentDigest !== record.sourceDigest
      )
        throw new Error(
          `Codemode execution ${record.executionId} does not match its exact Program definition`,
        );
      assertStoredReference(db, manifest.sourceRevision);
    }
    database.transaction(() => {
      const currentRow = db
        .prepare("SELECT * FROM codemode_executions WHERE execution_id = ?")
        .get(record.executionId);
      if (currentRow === undefined && !record.sourceArtifactId)
        throw new Error(`Codemode execution ${record.executionId} requires a source artifact`);
      if (record.sourceArtifactId) {
        const sourceArtifact = db
          .prepare("SELECT content_digest FROM artifacts WHERE artifact_id = ?")
          .get(record.sourceArtifactId);
        if (
          sourceArtifact === undefined ||
          requiredString(sourceArtifact, "content_digest") !== record.sourceDigest
        )
          throw new Error(
            `Codemode execution ${record.executionId} source artifact does not match its source digest`,
          );
      }
      if (record.parentExecutionId) {
        const parent = db
          .prepare(`SELECT session_id, turn_id, project_id
             FROM codemode_executions
             WHERE execution_id = ?`)
          .get(record.parentExecutionId);
        if (
          parent === undefined ||
          requiredString(parent, "session_id") !== record.sessionId ||
          optionalString(parent, "turn_id") !== record.turnId ||
          optionalString(parent, "project_id") !== record.projectId
        )
          throw new Error(
            `Codemode execution ${record.executionId} parent does not share its project, session, and turn`,
          );
      }
      if (record.turnId) {
        const turn = db
          .prepare("SELECT session_id FROM foreground_turns WHERE turn_id = ?")
          .get(record.turnId);
        if (turn === undefined || requiredString(turn, "session_id") !== record.sessionId)
          throw new Error(`Codemode execution ${record.executionId} turn does not belong to its session`);
      }
      if (currentRow !== undefined) {
        const current = decodeCodeExecution(currentRow);
        const transitions = {
          running: ["running", "completed", "failed", "cancelled", "interrupted"],
          completed: ["completed"],
          failed: ["failed"],
          cancelled: ["cancelled"],
          interrupted: ["interrupted"],
        } satisfies Readonly<Record<CodeExecutionRecord["status"], readonly CodeExecutionRecord["status"][]>>;
        if (!permitsTransition(transitions, current.status, record.status))
          throw new Error(`Invalid codemode transition ${current.status} -> ${record.status}`);
        const currentIdentity = {
          ...current,
          status: record.status,
          result: record.result,
          error: record.error,
          stdoutArtifactId: record.stdoutArtifactId,
          stderrArtifactId: record.stderrArtifactId,
          callCount: record.callCount,
          completedAt: record.completedAt,
        };
        if (
          !isDeepStrictEqual(JSON.parse(JSON.stringify(currentIdentity)), JSON.parse(JSON.stringify(record)))
        )
          throw new Error(`Codemode execution ${record.executionId} changed its immutable identity`);
        if (record.callCount < current.callCount)
          throw new Error(`Codemode execution ${record.executionId} cannot reduce its call count`);
        if (
          current.status !== "running" &&
          !isDeepStrictEqual(JSON.parse(JSON.stringify(current)), JSON.parse(JSON.stringify(record)))
        )
          throw new Error(`Terminal codemode execution ${record.executionId} is immutable`);
      }
      db.prepare(`INSERT INTO codemode_executions(
          execution_id, logical_execution_id, parent_execution_id, session_id, project_id, turn_id,
          catalog_id, catalog_digest,
          source_digest,
          program_project_id, program_folder_id, program_mode, program_name, program_revision, program_definition_revision_id,
          source_artifact_id, stdout_artifact_id, stderr_artifact_id,
          status, result_json, error, call_count, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(execution_id) DO UPDATE SET
          status = excluded.status, result_json = excluded.result_json, error = excluded.error,
          stdout_artifact_id = excluded.stdout_artifact_id,
          stderr_artifact_id = excluded.stderr_artifact_id,
          call_count = excluded.call_count, completed_at = excluded.completed_at`).run(
        record.executionId,
        record.logicalExecutionId,
        record.parentExecutionId ?? null,
        record.sessionId,
        record.projectId ?? null,
        record.turnId ?? null,
        record.catalogId,
        record.catalogDigest,
        record.sourceDigest,
        record.program?.projectId ?? null,
        record.program?.folderId ?? null,
        record.program?.mode ?? null,
        record.program?.name ?? null,
        record.program?.revision ?? null,
        record.program?.definitionRevisionId ?? null,
        record.sourceArtifactId ?? null,
        record.stdoutArtifactId ?? null,
        record.stderrArtifactId ?? null,
        record.status,
        record.result === undefined ? null : JSON.stringify(record.result),
        record.error ?? null,
        record.callCount,
        record.startedAt,
        record.completedAt ?? null,
      );
      recordActivity(
        systemActor,
        `codemode_execution.${record.status}`,
        "codemode_execution",
        record.executionId,
      );
    });
  };
  const putModelCall = async (record: ModelCallRecord): Promise<void> => {
    database.transaction(() => {
      const parent = db
        .prepare("SELECT session_id, turn_id FROM codemode_executions WHERE execution_id = ?")
        .get(record.parentExecutionId);
      if (
        parent === undefined ||
        requiredString(parent, "session_id") !== record.sessionId ||
        optionalString(parent, "turn_id") !== record.turnId
      )
        throw new Error(`Model call ${record.modelCallId} does not belong to its parent execution`);
      for (const artifactId of [
        record.contextArtifactId,
        record.requestArtifactId,
        record.outputArtifactId,
      ]) {
        if (
          artifactId &&
          db.prepare("SELECT 1 FROM artifacts WHERE artifact_id = ?").get(artifactId) === undefined
        )
          throw new Error(`Model call ${record.modelCallId} references unknown artifact ${artifactId}`);
      }
      const currentRow = db
        .prepare("SELECT * FROM model_calls WHERE model_call_id = ?")
        .get(record.modelCallId);
      const current = currentRow === undefined ? undefined : decodeModelCall(currentRow);
      if (current !== undefined) {
        const transitions = {
          running: ["running", "completed", "failed", "cancelled", "interrupted"],
          completed: ["completed"],
          failed: ["failed"],
          cancelled: ["cancelled"],
          interrupted: ["interrupted"],
        } satisfies Readonly<Record<ModelCallRecord["status"], readonly ModelCallRecord["status"][]>>;
        if (!permitsTransition(transitions, current.status, record.status))
          throw new Error(`Invalid model-call transition ${current.status} -> ${record.status}`);
        const currentIdentity = {
          ...current,
          outputArtifactId: record.outputArtifactId,
          status: record.status,
          usage: record.usage,
          latencyMs: record.latencyMs,
          error: record.error,
          completedAt: record.completedAt,
        };
        if (
          !isDeepStrictEqual(JSON.parse(JSON.stringify(currentIdentity)), JSON.parse(JSON.stringify(record)))
        )
          throw new Error(`Model call ${record.modelCallId} changed its immutable identity`);
        if (
          current.status !== "running" &&
          !isDeepStrictEqual(JSON.parse(JSON.stringify(current)), JSON.parse(JSON.stringify(record)))
        )
          throw new Error(`Terminal model call ${record.modelCallId} is immutable`);
      }
      if (current === undefined) {
        db.prepare(`INSERT INTO model_calls(
            model_call_id, parent_execution_id, session_id, turn_id, context_artifact_id,
            request_artifact_id, output_artifact_id, provider, model, thinking_level,
            context_refs_json, status, input_tokens, output_tokens, total_tokens,
            estimated_cost, latency_ms, error, started_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          record.modelCallId,
          record.parentExecutionId,
          record.sessionId,
          record.turnId ?? null,
          record.contextArtifactId ?? null,
          record.requestArtifactId,
          record.outputArtifactId ?? null,
          record.provider,
          record.model,
          record.thinkingLevel,
          JSON.stringify(record.contextRefs),
          record.status,
          record.usage?.inputTokens ?? null,
          record.usage?.outputTokens ?? null,
          record.usage?.totalTokens ?? null,
          record.usage?.estimatedCost ?? null,
          record.latencyMs ?? null,
          record.error ?? null,
          record.startedAt,
          record.completedAt ?? null,
        );
      } else {
        const updated = db
          .prepare(`UPDATE model_calls SET
            output_artifact_id = ?, status = ?, input_tokens = ?, output_tokens = ?,
            total_tokens = ?, estimated_cost = ?, latency_ms = ?, error = ?, completed_at = ?
          WHERE model_call_id = ? AND status = ?`)
          .run(
            record.outputArtifactId ?? null,
            record.status,
            record.usage?.inputTokens ?? null,
            record.usage?.outputTokens ?? null,
            record.usage?.totalTokens ?? null,
            record.usage?.estimatedCost ?? null,
            record.latencyMs ?? null,
            record.error ?? null,
            record.completedAt ?? null,
            record.modelCallId,
            current.status,
          );
        if (Number(updated.changes) !== 1)
          throw new Error(`Model call ${record.modelCallId} changed during persistence`);
      }
      recordActivity(
        systemActor,
        `model_call.${record.status}`,
        "codemode_execution",
        record.parentExecutionId,
      );
    });
  };
  const putSubAgent = async (record: SubAgentRecord): Promise<void> => {
    database.transaction(() => {
      const currentRow = db.prepare("SELECT * FROM sub_agents WHERE agent_id = ?").get(record.agentId);
      const current = currentRow === undefined ? undefined : decodeSubAgent(currentRow);
      if (current) {
        const transitions = {
          starting: ["starting", "running", "idle", "suspended", "closed"],
          running: ["running", "idle", "suspended", "closed"],
          idle: ["idle", "starting", "running", "suspended", "closed"],
          suspended: ["suspended", "closed"],
          closed: ["closed"],
        } satisfies Readonly<Record<SubAgentRecord["status"], readonly SubAgentRecord["status"][]>>;
        if (!permitsTransition(transitions, current.status, record.status))
          throw new Error(`Invalid subagent transition ${current.status} -> ${record.status}`);
        const comparable = {
          ...current,
          name: record.name,
          status: record.status,
          updatedAt: record.updatedAt,
          closedAt: record.closedAt,
        };
        if (!isDeepStrictEqual(JSON.parse(JSON.stringify(comparable)), JSON.parse(JSON.stringify(record))))
          throw new Error(`Subagent ${record.agentId} changed its immutable identity`);
        if (
          current.status === "closed" &&
          !isDeepStrictEqual(JSON.parse(JSON.stringify(current)), JSON.parse(JSON.stringify(record)))
        )
          throw new Error(`Closed subagent ${record.agentId} is immutable`);
        const updated = db
          .prepare(`UPDATE sub_agents
           SET name = ?, status = ?, updated_at = ?, closed_at = ?
           WHERE agent_id = ? AND status = ?`)
          .run(
            record.name ?? null,
            record.status,
            record.updatedAt,
            record.closedAt ?? null,
            record.agentId,
            current.status,
          );
        if (Number(updated.changes) !== 1)
          throw new Error(`Subagent ${record.agentId} changed during persistence`);
      } else {
        db.prepare(`INSERT INTO sub_agents(
            agent_id, child_session_id, project_id, origin_session_id, origin_turn_id,
            origin_execution_id, parent_agent_id, name, status, frozen_plan_json,
            frozen_plan_artifact_id, frozen_plan_digest, created_at, updated_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          record.agentId,
          record.childSessionId,
          record.projectId,
          record.originSessionId,
          record.originTurnId,
          record.originExecutionId,
          record.parentAgentId ?? null,
          record.name ?? null,
          record.status,
          canonicalJson(record.frozenPlan),
          record.frozenPlanArtifactId,
          record.frozenPlan.canonicalDigest,
          record.createdAt,
          record.updatedAt,
          record.closedAt ?? null,
        );
      }
      recordActivity(systemActor, `subagent.${record.status}`, "subagent", record.agentId);
    });
  };
  /** The caller holds the transaction. */
  const writeSubAgentTask = (record: SubAgentTaskRecord): void => {
    const currentRow = db.prepare("SELECT * FROM sub_agent_tasks WHERE task_id = ?").get(record.taskId);
    const current = currentRow === undefined ? undefined : decodeSubAgentTask(currentRow);
    if (current) {
      const transitions = {
        pending: ["pending", "running", "cancelled", "interrupted", "failed"],
        running: ["running", "completed", "failed", "cancelled", "interrupted"],
        completed: ["completed"],
        failed: ["failed"],
        cancelled: ["cancelled"],
        interrupted: ["interrupted"],
      } satisfies Readonly<Record<SubAgentTaskRecord["status"], readonly SubAgentTaskRecord["status"][]>>;
      if (!permitsTransition(transitions, current.status, record.status))
        throw new Error(`Invalid subagent task transition ${current.status} -> ${record.status}`);
      const comparable = {
        ...current,
        status: record.status,
        resultArtifactId: record.resultArtifactId,
        resultPreview: record.resultPreview,
        error: record.error,
        usage: record.usage,
        startedAt: record.startedAt,
        completedAt: record.completedAt,
      };
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(comparable)), JSON.parse(JSON.stringify(record))))
        throw new Error(`Subagent task ${record.taskId} changed its immutable identity`);
      if (
        current.status !== "pending" &&
        current.status !== "running" &&
        !isDeepStrictEqual(JSON.parse(JSON.stringify(current)), JSON.parse(JSON.stringify(record)))
      )
        throw new Error(`Terminal subagent task ${record.taskId} is immutable`);
      const updated = db
        .prepare(`UPDATE sub_agent_tasks SET
          status = ?, result_artifact_id = ?, result_preview = ?, error = ?, usage_json = ?,
          started_at = ?, completed_at = ?
        WHERE task_id = ? AND status = ?`)
        .run(
          record.status,
          record.resultArtifactId ?? null,
          record.resultPreview ?? null,
          record.error ?? null,
          record.usage ? canonicalJson(record.usage) : null,
          record.startedAt ?? null,
          record.completedAt ?? null,
          record.taskId,
          current.status,
        );
      if (Number(updated.changes) !== 1)
        throw new Error(`Subagent task ${record.taskId} changed during persistence`);
    } else {
      db.prepare(`INSERT INTO sub_agent_tasks(
          task_id, agent_id, trigger_message_id, status, result_artifact_id, result_preview,
          error, usage_json, created_at, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        record.taskId,
        record.agentId,
        record.triggerMessageId,
        record.status,
        record.resultArtifactId ?? null,
        record.resultPreview ?? null,
        record.error ?? null,
        record.usage ? canonicalJson(record.usage) : null,
        record.createdAt,
        record.startedAt ?? null,
        record.completedAt ?? null,
      );
    }
    recordActivity(systemActor, `subagent_task.${record.status}`, "subagent_task", record.taskId);
  };
  const putSubAgentTask = async (record: SubAgentTaskRecord): Promise<void> =>
    database.transaction(() => writeSubAgentTask(record));
  const insertAgentMessage = (record: AgentMailboxMessageRecord): void => {
    db.prepare(`INSERT INTO agent_messages(
        message_id, project_id, sender_kind, sender_id, recipient_kind, recipient_id,
        kind, content, sensitivity, status, sequence, task_id, created_at, claimed_at,
        delivered_at, failed_at, failure
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.messageId,
      record.projectId,
      record.sender.kind,
      record.sender.id,
      record.recipient.kind,
      record.recipient.id,
      record.kind,
      record.content,
      record.sensitivity,
      record.status,
      record.sequence,
      record.taskId ?? null,
      record.createdAt,
      record.claimedAt ?? null,
      record.deliveredAt ?? null,
      record.failedAt ?? null,
      record.failure ?? null,
    );
  };
  /** Gives a new message its place in its recipient's mailbox. The caller holds the transaction. */
  const acceptAgentMessage = (
    record: Omit<AgentMailboxMessageRecord, "sequence">,
  ): AgentMailboxMessageRecord => {
    const row = db
      .prepare(`SELECT COALESCE(MAX(sequence), 0) AS maximum
        FROM agent_messages WHERE recipient_kind = ? AND recipient_id = ?`)
      .get(record.recipient.kind, record.recipient.id);
    const message = Object.freeze({ ...record, sequence: requiredNumber(row, "maximum") + 1 });
    insertAgentMessage(message);
    recordActivity(systemActor, "agent_message.accepted", "agent_message", message.messageId);
    return message;
  };
  const settleSubAgentTask: OperationalRepositories["subAgents"]["settleTask"] = async ({
    task,
    settledAt,
    notice,
  }) =>
    database.transaction(() => {
      const { taskId, agentId } = task;
      const before = db.prepare("SELECT status FROM sub_agent_tasks WHERE task_id = ?").get(taskId);
      writeSubAgentTask(task);
      closeRun(db, { taskId, agentId }, settledAt);
      db.prepare(`UPDATE agent_messages SET status = 'delivered', delivered_at = ?
         WHERE status = 'claimed' AND message_id IN (
           SELECT entry_id FROM sub_agent_timeline_entries WHERE task_id = ? AND entry_kind = 'mailbox')`).run(
        settledAt,
        taskId,
      );
      // What nobody read before the task was cancelled must not start another one later.
      if (before !== undefined && requiredString(before, "status") === "pending")
        db.prepare(`UPDATE agent_messages SET status = 'failed', failed_at = ?,
             failure = 'The task ended before it read this message'
           WHERE status = 'accepted' AND task_id = ?`).run(settledAt, taskId);
      if (!notice) return undefined;
      const active =
        notice.recipient.kind === "subagent"
          ? db
              .prepare(`SELECT task_id FROM sub_agent_tasks
                 WHERE agent_id = ? AND status IN ('pending', 'running')`)
              .get(notice.recipient.id)
          : undefined;
      return acceptAgentMessage(
        active === undefined ? notice : { ...notice, taskId: requiredString(active, "task_id") },
      );
    });
  const putAgentMessage = async (record: AgentMailboxMessageRecord): Promise<void> => {
    database.transaction(() => {
      const currentRow = db
        .prepare("SELECT * FROM agent_messages WHERE message_id = ?")
        .get(record.messageId);
      const current = currentRow === undefined ? undefined : decodeAgentMailboxMessage(currentRow);
      if (!current) insertAgentMessage(record);
      else {
        const transitions = {
          accepted: ["accepted", "claimed", "failed"],
          claimed: ["accepted", "claimed", "delivered", "failed"],
          delivered: ["delivered"],
          failed: ["failed"],
        } satisfies Readonly<
          Record<AgentMailboxMessageRecord["status"], readonly AgentMailboxMessageRecord["status"][]>
        >;
        if (!permitsTransition(transitions, current.status, record.status))
          throw new Error(`Invalid agent-message transition ${current.status} -> ${record.status}`);
        const comparable = {
          ...current,
          status: record.status,
          claimedAt: record.claimedAt,
          deliveredAt: record.deliveredAt,
          failedAt: record.failedAt,
          failure: record.failure,
        };
        if (!isDeepStrictEqual(JSON.parse(JSON.stringify(comparable)), JSON.parse(JSON.stringify(record))))
          throw new Error(`Agent message ${record.messageId} changed its immutable identity`);
        const updated = db
          .prepare(`UPDATE agent_messages SET
            status = ?, claimed_at = ?, delivered_at = ?, failed_at = ?, failure = ?
          WHERE message_id = ? AND status = ?`)
          .run(
            record.status,
            record.claimedAt ?? null,
            record.deliveredAt ?? null,
            record.failedAt ?? null,
            record.failure ?? null,
            record.messageId,
            current.status,
          );
        if (Number(updated.changes) !== 1)
          throw new Error(`Agent message ${record.messageId} changed during persistence`);
      }
      recordActivity(systemActor, `agent_message.${record.status}`, "agent_message", record.messageId);
    });
  };
  const appendSubAgentTimeline = async (record: SubAgentTimelineRecord): Promise<void> => {
    database.transaction(() => {
      const existing = db
        .prepare(`SELECT * FROM sub_agent_timeline_entries
          WHERE task_id = ? AND sequence = ?`)
        .get(record.taskId, record.sequence);
      if (existing) {
        const decoded = decodeSubAgentTimeline(existing);
        if (!isDeepStrictEqual(decoded, record))
          throw new Error(
            `Subagent task ${record.taskId} timeline position ${String(record.sequence)} is occupied`,
          );
        return;
      }
      db.prepare(`INSERT INTO sub_agent_timeline_entries(
          task_id, sequence, entry_kind, entry_id, created_at
        ) VALUES (?, ?, ?, ?, ?)`).run(
        record.taskId,
        record.sequence,
        record.kind,
        record.entryId,
        record.createdAt,
      );
    });
  };
  const putSubAgentModelCall = async (record: SubAgentModelCallRecord): Promise<void> => {
    database.transaction(() => {
      const currentRow = db
        .prepare("SELECT * FROM sub_agent_model_calls WHERE model_call_id = ?")
        .get(record.modelCallId);
      const current = currentRow === undefined ? undefined : decodeSubAgentModelCall(currentRow);
      if (current) {
        const transitions = {
          running: ["running", "completed", "failed", "cancelled", "interrupted"],
          completed: ["completed"],
          failed: ["failed"],
          cancelled: ["cancelled"],
          interrupted: ["interrupted"],
        } satisfies Readonly<
          Record<SubAgentModelCallRecord["status"], readonly SubAgentModelCallRecord["status"][]>
        >;
        if (!permitsTransition(transitions, current.status, record.status))
          throw new Error(`Invalid subagent model-call transition ${current.status} -> ${record.status}`);
        const comparable = {
          ...current,
          outputArtifactId: record.outputArtifactId,
          status: record.status,
          usage: record.usage,
          latencyMs: record.latencyMs,
          error: record.error,
          completedAt: record.completedAt,
        };
        if (!isDeepStrictEqual(JSON.parse(JSON.stringify(comparable)), JSON.parse(JSON.stringify(record))))
          throw new Error(`Subagent model call ${record.modelCallId} changed its immutable identity`);
        const updated = db
          .prepare(`UPDATE sub_agent_model_calls SET
            output_artifact_id = ?, status = ?, input_tokens = ?, output_tokens = ?,
            total_tokens = ?, estimated_cost = ?, latency_ms = ?, error = ?, completed_at = ?
          WHERE model_call_id = ? AND status = ?`)
          .run(
            record.outputArtifactId ?? null,
            record.status,
            record.usage?.inputTokens ?? null,
            record.usage?.outputTokens ?? null,
            record.usage?.totalTokens ?? null,
            record.usage?.estimatedCost ?? null,
            record.latencyMs ?? null,
            record.error ?? null,
            record.completedAt ?? null,
            record.modelCallId,
            current.status,
          );
        if (Number(updated.changes) !== 1)
          throw new Error(`Subagent model call ${record.modelCallId} changed during persistence`);
      } else {
        db.prepare(`INSERT INTO sub_agent_model_calls(
            model_call_id, task_id, round, provider, model, thinking_level, request_artifact_id,
            output_artifact_id, status, input_tokens, output_tokens, total_tokens, estimated_cost,
            latency_ms, error, started_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          record.modelCallId,
          record.taskId,
          record.round,
          record.provider,
          record.model,
          record.thinkingLevel,
          record.requestArtifactId,
          record.outputArtifactId ?? null,
          record.status,
          record.usage?.inputTokens ?? null,
          record.usage?.outputTokens ?? null,
          record.usage?.totalTokens ?? null,
          record.usage?.estimatedCost ?? null,
          record.latencyMs ?? null,
          record.error ?? null,
          record.startedAt,
          record.completedAt ?? null,
        );
      }
      recordActivity(systemActor, `subagent_model_call.${record.status}`, "subagent_task", record.taskId);
    });
  };
  const putWorkflowRun = async (record: WorkflowRunRecord): Promise<void> => {
    if (db.prepare("SELECT 1 FROM workflow_runs WHERE run_id = ?").get(record.runId) === undefined) {
      const manifest = WorkflowProgramManifestSchema.parse(
        await readProgramDefinition({
          mode: "workflow",
          owners: [record.projectId, "global"],
          anyFolder: true,
          name: record.workflowName,
          revision: record.workflowRevision,
          definitionRevisionId: record.definitionRevisionId,
        }),
      );
      if (manifest.name !== record.workflowName || manifest.revision !== record.workflowRevision)
        throw new Error(`Workflow run ${record.runId} does not match its exact Program definition`);
    }
    database.transaction(() => {
      if (record.turnId) {
        const turn = db
          .prepare("SELECT session_id FROM foreground_turns WHERE turn_id = ?")
          .get(record.turnId);
        if (turn === undefined || requiredString(turn, "session_id") !== record.sessionId)
          throw new Error(`Workflow run ${record.runId} turn does not belong to its session`);
      }
      const currentRow = db.prepare("SELECT * FROM workflow_runs WHERE run_id = ?").get(record.runId);
      if (currentRow !== undefined) {
        const current = decodeWorkflowRun(currentRow);
        const transitions = {
          running: ["running", "paused", "completed", "failed", "cancelled"],
          paused: ["running", "failed", "cancelled"],
          completed: ["completed"],
          failed: ["failed"],
          cancelled: ["cancelled"],
        } satisfies Readonly<Record<WorkflowRunRecord["status"], readonly WorkflowRunRecord["status"][]>>;
        if (!permitsTransition(transitions, current.status, record.status))
          throw new Error(`Invalid workflow-run transition ${current.status} -> ${record.status}`);
        const currentIdentity = {
          ...current,
          status: record.status,
          currentPhase: record.currentPhase,
          output: record.output,
          error: record.error,
          updatedAt: record.updatedAt,
          completedAt: record.completedAt,
        };
        if (
          !isDeepStrictEqual(JSON.parse(JSON.stringify(currentIdentity)), JSON.parse(JSON.stringify(record)))
        )
          throw new Error(`Workflow run ${record.runId} changed its immutable identity`);
        if (record.currentPhase < current.currentPhase)
          throw new Error(`Workflow run ${record.runId} cannot move to an earlier phase`);
        if (
          (current.status === "completed" || current.status === "failed" || current.status === "cancelled") &&
          !isDeepStrictEqual(JSON.parse(JSON.stringify(current)), JSON.parse(JSON.stringify(record)))
        )
          throw new Error(`Terminal workflow run ${record.runId} is immutable`);
      }
      db.prepare(`INSERT INTO workflow_runs(
          run_id, project_id, workflow_name, workflow_revision, definition_revision_id,
          catalog_id, catalog_digest, definition_dependencies_digest,
          permission_digest, provider, model, thinking_level,
          context_artifact_id, context_digest, context_character_length, context_byte_length, session_id,
          turn_id, status, current_phase, input_json, output_json, error,
          created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status, current_phase = excluded.current_phase,
          output_json = excluded.output_json, error = excluded.error,
          updated_at = excluded.updated_at, completed_at = excluded.completed_at`).run(
        record.runId,
        record.projectId,
        record.workflowName,
        record.workflowRevision,
        record.definitionRevisionId,
        record.catalogId ?? null,
        record.catalogDigest ?? null,
        record.definitionDependenciesDigest ?? null,
        record.permissionDigest ?? null,
        record.provider ?? null,
        record.model ?? null,
        record.thinkingLevel ?? null,
        record.contextPin?.artifactId ?? null,
        record.contextPin?.digest ?? null,
        record.contextPin?.characterLength ?? null,
        record.contextPin?.byteLength ?? null,
        record.sessionId,
        record.turnId ?? null,
        record.status,
        record.currentPhase,
        JSON.stringify(record.input),
        record.output === undefined ? null : JSON.stringify(record.output),
        record.error ?? null,
        record.createdAt,
        record.updatedAt,
        record.completedAt ?? null,
      );
      recordActivity(systemActor, `workflow_run.${record.status}`, "workflow_run", record.runId);
    });
  };
  const putWorkflowPhase = async (record: WorkflowPhaseRunRecord): Promise<void> => {
    database.transaction(() => {
      if (record.status !== "pending" && !record.logicalExecutionId)
        throw new Error(
          `Settled or running workflow phase ${record.runId}/${String(record.phaseIndex)} requires a logical execution`,
        );
      if (record.status === "pending" && record.startedAt !== undefined)
        throw new Error(`Pending workflow phase ${record.runId}/${String(record.phaseIndex)} cannot start`);
      if (record.status === "completed" && record.startedAt === undefined)
        throw new Error(
          `Completed workflow phase ${record.runId}/${String(record.phaseIndex)} requires a start time`,
        );
      if (record.executionId) {
        const lineage = db
          .prepare(`SELECT run.session_id AS run_session_id,
                           run.project_id AS run_project_id,
                           execution.session_id AS execution_session_id,
                           execution.project_id AS execution_project_id
             FROM workflow_runs AS run
             JOIN codemode_executions AS execution ON execution.execution_id = ?
             WHERE run.run_id = ?`)
          .get(record.executionId, record.runId);
        const runProjectId = lineage === undefined ? undefined : optionalString(lineage, "run_project_id");
        const executionProjectId =
          lineage === undefined ? undefined : optionalString(lineage, "execution_project_id");
        if (
          lineage === undefined ||
          requiredString(lineage, "run_session_id") !== requiredString(lineage, "execution_session_id") ||
          runProjectId === undefined ||
          executionProjectId === undefined ||
          runProjectId !== executionProjectId
        )
          throw new Error(
            `Workflow phase ${record.runId}/${String(record.phaseIndex)} execution does not belong to its run project and session`,
          );
      }
      const currentRow = db
        .prepare("SELECT * FROM workflow_phase_runs WHERE run_id = ? AND phase_index = ?")
        .get(record.runId, record.phaseIndex);
      if (currentRow !== undefined) {
        const current = decodeWorkflowPhaseRun(currentRow);
        const transitions = {
          pending: ["pending", "running", "cancelled"],
          running: ["running", "completed", "failed", "cancelled"],
          // Another round of a phase that waited for something and runs again.
          completed: ["completed", "running"],
          failed: ["running", "failed", "cancelled"],
          cancelled: ["cancelled"],
        } satisfies Readonly<
          Record<WorkflowPhaseRunRecord["status"], readonly WorkflowPhaseRunRecord["status"][]>
        >;
        if (!permitsTransition(transitions, current.status, record.status))
          throw new Error(`Invalid workflow-phase transition ${current.status} -> ${record.status}`);
        if (current.phaseName !== record.phaseName)
          throw new Error(`Workflow phase ${record.runId}/${String(record.phaseIndex)} changed its name`);
        if (record.attempt < current.attempt || record.attempt > current.attempt + 1)
          throw new Error(
            `Workflow phase ${record.runId}/${String(record.phaseIndex)} has an invalid attempt`,
          );
        if (
          current.status === "completed" &&
          record.status === "running" &&
          (record.attempt !== current.attempt + 1 || record.logicalExecutionId === current.logicalExecutionId)
        )
          throw new Error(
            `Completed workflow phase ${record.runId}/${String(record.phaseIndex)} runs again only as a new round`,
          );
        if (
          ((current.status === "completed" && record.status !== "running") ||
            current.status === "cancelled") &&
          !isDeepStrictEqual(JSON.parse(JSON.stringify(current)), JSON.parse(JSON.stringify(record)))
        )
          throw new Error(
            `Terminal workflow phase ${record.runId}/${String(record.phaseIndex)} is immutable`,
          );
      }
      db.prepare(`INSERT INTO workflow_phase_runs(
          run_id, phase_index, phase_name, status, attempt, logical_execution_id,
          input_json, output_json,
          execution_id, error, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, phase_index) DO UPDATE SET
          status = excluded.status, attempt = excluded.attempt,
          logical_execution_id = excluded.logical_execution_id,
          input_json = excluded.input_json, output_json = excluded.output_json,
          execution_id = excluded.execution_id, error = excluded.error,
          started_at = excluded.started_at, completed_at = excluded.completed_at`).run(
        record.runId,
        record.phaseIndex,
        record.phaseName,
        record.status,
        record.attempt,
        record.logicalExecutionId ?? null,
        JSON.stringify(record.input),
        record.output === undefined ? null : JSON.stringify(record.output),
        record.executionId ?? null,
        record.error ?? null,
        record.startedAt ?? null,
        record.completedAt ?? null,
      );
      recordActivity(systemActor, `workflow_phase.${record.status}`, "workflow_run", record.runId);
    });
  };
  const putOutcome = async (record: OutcomeRecord): Promise<void> => {
    database.transaction(() => {
      const existingRow = db.prepare("SELECT * FROM outcomes WHERE outcome_id = ?").get(record.outcomeId);
      if (existingRow !== undefined) {
        const existing = decodeOutcome(existingRow);
        const { createdAt: _existingCreatedAt, ...existingIdentity } = existing;
        const { createdAt: _recordCreatedAt, ...recordIdentity } = record;
        if (!isDeepStrictEqual(existingIdentity, recordIdentity))
          throw new Error(`Outcome ${record.outcomeId} already exists with different durable meaning`);
        return;
      }
      db.prepare(`INSERT INTO outcomes(
          outcome_id, session_id, turn_id, status, summary, sensitivity, created_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        record.outcomeId,
        record.sessionId,
        record.turnId ?? null,
        record.status,
        record.summary,
        record.sensitivity,
        record.createdAt,
        JSON.stringify(record.metadata),
      );
      recordActivity(systemActor, "outcome.record", "outcome", record.outcomeId);
    });
  };
  const putSearchConfiguration = async (configuration: SearchConfiguration): Promise<DatabaseRowRef> => {
    SearchConfigurationSchema.parse(configuration);
    database.transaction(() => {
      db.prepare(`UPDATE search_configuration SET
          lexical_limit = ?, max_excerpt_chars = ?,
          include_private = ?, updated_at = ? WHERE configuration_id = 'default'`).run(
        configuration.lexicalLimit,
        configuration.maxExcerptChars,
        configuration.includePrivate ? 1 : 0,
        configuration.updatedAt,
      );
      recordActivity(systemActor, "search.configuration_put", "search_configuration", "default");
    });
    return databaseRef("search_configuration", "default");
  };
  return Object.freeze({
    contextCheckpoints: Object.freeze({
      get: getContextCheckpoint,
      getActive: getActiveContextCheckpoint,
      lineage: getContextCheckpointLineage,
      activate: activateContextCheckpoint,
    }),
    foregroundTurns: Object.freeze({
      get: async (turnId: string) => {
        const row = db.prepare("SELECT * FROM foreground_turns WHERE turn_id = ?").get(turnId);
        if (row === undefined) return undefined;
        const outcomeId = optionalString(row, "outcome_id");
        const settledAt = optionalString(row, "settled_at");
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze(
          createConditionalObject({
            turnId: requiredString(row, "turn_id"),
            sessionId: requiredString(row, "session_id"),
            planId: requiredString(row, "plan_id"),
            status: z
              .enum(["running", "completed", "aborted", "failed"])
              .parse(requiredString(row, "status")),
          } as const)
            .addOptional(outcomeId ? { outcomeId } : undefined)
            .add({
              admittedAt: requiredString(row, "admitted_at"),
            } as const)
            .addOptional(settledAt ? { settledAt } : undefined)
            .finish(),
        );
      },
      interrupt: async ({
        turnId,
        sessionId,
        interruptedAt,
      }: Parameters<OperationalRepositories["foregroundTurns"]["interrupt"]>[0]) =>
        database.transaction(() => {
          interruptTurn(turnId, sessionId, interruptedAt);
          db.prepare(`UPDATE sessions SET status = 'aborted', updated_at = ?
             WHERE session_id = ? AND status = 'running'`).run(interruptedAt, sessionId);
        }),
      settle: async (
        request: Parameters<NoesisWorkspaceStore["operational"]["foregroundTurns"]["settle"]>[0],
      ) => {
        database.transaction(() => {
          const turn = db
            .prepare("SELECT session_id, status FROM foreground_turns WHERE turn_id = ?")
            .get(request.turnId);
          // Isolated package tests may settle a synthetic plan without admission. Production
          // always has the row because plan admission and the running marker share a transaction.
          if (turn === undefined) return;
          if (requiredString(turn, "status") !== "running")
            throw new Error(`Foreground turn ${request.turnId} is already terminal`);
          const outcome = db
            .prepare("SELECT session_id FROM outcomes WHERE outcome_id = ? AND turn_id = ?")
            .get(request.outcomeId, request.turnId);
          if (
            outcome === undefined ||
            requiredString(outcome, "session_id") !== requiredString(turn, "session_id")
          )
            throw new Error(`Foreground turn ${request.turnId} has no matching durable outcome`);
          db.prepare(`UPDATE foreground_turns
             SET status = ?, outcome_id = ?, settled_at = ?
             WHERE turn_id = ? AND status = 'running'`).run(
            request.status,
            request.outcomeId,
            request.settledAt,
            request.turnId,
          );
          db.prepare("UPDATE sessions SET status = ?, updated_at = ? WHERE session_id = ?").run(
            request.status === "completed" ? "idle" : request.status === "aborted" ? "aborted" : "failed",
            request.settledAt,
            requiredString(turn, "session_id"),
          );
          closeRun(db, { turnId: request.turnId }, request.settledAt);
          recordActivity(
            systemActor,
            `foreground_turn.${request.status}`,
            "foreground_turn",
            request.turnId,
            [request.outcomeId],
          );
        });
      },
    }),
    runJournals: createRunJournalStore(database),
    detachedRuns: createDetachedRunStore(database),
    surfaces: createSurfaceStore(database),
    sessions: Object.freeze({
      get: async (sessionId: string) =>
        decodeOptional(
          db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId),
          decodeSession,
        ),
      sensitivity: async (sessionId: string) => sessionSensitivity(db, sessionId),
      put: putSession,
      list: async () =>
        db.prepare("SELECT * FROM sessions ORDER BY created_at, session_id").all().map(decodeSession),
      listRecent: async ({
        projectRoot,
        startedBy,
        limit,
      }: Parameters<OperationalRepositories["sessions"]["listRecent"]>[0]) =>
        db
          .prepare(`WITH recent AS (
               SELECT * FROM sessions
               WHERE ${projectRoot === undefined ? "? IS NULL" : "project_root = ?"}
                 ${startedBy === undefined ? "" : `AND ${startedBy === "person" ? "NOT" : ""} ${TRIGGER_SESSION}`}
                 AND ${VISIBLE_SESSION} AND ${SESSION_HAS_ACTIVITY}
               ORDER BY updated_at DESC, session_id
               LIMIT ?
             )
             SELECT recent.*,
               (SELECT COUNT(*) FROM messages
                  WHERE messages.session_id = recent.session_id AND ${SHOWN_MESSAGE}) AS message_count,
               (SELECT COUNT(*) FROM foreground_turns AS turn
                  WHERE turn.session_id = recent.session_id AND turn.status = 'completed')
               + (SELECT COUNT(DISTINCT json_extract(messages.metadata_json, '$.historyTurnKey')) FROM messages
                  WHERE messages.session_id = recent.session_id
                    AND json_type(messages.metadata_json, '$.inheritedFromSessionId') = 'text') AS turn_count,
               COALESCE((SELECT substr(messages.content, 1, ${String(SESSION_PREVIEW_CHARACTERS)}) FROM messages
                  WHERE messages.session_id = recent.session_id AND ${SHOWN_MESSAGE}
                    AND messages.role IN ('user', 'assistant') AND messages.content <> ''
                  ORDER BY messages.role = 'assistant' DESC, messages.created_at DESC, messages.rowid DESC
                  LIMIT 1), '') AS preview
             FROM recent
             ORDER BY updated_at DESC, session_id`)
          .all(projectRoot ?? null, limit)
          .map((row): RecentSessionRecord =>
            Object.freeze({
              session: decodeSession(row),
              messageCount: requiredNumber(row, "message_count"),
              turnCount: requiredNumber(row, "turn_count"),
              preview: requiredString(row, "preview"),
            }),
          ),
      listProjectRoots: async () =>
        db
          .prepare(`SELECT project_root FROM sessions
             WHERE project_root IS NOT NULL AND ${VISIBLE_SESSION} AND ${SESSION_HAS_ACTIVITY}
             GROUP BY project_root ORDER BY MAX(updated_at) DESC, project_root`)
          .all()
          .map((row) => requiredString(row, "project_root")),
      fillMissingProjects: async (homeRoot: string) =>
        database.transaction(() => {
          // What the latest turn of a session was planned for is where the session works.
          const planned = db
            .prepare(`WITH latest(session_id, root) AS (
                 SELECT session_id, (
                   SELECT json_extract(plan.plan_json, '$.project.root') FROM frozen_turn_plans AS plan
                   WHERE plan.session_id = sessions.session_id
                   ORDER BY plan.created_at DESC, plan.plan_id DESC LIMIT 1)
                 FROM sessions WHERE project_root IS NULL
               )
               UPDATE sessions SET project_root = latest.root FROM latest
               WHERE latest.session_id = sessions.session_id AND sessions.project_root IS NULL
                 AND latest.root <> '' AND latest.root <> ?`)
            .run(homeRoot);
          // A session that never ran a turn of its own works where the one it came from does.
          const inherited = db
            .prepare(`WITH RECURSIVE inherited(session_id, project_root) AS (
                 SELECT session_id, project_root FROM sessions WHERE project_root IS NOT NULL
                 UNION
                 SELECT child.session_id, inherited.project_root
                 FROM sessions AS child JOIN inherited ON child.parent_session_id = inherited.session_id
                 WHERE child.project_root IS NULL
                   AND NOT EXISTS (SELECT 1 FROM frozen_turn_plans WHERE session_id = child.session_id)
               )
               UPDATE sessions SET project_root = inherited.project_root FROM inherited
               WHERE inherited.session_id = sessions.session_id AND sessions.project_root IS NULL`)
            .run();
          return Number(planned.changes) + Number(inherited.changes);
        }),
      delete: deleteSession,
      deleteIfEmpty: deleteEmptySession,
      deleteEmpty: deleteEmptySessions,
      deleteSilentRuns,
      moveToProject: moveSessionToProject,
    }),
    messages: Object.freeze({
      get: async (messageId: string) =>
        decodeOptional(
          db
            .prepare(`SELECT m.*, timeline.timeline_sequence
               FROM messages AS m
               LEFT JOIN turn_timeline_entries AS timeline
                 ON timeline.entry_kind = 'message' AND timeline.entry_id = m.message_id
               WHERE m.message_id = ?`)
            .get(messageId),
          decodeMessage,
        ),
      put: putMessage,
      listForSession: async (sessionId: string) =>
        db
          .prepare(`SELECT m.*, timeline.timeline_sequence
             FROM messages AS m
             LEFT JOIN turn_timeline_entries AS timeline
               ON timeline.entry_kind = 'message' AND timeline.entry_id = m.message_id
             WHERE m.session_id = ? ORDER BY m.created_at, m.rowid`)
          .all(sessionId)
          .map(decodeMessage),
    }),
    userIntents: Object.freeze({
      enqueue: enqueueUserIntent,
      reroutePending: reroutePendingUserIntents,
      enqueueAndPromoteToSteer: enqueueAndPromoteUserIntentToSteer,
      holdExplicitSteer: holdExplicitUserIntentSteer,
      holdNewestPendingToSteer: holdNewestPendingUserIntentToSteer,
      activateHeldSteer: activateHeldUserIntentSteer,
      releaseHeldSteer: releaseHeldUserIntentSteer,
      listPending: async (sessionId: string) =>
        db
          .prepare(`SELECT *
             FROM user_intents
             WHERE session_id = ? AND status = 'pending'
             ORDER BY queue_sequence`)
          .all(sessionId)
          .map(decodeUserIntent),
      listHeld: async (sessionId: string) =>
        db
          .prepare(`SELECT *
             FROM user_intents
             WHERE session_id = ? AND status = 'held'
             ORDER BY queue_sequence`)
          .all(sessionId)
          .map(decodeUserIntent),
      listDispatching: async (sessionId: string) =>
        db
          .prepare(`SELECT *
             FROM user_intents
             WHERE session_id = ? AND status = 'dispatching'
             ORDER BY queue_sequence`)
          .all(sessionId)
          .map(decodeUserIntent),
      listUnresolved: async (sessionId: string) =>
        db
          .prepare(`SELECT *
             FROM user_intents
             WHERE session_id = ? AND status = 'unresolved'
             ORDER BY queue_sequence`)
          .all(sessionId)
          .map(decodeUserIntent),
      claimOldestPending: claimOldestPendingUserIntent,
      promoteNewestPendingToSteer: promoteNewestPendingUserIntent,
      withdraw: withdrawUserIntent,
      withdrawUnconsumedSteerDispatch,
      markDelivered: markUserIntentDelivered,
      recordSteerDelivery,
      markUnresolved: markUserIntentUnresolved,
      releaseUnconsumedDispatch: releaseUnconsumedUserIntentDispatch,
      recoverDispatching: recoverDispatchingUserIntents,
    }),
    toolCalls: Object.freeze({
      get: async (toolCallId: string) =>
        decodeOptional(
          db
            .prepare(`SELECT calls.*, timeline.timeline_sequence
               FROM tool_calls AS calls
               LEFT JOIN turn_timeline_entries AS timeline
                 ON timeline.entry_kind = 'tool_call' AND timeline.entry_id = calls.tool_call_id
               WHERE calls.tool_call_id = ?`)
            .get(toolCallId),
          decodeToolCall,
        ),
      put: putToolCall,
      listForSession: async (sessionId: string) =>
        db
          .prepare(`SELECT calls.*, timeline.timeline_sequence
             FROM tool_calls AS calls
             LEFT JOIN turn_timeline_entries AS timeline
               ON timeline.entry_kind = 'tool_call' AND timeline.entry_id = calls.tool_call_id
             WHERE calls.session_id = ? ORDER BY calls.created_at, calls.tool_call_id`)
          .all(sessionId)
          .map(decodeToolCall),
      listForTurn: async (sessionId: string, turnId: string) =>
        db
          .prepare(`SELECT calls.*, timeline.timeline_sequence
             FROM tool_calls AS calls
             LEFT JOIN turn_timeline_entries AS timeline
               ON timeline.entry_kind = 'tool_call' AND timeline.entry_id = calls.tool_call_id
             WHERE calls.session_id = ? AND calls.turn_id = ?
             ORDER BY calls.action_sequence, calls.tool_call_id`)
          .all(sessionId, turnId)
          .map(decodeToolCall),
      listDirectForSession: async (sessionId: string) =>
        db
          .prepare(`SELECT calls.*, timeline.timeline_sequence
             FROM tool_calls AS calls
             LEFT JOIN turn_timeline_entries AS timeline
               ON timeline.entry_kind = 'tool_call' AND timeline.entry_id = calls.tool_call_id
             WHERE calls.session_id = ? AND calls.turn_id IS NOT NULL AND calls.parent_tool_call_id IS NULL
             ORDER BY calls.action_sequence, calls.tool_call_id`)
          .all(sessionId)
          .map(decodeToolCall),
      listForExecution: async (executionId: string) =>
        db
          .prepare(`SELECT calls.*, timeline.timeline_sequence
             FROM tool_calls AS calls
             LEFT JOIN turn_timeline_entries AS timeline
               ON timeline.entry_kind = 'tool_call' AND timeline.entry_id = calls.tool_call_id
             WHERE calls.execution_id = ?
                OR json_extract(calls.request_json, '$.executionId') = ?
             ORDER BY calls.created_at, calls.tool_call_id`)
          .all(executionId, executionId)
          .map(decodeToolCall),
      interruptRunningForTurn: async (turnId: string, interruptedAt: string) =>
        database.transaction(() => {
          const running = db
            .prepare(`SELECT tool_call_id
               FROM tool_calls
               WHERE turn_id = ? AND status IN ('requested', 'running')`)
            .all(turnId);
          for (const row of running) {
            const toolCallId = requiredString(row, "tool_call_id");
            db.prepare(`UPDATE tool_calls
               SET status = 'failed',
                   response_json = '{"error":"Turn interrupted","reason":"interrupted"}',
                   completed_at = ?
               WHERE tool_call_id = ? AND status IN ('requested', 'running')`).run(interruptedAt, toolCallId);
            recordActivity(systemActor, "tool_call.interrupted", "tool_call", toolCallId);
          }
          return running.length;
        }),
    }),
    actionReviews: Object.freeze({
      record: async (record: Omit<ActionReviewRecord, "userDecision">) => {
        db.prepare(`INSERT INTO action_reviews(
            review_id, call_id, session_id, turn_id, subagent_id, tool, arguments, working_directory,
            verdict, decided_by, reason, reviewer_model, latency_ms, reviewed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          record.reviewId,
          record.callId,
          record.sessionId,
          record.turnId,
          record.subAgentId ?? null,
          record.tool,
          record.arguments,
          record.workingDirectory,
          record.verdict,
          record.decidedBy,
          record.reason,
          record.reviewerModel ?? null,
          record.latencyMs,
          record.reviewedAt,
        );
      },
      decide: async (reviewId: string, { decision, reason, decidedAt }: ActionReviewDecision) => {
        db.prepare(`UPDATE action_reviews SET user_decision = ?, user_reason = ?, user_decided_at = ?
           WHERE review_id = ? AND verdict = 'flag' AND user_decision IS NULL`).run(
          decision,
          reason ?? null,
          decidedAt,
          reviewId,
        );
      },
      listForSession: async (sessionId: string) =>
        db
          .prepare("SELECT * FROM action_reviews WHERE session_id = ? ORDER BY reviewed_at, rowid")
          .all(sessionId)
          .map(decodeActionReview),
      findForCall: async (callId: string) =>
        decodeOptional(
          db
            .prepare("SELECT * FROM action_reviews WHERE call_id = ? ORDER BY reviewed_at DESC, rowid DESC")
            .get(callId),
          decodeActionReview,
        ),
      listDenied: async (sessionId: string, limit: number) =>
        db
          .prepare(`SELECT * FROM action_reviews WHERE session_id = ? AND user_decision = 'denied'
             ORDER BY user_decided_at DESC, rowid DESC LIMIT ?`)
          .all(sessionId, limit)
          .map(decodeActionReview),
      deleteExpired: async (now: string) => {
        db.prepare("DELETE FROM action_reviews WHERE reviewed_at < ?").run(
          new Date(Date.parse(now) - ACTION_REVIEW_RETENTION_MS).toISOString(),
        );
      },
      cancelWaiting: async (cancelledAt: string) => {
        db.prepare(`UPDATE action_reviews SET user_decision = 'cancelled', user_decided_at = ?
           WHERE verdict = 'flag' AND user_decision IS NULL
             AND CASE WHEN subagent_id IS NULL
               THEN turn_id NOT IN (SELECT run_id FROM run_journals)
               ELSE subagent_id NOT IN (
                 SELECT tasks.agent_id FROM run_journals AS journals
                 JOIN sub_agent_tasks AS tasks ON tasks.task_id = journals.run_id)
             END`).run(cancelledAt);
      },
    }),
    triggers: createTriggerStateStore(database),
    reflection: createReflectionStateStore(database),
    turnReads: createTurnReadStore(database),
    codeExecutions: Object.freeze({
      get: async (executionId: string) =>
        decodeOptional(
          db.prepare("SELECT * FROM codemode_executions WHERE execution_id = ?").get(executionId),
          decodeCodeExecution,
        ),
      put: putCodeExecution,
      listForSession: async (sessionId: string) =>
        db
          .prepare("SELECT * FROM codemode_executions WHERE session_id = ? ORDER BY started_at, execution_id")
          .all(sessionId)
          .map(decodeCodeExecution),
      interruptRunning: async (interruptedAt: string) =>
        database.transaction(() => {
          const running = db
            .prepare("SELECT execution_id FROM codemode_executions WHERE status = 'running'")
            .all();
          for (const row of running) {
            const executionId = requiredString(row, "execution_id");
            db.prepare(`UPDATE codemode_executions
               SET status = 'interrupted', error = 'Process exited before execution settled',
                   completed_at = ?
               WHERE execution_id = ? AND status = 'running'`).run(interruptedAt, executionId);
            recordActivity(systemActor, "codemode_execution.interrupted", "codemode_execution", executionId);
          }
          return running.length;
        }),
    }),
    modelCalls: Object.freeze({
      get: async (modelCallId: string) =>
        decodeOptional(
          db.prepare("SELECT * FROM model_calls WHERE model_call_id = ?").get(modelCallId),
          decodeModelCall,
        ),
      put: putModelCall,
      listForExecution: async (executionId: string) =>
        db
          .prepare(
            "SELECT * FROM model_calls WHERE parent_execution_id = ? ORDER BY started_at, model_call_id",
          )
          .all(executionId)
          .map(decodeModelCall),
      listForSession: async (sessionId: string) =>
        db
          .prepare("SELECT * FROM model_calls WHERE session_id = ? ORDER BY started_at, model_call_id")
          .all(sessionId)
          .map(decodeModelCall),
      interruptRunning: async (interruptedAt: string) =>
        database.transaction(() => {
          const running = db
            .prepare("SELECT model_call_id, parent_execution_id FROM model_calls WHERE status = 'running'")
            .all();
          for (const row of running) {
            const modelCallId = requiredString(row, "model_call_id");
            const parentExecutionId = requiredString(row, "parent_execution_id");
            db.prepare(`UPDATE model_calls
               SET status = 'interrupted', error = 'Process exited before model call outcome was observed', completed_at = ?
               WHERE model_call_id = ? AND status = 'running'`).run(interruptedAt, modelCallId);
            recordActivity(systemActor, "model_call.interrupted", "codemode_execution", parentExecutionId, [
              { modelCallId },
            ]);
          }
          return running.length;
        }),
    }),
    subAgents: Object.freeze({
      admit: async (request: Parameters<OperationalRepositories["subAgents"]["admit"]>[0]) =>
        database.transaction(() => {
          const { agent, task, message, childSession } = request;
          if (
            agent.childSessionId !== childSession.sessionId ||
            task.agentId !== agent.agentId ||
            task.triggerMessageId !== message.messageId ||
            message.recipient.kind !== "subagent" ||
            message.recipient.id !== agent.agentId ||
            message.taskId !== task.taskId ||
            message.sequence !== 1
          )
            throw new Error("Subagent admission records do not share one identity");
          db.prepare(`INSERT INTO sessions(
              session_id, parent_session_id, project_root, title, status, provider, model, runtime,
              created_at, updated_at, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            childSession.sessionId,
            childSession.parentSessionId ?? null,
            childSession.projectRoot ?? null,
            childSession.title,
            childSession.status,
            childSession.provider,
            childSession.model,
            childSession.runtime,
            childSession.createdAt,
            childSession.updatedAt,
            canonicalJson(childSession.metadata),
          );
          db.prepare(`INSERT INTO sub_agents(
              agent_id, child_session_id, project_id, origin_session_id, origin_turn_id,
              origin_execution_id, parent_agent_id, name, status, frozen_plan_json,
              frozen_plan_artifact_id, frozen_plan_digest, created_at, updated_at, closed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            agent.agentId,
            agent.childSessionId,
            agent.projectId,
            agent.originSessionId,
            agent.originTurnId,
            agent.originExecutionId,
            agent.parentAgentId ?? null,
            agent.name ?? null,
            agent.status,
            canonicalJson(agent.frozenPlan),
            agent.frozenPlanArtifactId,
            agent.frozenPlan.canonicalDigest,
            agent.createdAt,
            agent.updatedAt,
            agent.closedAt ?? null,
          );
          db.prepare(`INSERT INTO sub_agent_tasks(
              task_id, agent_id, trigger_message_id, status, result_artifact_id, result_preview,
              error, usage_json, created_at, started_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            task.taskId,
            task.agentId,
            task.triggerMessageId,
            task.status,
            task.resultArtifactId ?? null,
            task.resultPreview ?? null,
            task.error ?? null,
            task.usage ? canonicalJson(task.usage) : null,
            task.createdAt,
            task.startedAt ?? null,
            task.completedAt ?? null,
          );
          insertAgentMessage(message);
          recordActivity(systemActor, "subagent.admitted", "subagent", agent.agentId, [task.taskId]);
        }),
      get: async (agentId: string) =>
        decodeOptional(
          db.prepare("SELECT * FROM sub_agents WHERE agent_id = ?").get(agentId),
          decodeSubAgent,
        ),
      listForProject: async (projectId: string) =>
        db
          .prepare("SELECT * FROM sub_agents WHERE project_id = ? ORDER BY created_at, agent_id")
          .all(projectId)
          .map(decodeSubAgent),
      put: putSubAgent,
      getTask: async (taskId: string) =>
        decodeOptional(
          db.prepare("SELECT * FROM sub_agent_tasks WHERE task_id = ?").get(taskId),
          decodeSubAgentTask,
        ),
      listTasks: async (agentId: string) =>
        db
          .prepare("SELECT * FROM sub_agent_tasks WHERE agent_id = ? ORDER BY created_at, task_id")
          .all(agentId)
          .map(decodeSubAgentTask),
      listUnfinishedTasks: async () =>
        db
          .prepare(`SELECT * FROM sub_agent_tasks WHERE status IN ('pending', 'running')
            ORDER BY status = 'pending', created_at, task_id`)
          .all()
          .map(decodeSubAgentTask),
      putTask: putSubAgentTask,
      settleTask: settleSubAgentTask,
      claimTask: async (taskId: string, startedAt: string) =>
        database.transaction(() => {
          const claimed = db
            .prepare(`UPDATE sub_agent_tasks SET status = 'running', started_at = ?
              WHERE task_id = ? AND status = 'pending'`)
            .run(startedAt, taskId);
          if (Number(claimed.changes) !== 1) return undefined;
          const task = decodeSubAgentTask(
            db.prepare("SELECT * FROM sub_agent_tasks WHERE task_id = ?").get(taskId),
          );
          recordActivity(systemActor, "subagent_task.running", "subagent_task", taskId);
          return task;
        }),
      appendMessage: async (record: Parameters<OperationalRepositories["subAgents"]["appendMessage"]>[0]) =>
        database.transaction(() => acceptAgentMessage(record)),
      admitMessageTask: async (
        request: Parameters<OperationalRepositories["subAgents"]["admitMessageTask"]>[0],
      ) =>
        database.transaction(() => {
          const { message: record, task } = request;
          if (record.messageId !== task.triggerMessageId || record.taskId !== task.taskId)
            throw new Error("Agent message and task admission identities do not match");
          const agent = db.prepare("SELECT status FROM sub_agents WHERE agent_id = ?").get(task.agentId);
          if (agent === undefined || requiredString(agent, "status") !== "idle")
            throw new Error(`Subagent ${task.agentId} is not idle`);
          const row = db
            .prepare(`SELECT COALESCE(MAX(sequence), 0) AS maximum
              FROM agent_messages WHERE recipient_kind = ? AND recipient_id = ?`)
            .get(record.recipient.kind, record.recipient.id);
          const message = Object.freeze({
            ...record,
            sequence: requiredNumber(row, "maximum") + 1,
          });
          db.prepare(`INSERT INTO sub_agent_tasks(
              task_id, agent_id, trigger_message_id, status, result_artifact_id, result_preview,
              error, usage_json, created_at, started_at, completed_at
            ) VALUES (?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?, NULL, NULL)`).run(
            task.taskId,
            task.agentId,
            task.triggerMessageId,
            task.createdAt,
          );
          insertAgentMessage(message);
          db.prepare("UPDATE sub_agents SET status = 'starting', updated_at = ? WHERE agent_id = ?").run(
            task.createdAt,
            task.agentId,
          );
          recordActivity(systemActor, "subagent_task.admitted", "subagent_task", task.taskId);
          return message;
        }),
      admitMissedMessageTask: async (
        request: Parameters<OperationalRepositories["subAgents"]["admitMissedMessageTask"]>[0],
      ) =>
        database.transaction(() => {
          const { messageId, task } = request;
          const messageRow = db.prepare("SELECT * FROM agent_messages WHERE message_id = ?").get(messageId);
          const message = messageRow === undefined ? undefined : decodeAgentMailboxMessage(messageRow);
          if (!message || message.status !== "claimed")
            throw new Error(`Agent message ${messageId} is not awaiting delivery`);
          if (
            message.recipient.kind !== "subagent" ||
            message.recipient.id !== task.agentId ||
            task.status !== "pending" ||
            task.triggerMessageId !== messageId
          )
            throw new Error("A missed message must trigger a new pending task for its recipient");
          const agent = db.prepare("SELECT status FROM sub_agents WHERE agent_id = ?").get(task.agentId);
          if (agent === undefined || requiredString(agent, "status") !== "idle")
            throw new Error(`Subagent ${task.agentId} is not idle`);
          db.prepare(`INSERT INTO sub_agent_tasks(
              task_id, agent_id, trigger_message_id, status, result_artifact_id, result_preview,
              error, usage_json, created_at, started_at, completed_at
            ) VALUES (?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?, NULL, NULL)`).run(
            task.taskId,
            task.agentId,
            task.triggerMessageId,
            task.createdAt,
          );
          db.prepare(
            "UPDATE agent_messages SET status = 'accepted', claimed_at = NULL WHERE message_id = ?",
          ).run(messageId);
          db.prepare("UPDATE sub_agents SET status = 'starting', updated_at = ? WHERE agent_id = ?").run(
            task.createdAt,
            task.agentId,
          );
          recordActivity(systemActor, "subagent_task.admitted", "subagent_task", task.taskId);
          return decodeAgentMailboxMessage(
            db.prepare("SELECT * FROM agent_messages WHERE message_id = ?").get(messageId),
          );
        }),
      getMessage: async (messageId: string) =>
        decodeOptional(
          db.prepare("SELECT * FROM agent_messages WHERE message_id = ?").get(messageId),
          decodeAgentMailboxMessage,
        ),
      recordForegroundReminder: async (
        request: Parameters<OperationalRepositories["subAgents"]["recordForegroundReminder"]>[0],
      ) =>
        database.transaction(() => {
          const [firstMessageId] = request.messageIds;
          if (firstMessageId === undefined) throw new Error("A foreground reminder needs mailbox messages");
          if (!request.content.trim()) throw new Error("A foreground reminder must not be empty");
          const { consumedBy } = request;
          if (consumedBy) {
            const target = db
              .prepare("SELECT session_id, status FROM foreground_turns WHERE turn_id = ?")
              .get(consumedBy.turnId);
            if (target === undefined || requiredString(target, "session_id") !== request.sessionId)
              throw new Error(
                `Foreground turn ${consumedBy.turnId} does not belong to session ${request.sessionId}`,
              );
            if (requiredString(target, "status") !== "running")
              throw new Error(`Foreground turn ${consumedBy.turnId} is not running`);
          }
          for (const messageId of request.messageIds) {
            const current = decodeOptional(
              db.prepare("SELECT * FROM agent_messages WHERE message_id = ?").get(messageId),
              decodeAgentMailboxMessage,
            );
            if (
              current === undefined ||
              current.status !== "claimed" ||
              current.recipient.kind !== "foreground" ||
              current.recipient.id !== request.sessionId
            )
              throw new Error(`Agent message ${messageId} is not claimed for session ${request.sessionId}`);
          }
          const messageId = `${consumedBy?.turnId ?? "session"}:collaboration:${firstMessageId}`;
          const metadata = Object.freeze({
            ...(consumedBy && { turnId: consumedBy.turnId }),
            deliveryMode: "steer",
            origin: "collaboration",
            mailboxMessageIds: [...request.messageIds],
          });
          db.prepare(`INSERT INTO messages(message_id, session_id, role, content, sensitivity, created_at, metadata_json)
             VALUES (?, ?, 'user', ?, 'normal', ?, ?)`).run(
            messageId,
            request.sessionId,
            request.content,
            request.deliveredAt,
            JSON.stringify(metadata),
          );
          if (consumedBy)
            registerTurnTimelineEntry(consumedBy.turnId, consumedBy.timelineSequence, "message", messageId);
          recordActivity(systemActor, "message.append", "message", messageId);
          for (const mailboxMessageId of request.messageIds) {
            const updated = db
              .prepare(`UPDATE agent_messages SET status = 'delivered', delivered_at = ?
                WHERE message_id = ? AND status = 'claimed'`)
              .run(request.deliveredAt, mailboxMessageId);
            if (Number(updated.changes) !== 1)
              throw new Error(`Agent message ${mailboxMessageId} changed during reminder delivery`);
            recordActivity(systemActor, "agent_message.delivered", "agent_message", mailboxMessageId);
          }
        }),
      listMessages: async (agentId: string) =>
        db
          .prepare(`SELECT * FROM agent_messages
            WHERE (sender_kind = 'subagent' AND sender_id = ?)
               OR (recipient_kind = 'subagent' AND recipient_id = ?)
            ORDER BY created_at, message_id`)
          .all(agentId, agentId)
          .map(decodeAgentMailboxMessage),
      listAcceptedMessagesForRecipient: async (recipient: AgentAddress) =>
        db
          .prepare(`SELECT * FROM agent_messages
            WHERE recipient_kind = ? AND recipient_id = ? AND status = 'accepted'
            ORDER BY sequence, message_id`)
          .all(recipient.kind, recipient.id)
          .map(decodeAgentMailboxMessage),
      listWaitingMessages: async () =>
        db
          .prepare("SELECT * FROM agent_messages WHERE status = 'accepted' ORDER BY created_at, message_id")
          .all()
          .map(decodeAgentMailboxMessage),
      putMessage: putAgentMessage,
      appendTimeline: appendSubAgentTimeline,
      listTimeline: async (taskId: string) =>
        db
          .prepare("SELECT * FROM sub_agent_timeline_entries WHERE task_id = ? ORDER BY sequence")
          .all(taskId)
          .map(decodeSubAgentTimeline),
      putModelCall: putSubAgentModelCall,
      listModelCalls: async (taskId: string) =>
        db
          .prepare("SELECT * FROM sub_agent_model_calls WHERE task_id = ? ORDER BY round")
          .all(taskId)
          .map(decodeSubAgentModelCall),
      recoverInterrupted: async (interruptedAt: string) =>
        database.transaction(() => {
          // A turn that goes on or was over already has the messages that started it.
          db.prepare(`UPDATE agent_messages SET status = 'delivered', delivered_at = ?
            WHERE status = 'claimed' AND recipient_kind = 'foreground' AND EXISTS (
              SELECT 1 FROM foreground_turns AS turns
              JOIN messages AS prompt ON prompt.message_id = turns.turn_id || ':user'
              JOIN json_each(prompt.metadata_json, '$.mailboxMessageIds') AS mailbox
              WHERE turns.session_id = agent_messages.recipient_id AND turns.status <> 'aborted'
                AND mailbox.value = agent_messages.message_id)`).run(interruptedAt);
          // What a task read is in its timeline. What nobody is recorded to have read waits again.
          db.prepare(`UPDATE agent_messages SET status = 'delivered', delivered_at = ?
            WHERE status = 'claimed' AND message_id IN (
              SELECT entry_id FROM sub_agent_timeline_entries WHERE entry_kind = 'mailbox')`).run(
            interruptedAt,
          );
          db.exec(
            "UPDATE agent_messages SET status = 'accepted', claimed_at = NULL WHERE status = 'claimed'",
          );
          db.prepare(`UPDATE sub_agents SET status = 'idle', updated_at = ?
            WHERE status IN ('starting', 'running') AND agent_id NOT IN (
              SELECT agent_id FROM sub_agent_tasks WHERE status IN ('pending', 'running'))`).run(
            interruptedAt,
          );
          db.prepare(`UPDATE sub_agent_model_calls SET
              status = 'interrupted', error = 'Process exited before model call settled', completed_at = ?
            WHERE status = 'running'`).run(interruptedAt);
        }),
    }),
    workflows: Object.freeze({
      getRun: async (runId: string) =>
        decodeOptional(
          db.prepare("SELECT * FROM workflow_runs WHERE run_id = ?").get(runId),
          decodeWorkflowRun,
        ),
      putRun: putWorkflowRun,
      claimPausedRun: async (runId: string, sessionId: string, projectId: string, claimedAt: string) =>
        database.transaction(() => {
          const claimed = db
            .prepare(`UPDATE workflow_runs
               SET status = 'running', error = NULL, updated_at = ?, completed_at = NULL
               WHERE run_id = ? AND session_id = ? AND project_id = ?
                 AND status = 'paused'`)
            .run(claimedAt, runId, sessionId, projectId);
          if (Number(claimed.changes) !== 1) return undefined;
          const row = db.prepare("SELECT * FROM workflow_runs WHERE run_id = ?").get(runId);
          if (row === undefined) throw new Error(`Claimed workflow run ${runId} disappeared`);
          recordActivity(systemActor, "workflow_run.claimed", "workflow_run", runId);
          return decodeWorkflowRun(row);
        }),
      listRunsForSession: async (sessionId: string) =>
        db
          .prepare("SELECT * FROM workflow_runs WHERE session_id = ? ORDER BY created_at, run_id")
          .all(sessionId)
          .map(decodeWorkflowRun),
      putPhase: putWorkflowPhase,
      listPhases: async (runId: string) =>
        db
          .prepare("SELECT * FROM workflow_phase_runs WHERE run_id = ? ORDER BY phase_index")
          .all(runId)
          .map(decodeWorkflowPhaseRun),
      pinSessionView: async (pin: {
        readonly runId: string;
        readonly sessionId: string;
        readonly includePrivate: boolean;
        readonly digest: string;
        readonly pinnedAt: string;
      }) =>
        database.transaction(() => {
          const includePrivate = pin.includePrivate ? 1 : 0;
          const inserted = db
            .prepare(`INSERT INTO workflow_session_view_pins(
                run_id, session_id, include_private, digest, pinned_at
              ) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(run_id, session_id, include_private) DO NOTHING`)
            .run(pin.runId, pin.sessionId, includePrivate, pin.digest, pin.pinnedAt);
          if (Number(inserted.changes) === 1)
            recordActivity(systemActor, "workflow_run.session_view_pinned", "workflow_run", pin.runId, [
              pin.sessionId,
            ]);
          return requiredString(
            db
              .prepare(`SELECT digest FROM workflow_session_view_pins
                WHERE run_id = ? AND session_id = ? AND include_private = ?`)
              .get(pin.runId, pin.sessionId, includePrivate),
            "digest",
          );
        }),
      interruptRunning: async (interruptedAt: string) =>
        database.transaction(() => {
          const runningPhases = db
            .prepare(`SELECT run_id, phase_index
               FROM workflow_phase_runs
               WHERE status = 'running'`)
            .all();
          for (const row of runningPhases) {
            const runId = requiredString(row, "run_id");
            const phaseIndex = requiredNumber(row, "phase_index");
            db.prepare(`UPDATE workflow_phase_runs
               SET status = 'failed',
                   error = 'Process exited before workflow phase settled',
                   completed_at = ?
               WHERE run_id = ? AND phase_index = ? AND status = 'running'`).run(
              interruptedAt,
              runId,
              phaseIndex,
            );
            recordActivity(systemActor, "workflow_phase.interrupted", "workflow_run", runId, [phaseIndex]);
          }
          const runningRuns = db.prepare("SELECT run_id FROM workflow_runs WHERE status = 'running'").all();
          db.prepare(`UPDATE detached_runs SET cuts = cuts + 1
             WHERE run_id IN (SELECT run_id FROM workflow_runs WHERE status = 'running')`).run();
          for (const row of runningRuns) {
            const runId = requiredString(row, "run_id");
            db.prepare(`UPDATE workflow_runs
               SET status = 'paused',
                   error = 'Process exited before workflow settled',
                   updated_at = ?
               WHERE run_id = ? AND status = 'running'`).run(interruptedAt, runId);
            recordActivity(systemActor, "workflow_run.interrupted", "workflow_run", runId);
          }
          return Object.freeze({
            runs: runningRuns.length,
            phases: runningPhases.length,
          });
        }),
    }),
    outcomes: Object.freeze({
      get: async (outcomeId: string) =>
        decodeOptional(
          db.prepare("SELECT * FROM outcomes WHERE outcome_id = ?").get(outcomeId),
          decodeOutcome,
        ),
      put: putOutcome,
      listForSession: async (sessionId: string) =>
        db
          .prepare("SELECT * FROM outcomes WHERE session_id = ? ORDER BY created_at, outcome_id")
          .all(sessionId)
          .map(decodeOutcome),
    }),
    searchConfiguration: Object.freeze({
      get: async () =>
        decodeSearchConfiguration(
          db.prepare("SELECT * FROM search_configuration WHERE configuration_id = 'default'").get(),
        ),
      put: putSearchConfiguration,
    }),
  });
}
function createSearchIndex(
  database: WorkspaceDatabase,
  paths: WorkspacePaths,
): NoesisWorkspaceStore["search"] {
  const db = database.connection;
  const sourceRows = async (): Promise<readonly SearchDocument[]> => {
    type ProvenanceResolution = {
      readonly sensitivity: SearchDocument["sensitivity"];
      readonly sessionIds: readonly string[];
    };
    const failClosed: ProvenanceResolution = Object.freeze({ sensitivity: "secret", sessionIds: [] });
    const resolutionMemo = new Map<string, ProvenanceResolution>();
    const resolving = new Set<string>();
    let remainingResolutionNodes = 10000;
    const maxSensitivity = (
      left: SearchDocument["sensitivity"],
      right: SearchDocument["sensitivity"],
    ): SearchDocument["sensitivity"] => {
      if (left === "secret" || right === "secret") return "secret";
      if (left === "private" || right === "private") return "private";
      return "normal";
    };
    const mergeResolutions = (
      base: SearchDocument["sensitivity"],
      resolutions: readonly ProvenanceResolution[],
    ): ProvenanceResolution => {
      let sensitivity = base;
      const sessionIds = new Set<string>();
      for (const resolution of resolutions) {
        sensitivity = maxSensitivity(sensitivity, resolution.sensitivity);
        for (const sessionId of resolution.sessionIds) sessionIds.add(sessionId);
      }
      return Object.freeze({ sensitivity, sessionIds: [...sessionIds].sort() });
    };
    const parseRefs = (raw: unknown): readonly EvidenceRef[] | undefined => {
      const parsed = z.array(EvidenceRefSchema).safeParse(raw);
      return parsed.success ? parsed.data : undefined;
    };
    const resolveRefs = (refs: readonly EvidenceRef[]): ProvenanceResolution =>
      mergeResolutions(
        "normal",
        refs.map((ref) => resolveRef(ref)),
      );
    const resolveFileRevision = (revisionId: string): ProvenanceResolution => {
      const row = db
        .prepare("SELECT sensitivity, provenance_refs_json FROM file_revisions WHERE revision_id = ?")
        .get(revisionId);
      if (row === undefined) return failClosed;
      const sensitivity = SensitivitySchema.safeParse(optionalString(row, "sensitivity") ?? "private");
      const refs = parseRefs(parseJson(requiredString(row, "provenance_refs_json")));
      if (!sensitivity.success || !refs) return failClosed;
      return mergeResolutions(sensitivity.data, [resolveRefs(refs)]);
    };
    const resolveDatabaseRow = (ref: DatabaseRowRef): ProvenanceResolution => {
      if (ref.table === "sessions") {
        const row = db.prepare("SELECT session_id FROM sessions WHERE session_id = ?").get(ref.rowId);
        if (row === undefined) return failClosed;
        return Object.freeze({
          sensitivity: sessionSensitivity(db, ref.rowId) ?? "private",
          sessionIds: [ref.rowId],
        });
      }
      if (ref.table === "messages" || ref.table === "tool_calls" || ref.table === "outcomes") {
        const row = db
          .prepare(
            `SELECT session_id, sensitivity FROM ${ref.table} WHERE ${PRIMARY_KEY_BY_TABLE[ref.table]} = ?`,
          )
          .get(ref.rowId);
        if (row === undefined) return failClosed;
        const sensitivity = SensitivitySchema.safeParse(requiredString(row, "sensitivity"));
        return sensitivity.success
          ? Object.freeze({ sensitivity: sensitivity.data, sessionIds: [requiredString(row, "session_id")] })
          : failClosed;
      }
      if (ref.table === "file_revisions") return resolveFileRevision(ref.rowId);
      return failClosed;
    };
    const resolveArtifact = (artifactId: string): ProvenanceResolution => {
      const row = db
        .prepare("SELECT relationship_refs_json FROM artifacts WHERE artifact_id = ?")
        .get(artifactId);
      if (row === undefined) return failClosed;
      const refs = parseRefs(parseJson(requiredString(row, "relationship_refs_json")));
      return refs ? mergeResolutions("private", [resolveRefs(refs)]) : failClosed;
    };
    function resolveRef(ref: EvidenceRef): ProvenanceResolution {
      const key = evidenceReferenceIdentity(ref);
      const memoized = resolutionMemo.get(key);
      if (memoized) return memoized;
      if (remainingResolutionNodes <= 0 || resolving.has(key)) return failClosed;
      remainingResolutionNodes -= 1;
      resolving.add(key);
      let resolution: ProvenanceResolution;
      try {
        if (ref.kind === "file_revision" || ref.kind === "evidence_revision")
          resolution = resolveFileRevision(ref.revisionId);
        else if (ref.kind === "artifact_file") resolution = resolveArtifact(ref.artifactId);
        else resolution = resolveDatabaseRow(ref);
      } catch {
        resolution = failClosed;
      }
      resolving.delete(key);
      resolutionMemo.set(key, resolution);
      return resolution;
    }
    // BOUNDARY: Historical SQLite JSON may predate current evidence-reference schemas.
    const resolveProvenance = (
      baseSensitivity: SearchDocument["sensitivity"],
      rawRefs: unknown,
    ): ProvenanceResolution => {
      const refs = parseRefs(rawRefs);
      return refs ? mergeResolutions(baseSensitivity, [resolveRefs(refs)]) : failClosed;
    };
    const singleSessionId = (resolution: ProvenanceResolution): string | undefined =>
      resolution.sessionIds.length === 1 ? resolution.sessionIds[0] : undefined;
    const documents: SearchDocument[] = [];
    const add = (
      source: CanonicalSearchSource,
      body: string,
      occurredAt: string,
      sensitivity: SearchDocument["sensitivity"],
      sessionId?: string,
    ): void => {
      if (body.length === 0) return;
      const documentId = createHash("sha256").update(JSON.stringify(source)).digest("hex");
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      documents.push(
        createConditionalObject({
          documentId,
          source,
        } as const)
          .addOptional(!(sessionId === undefined) ? { sessionId } : undefined)
          .add({
            sensitivity,
            occurredAt,
            body,
          } as const)
          .finish(),
      );
    };
    for (const row of db
      .prepare("SELECT * FROM sessions WHERE json_type(metadata_json, '$.deletedAt') IS NULL")
      .all())
      add(
        { kind: "database_row", table: "sessions", rowId: requiredString(row, "session_id"), field: "title" },
        requiredString(row, "title"),
        requiredString(row, "updated_at"),
        sessionSensitivity(db, requiredString(row, "session_id")) ?? "private",
        requiredString(row, "session_id"),
      );
    for (const row of db
      .prepare(`SELECT messages.* FROM messages JOIN sessions USING(session_id)
          WHERE json_type(sessions.metadata_json, '$.deletedAt') IS NULL`)
      .all())
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      add(
        {
          kind: "database_row",
          table: "messages",
          rowId: requiredString(row, "message_id"),
          field: "content",
        },
        requiredString(row, "content"),
        requiredString(row, "created_at"),
        requiredString(row, "sensitivity") as SearchDocument["sensitivity"],
        requiredString(row, "session_id"),
      );
    for (const row of db
      .prepare(`SELECT tool_calls.* FROM tool_calls JOIN sessions USING(session_id)
           WHERE json_type(sessions.metadata_json, '$.deletedAt') IS NULL
             AND tool_calls.status IN ('completed', 'failed', 'denied', 'ambiguous')
             AND tool_calls.tool_name NOT GLOB 'history.*'`)
      .all()) {
      const body = [
        requiredString(row, "tool_name"),
        requiredString(row, "request_json"),
        optionalString(row, "response_json") ?? "",
      ].join("\n");
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      add(
        {
          kind: "database_row",
          table: "tool_calls",
          rowId: requiredString(row, "tool_call_id"),
          field: "trace",
        },
        body,
        requiredString(row, "created_at"),
        requiredString(row, "sensitivity") as SearchDocument["sensitivity"],
        requiredString(row, "session_id"),
      );
    }
    for (const row of db
      .prepare(`SELECT outcomes.* FROM outcomes JOIN sessions USING(session_id)
          WHERE json_type(sessions.metadata_json, '$.deletedAt') IS NULL`)
      .all())
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      add(
        {
          kind: "database_row",
          table: "outcomes",
          rowId: requiredString(row, "outcome_id"),
          field: "summary",
        },
        requiredString(row, "summary"),
        requiredString(row, "created_at"),
        requiredString(row, "sensitivity") as SearchDocument["sensitivity"],
        requiredString(row, "session_id"),
      );
    for (const row of db.prepare("SELECT * FROM file_revisions").all()) {
      const snapshotPath = requiredString(row, "snapshot_path");
      let body: string;
      try {
        const bytes = await readFile(pathInside(paths.root, snapshotPath));
        if (bytes.includes(0)) continue;
        body = bytes.toString("utf8");
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      const rowSensitivity = SensitivitySchema.safeParse(requiredString(row, "sensitivity"));
      const resolution = rowSensitivity.success
        ? resolveProvenance(rowSensitivity.data, parseJson(requiredString(row, "provenance_refs_json")))
        : failClosed;
      add(
        { kind: "file_revision", revisionId: requiredString(row, "revision_id"), field: "bytes" },
        body,
        requiredString(row, "recorded_at"),
        resolution.sensitivity,
        singleSessionId(resolution),
      );
    }
    return documents.sort((left, right) => left.documentId.localeCompare(right.documentId));
  };
  const insertDocuments = (documents: readonly SearchDocument[]): void => {
    const insertDocument = db.prepare(`INSERT INTO search_documents(
        document_id, source_kind, source_table, source_id, source_field, session_id,
        sensitivity, occurred_at, body, citation_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertFts = db.prepare("INSERT INTO search_fts(document_id, body) VALUES (?, ?)");
    for (const document of documents) {
      insertDocument.run(
        document.documentId,
        document.source.kind,
        document.source.kind === "database_row" ? document.source.table : null,
        document.source.kind === "database_row" ? document.source.rowId : document.source.revisionId,
        document.source.field,
        document.sessionId ?? null,
        document.sensitivity,
        document.occurredAt,
        document.body,
        JSON.stringify(document.source),
      );
      insertFts.run(document.documentId, document.body);
    }
  };
  const listDocuments = async (
    options: {
      readonly includePrivate?: boolean;
      readonly includeSecret?: boolean;
    } = {},
  ) => {
    const rows = db
      .prepare(`SELECT * FROM search_documents
         WHERE (sensitivity = 'normal' OR (? = 1 AND sensitivity = 'private') OR (? = 1 AND sensitivity = 'secret'))
           AND (session_id IS NULL OR NOT EXISTS(
             SELECT 1 FROM sessions
             WHERE sessions.session_id = search_documents.session_id
               AND json_type(sessions.metadata_json, '$.deletedAt') = 'text'
           ))
         ORDER BY document_id`)
      .all(options.includePrivate ? 1 : 0, options.includeSecret ? 1 : 0);
    return rows.map(decodeSearchDocument);
  };
  const sourceScopeSql = (value: SearchSourceScope | undefined): string => {
    if (value === undefined) return "1 = 1";
    const scope = SearchSourceScopeSchema.parse(value);
    const tables =
      scope === "session_or_outcome"
        ? "'sessions', 'outcomes'"
        : scope === "message"
          ? "'messages'"
          : "'tool_calls'";
    return `source_kind = 'database_row' AND source_table IN (${tables})`;
  };
  return Object.freeze({
    clear: async () => {
      database.transaction(() => {
        db.exec("DELETE FROM search_fts; DELETE FROM search_documents;");
      });
    },
    rebuildDocuments: async () => {
      const documents = await sourceRows();
      database.transaction(() => {
        db.exec("DELETE FROM search_fts; DELETE FROM search_documents;");
        insertDocuments(documents);
      });
      return documents;
    },
    listDocuments,
    lexicalCandidates: async (
      request: Parameters<NoesisWorkspaceStore["search"]["lexicalCandidates"]>[0],
    ) => {
      const query = ftsQuery(request.query);
      if (query.length === 0 || request.limit <= 0) return [];
      const exactSessionId = request.sessionScope?.kind === "exact" ? request.sessionScope.sessionId : null;
      const previousSessionId =
        request.sessionScope?.kind === "previous" ? request.sessionScope.currentSessionId : null;
      const rows = db
        .prepare(`SELECT search_documents.*, search_fts.rowid AS fts_rowid, bm25(search_fts) AS rank
           FROM search_fts JOIN search_documents USING(document_id)
           WHERE search_fts MATCH ?
             AND sensitivity != 'secret'
             AND (sensitivity = 'normal' OR ? = 1)
             AND (session_id IS NULL OR NOT EXISTS(
               SELECT 1 FROM sessions
               WHERE sessions.session_id = search_documents.session_id
                 AND json_type(sessions.metadata_json, '$.deletedAt') = 'text'
             ))
             AND (? IS NULL OR session_id = ?)
             AND (? IS NULL OR (session_id IS NOT NULL AND session_id != ?))
             AND (? IS NULL OR occurred_at >= ?)
             AND (? IS NULL OR occurred_at < ?)
             AND ${sourceScopeSql(request.sourceScope)}
           ORDER BY rank, search_documents.document_id LIMIT ?`)
        .all(
          query,
          request.includePrivate ? 1 : 0,
          exactSessionId,
          exactSessionId,
          previousSessionId,
          previousSessionId,
          request.occurredAfter ?? null,
          request.occurredAfter ?? null,
          request.occurredBefore ?? null,
          request.occurredBefore ?? null,
          Math.max(0, request.limit),
        );
      // A stemmed match need not contain the query's own spelling, so FTS reports where it matched.
      const firstMatch =
        db.prepare(`SELECT instr(highlight(search_fts, 1, char(1), char(2)), char(1)) - 1 AS offset
         FROM search_fts WHERE search_fts MATCH ? AND rowid = ?`);
      return rows.map((row) => {
        const document = decodeSearchDocument(row);
        // SQLite counts code points; JavaScript strings index UTF-16 code units.
        const codePoints = Math.max(
          0,
          requiredNumber(firstMatch.get(query, requiredNumber(row, "fts_rowid")), "offset"),
        );
        return {
          ...document,
          // FTS5 reports BM25 as a negative number where lower is better.
          score: -requiredNumber(row, "rank"),
          matchOffset: utf16Offset(document.body, codePoints),
        };
      });
    },
    openCanonicalSource: async (source: CanonicalSearchSource) =>
      await openCanonicalSource(db, paths, source),
  });
}
function utf16Offset(text: string, codePoints: number): number {
  let offset = 0;
  for (let counted = 0; counted < codePoints && offset < text.length; counted += 1) {
    const unit = text.charCodeAt(offset);
    offset += unit >= 0xd800 && unit <= 0xdbff && offset + 1 < text.length ? 2 : 1;
  }
  return offset;
}
function sessionSensitivity(db: DatabaseSync, sessionId: string): SearchDocument["sensitivity"] | undefined {
  const session = db.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?").get(sessionId);
  if (!session) return undefined;
  const metadata = JsonRecordSchema.parse(parseJson(requiredString(session, "metadata_json")));
  const explicit = SensitivitySchema.safeParse(metadata["sensitivity"]);
  const sensitivities = [
    ...(explicit.success ? [explicit.data] : []),
    ...db
      .prepare(`SELECT sensitivity FROM messages WHERE session_id = ?
         UNION ALL SELECT sensitivity FROM tool_calls WHERE session_id = ?
         UNION ALL SELECT sensitivity FROM outcomes WHERE session_id = ?`)
      .all(sessionId, sessionId, sessionId)
      .map((row) => SensitivitySchema.parse(requiredString(row, "sensitivity"))),
  ];
  if (sensitivities.includes("secret")) return "secret";
  if (sensitivities.includes("private")) return "private";
  if (sensitivities.includes("normal")) return "normal";
  return "private";
}
async function openCanonicalSource(
  db: DatabaseSync,
  paths: WorkspacePaths,
  source: CanonicalSearchSource,
): Promise<string | undefined> {
  if (source.kind === "file_revision") {
    const row = db
      .prepare("SELECT snapshot_path, content_digest FROM file_revisions WHERE revision_id = ?")
      .get(source.revisionId);
    if (row === undefined) return undefined;
    const bytes = await readFile(pathInside(paths.root, requiredString(row, "snapshot_path")));
    if (sha256(bytes) !== requiredString(row, "content_digest"))
      throw new Error(`File revision ${source.revisionId} failed digest verification`);
    return bytes.toString("utf8");
  }
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  const mapping = {
    sessions: { key: "session_id", title: "title" },
    messages: { key: "message_id", content: "content" },
    tool_calls: {
      key: "tool_call_id",
      trace: "tool_name || '\n' || request_json || '\n' || COALESCE(response_json, '')",
    },
    outcomes: { key: "outcome_id", summary: "summary" },
  } as const;
  const table = mapping[source.table];
  if (!(source.field in table) || source.field === "key") return undefined;
  const expression = Object.entries(table).find(([field]) => field === source.field)?.[1];
  if (expression === undefined) return undefined;
  const row = db
    .prepare(`SELECT ${expression} AS body FROM ${source.table} WHERE ${table.key} = ?`)
    .get(source.rowId);
  return row === undefined ? undefined : requiredString(row, "body");
}
/**
 * Builds an FTS5 query: double-quoted text is one phrase, every other token stands alone, and any
 * match counts, with BM25 ranking documents that match more of the query higher.
 */
function ftsQuery(query: string): string {
  return [...query.matchAll(/"([^"]*)"|([^\s"]+)/gu)]
    .map((match) => (match[1] ?? match[2] ?? "").trim())
    .filter((term) => term.length > 0)
    .map((term) => `"${term}"`)
    .join(" OR ");
}
function isMissing(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}
function isNotEmpty(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOTEMPTY";
}
function isAlreadyExists(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "EEXIST";
}
function ignoreMissing(cause: unknown): void {
  if (!isMissing(cause)) throw cause;
}
