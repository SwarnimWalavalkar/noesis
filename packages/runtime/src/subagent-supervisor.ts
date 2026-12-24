import {
  type RuntimeTranscriptEntry,
  type SubAgentFrame,
  type SubAgentView,
  wrapCollaborationReminder,
} from "@noesis/protocol";
import type {
  AgentAddress,
  AgentMessageKind,
  AgentMessageReceipt,
  AgentRuntimeEvent,
  AgentSteerResult,
  SubAgentHandle,
  SubAgentInspection,
  SubAgentRuntimeEvent,
  SubAgentSummary,
  SubAgentTaskResult,
} from "@noesis/agent-types";
import type {
  AgentMailboxMessageRecord,
  NoesisWorkspaceStore,
  SessionRecord,
  SubAgentRecord,
  SubAgentTaskRecord,
} from "@noesis/workspace";
import { isAgentRunNotResumable } from "@noesis/agent-types";
import { createConditionalObject } from "@noesis/domain";
import { createFollowLog } from "./follow-log.ts";

const terminalTaskStatuses: ReadonlySet<SubAgentTaskRecord["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export interface SubAgentTaskExecutionPort {
  readonly run: (request: {
    readonly agent: SubAgentRecord;
    readonly task: SubAgentTaskRecord;
    readonly messages: readonly AgentMailboxMessageRecord[];
    /** Whether the process before this one had begun it. It goes on from its journal if it has one. */
    readonly goesOn: boolean;
    readonly emit: (event: AgentRuntimeEvent) => void;
  }) => Promise<{
    readonly text: string;
    readonly usage?: SubAgentTaskResult["usage"];
  }>;
  readonly steer: (taskId: string, message: string) => Promise<AgentSteerResult>;
  /** Deliver a reminder without skipping tool calls the running child already proposed. */
  readonly remind: (taskId: string, message: string) => Promise<AgentSteerResult>;
  readonly cancel: (taskId: string) => Promise<void>;
}

/** Pending foreground mailbox messages rendered as one runtime reminder. */
export interface ForegroundReminder {
  readonly sessionId: string;
  readonly messages: readonly AgentMailboxMessageRecord[];
  readonly text: string;
  /** The text of some of the messages alone, always the same for the same messages. */
  readonly render: (messages: readonly AgentMailboxMessageRecord[]) => string;
}

export interface SubAgentSupervisor {
  readonly spawn: (request: {
    readonly agent: SubAgentRecord;
    readonly task: SubAgentTaskRecord;
    readonly message: AgentMailboxMessageRecord;
    readonly childSession: SessionRecord;
  }) => Promise<SubAgentHandle>;
  readonly send: (request: {
    readonly projectId: string;
    readonly sender: AgentAddress;
    readonly recipient: AgentAddress;
    readonly content: string;
    readonly sensitivity?: AgentMailboxMessageRecord["sensitivity"];
  }) => Promise<AgentMessageReceipt>;
  /** `waiter` identifies the joining actor so its completion notice is not duplicated. */
  readonly wait: (
    projectId: string,
    taskId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
    waiter?: AgentAddress,
  ) => Promise<SubAgentTaskResult>;
  readonly cancel: (projectId: string, taskId: string, reason?: string) => Promise<SubAgentTaskResult>;
  readonly close: (projectId: string, agentId: string, reason?: string) => Promise<void>;
  readonly list: (projectId: string) => Promise<readonly SubAgentSummary[]>;
  readonly inspect: (projectId: string, agentId: string, taskId?: string) => Promise<SubAgentInspection>;
  readonly transcript: (
    projectId: string,
    agentId: string,
    taskId?: string,
  ) => Promise<readonly RuntimeTranscriptEntry[]>;
  /** Retry accepted messages once the addressed foreground session can consume a reminder. */
  readonly deliverPendingForeground: (sessionId: string) => Promise<number>;
  /** Claim every accepted foreground message as the input of one collaboration turn. */
  readonly claimForegroundReminder: (sessionId: string) => Promise<ForegroundReminder | undefined>;
  /** Settle a claimed reminder after its collaboration turn persisted (`delivered`) or never started. */
  readonly settleForegroundReminder: (
    reminder: ForegroundReminder,
    outcome: "delivered" | "released",
  ) => Promise<void>;
  /** Lists a project's subagents together with the number their followers should continue from. */
  readonly read: (projectId: string) => Promise<SubAgentView>;
  readonly follow: (listener: (frame: SubAgentFrame) => void, after?: number) => () => void;
  /** Goes on with the tasks and hands out the messages that the process before this one left. */
  readonly resume: () => Promise<void>;
  /** The tasks that this process has begun and not settled. */
  readonly startedTasks: () => readonly { readonly taskId: string; readonly agentId: string }[];
  /** Whether running code joins the task now. */
  readonly isAwaited: (taskId: string) => boolean;
  /** With `tasksGoOn`, nothing is settled, because the next start goes on with it. */
  readonly shutdown: (stop: { readonly tasksGoOn: boolean }) => Promise<void>;
}

export interface CreateSubAgentSupervisorOptions {
  readonly workspace: Pick<NoesisWorkspaceStore, "operational">;
  readonly taskExecution: SubAgentTaskExecutionPort;
  readonly createId: (prefix: "task" | "message") => string;
  readonly now?: () => string;
  readonly persistResult: (request: {
    readonly agent: SubAgentRecord;
    readonly task: SubAgentTaskRecord;
    readonly text: string;
  }) => Promise<{ readonly artifactId: string; readonly preview: string }>;
  readonly transcript: (agent: SubAgentRecord, taskId?: string) => Promise<readonly RuntimeTranscriptEntry[]>;
  readonly transcriptArtifact?: (
    agent: SubAgentRecord,
    taskId?: string,
  ) => Promise<SubAgentInspection["transcriptArtifact"]>;
  readonly persistDeliveredMessage: (request: {
    readonly agent: SubAgentRecord;
    readonly task: SubAgentTaskRecord;
    readonly message: AgentMailboxMessageRecord;
    readonly timelineSequence: number;
    readonly consumedAt: string;
  }) => Promise<void>;
  /**
   * Deliver claimed foreground messages into an active turn. `delivered` means the port durably
   * recorded the reminder and its mailbox delivery; `pending` releases the claim for a later turn.
   */
  readonly deliverForeground?: (reminder: ForegroundReminder) => Promise<"delivered" | "pending">;
  /** Most tasks running at once across the process. Further tasks stay pending until a slot frees. */
  readonly maxConcurrentTasks?: number;
}

/**
 * Keeps a large fan-out from flooding the provider while still making steady progress. Eight tasks
 * of ten-second rounds is about 50 requests a minute, the rate entry-level provider tiers allow.
 */
export const DEFAULT_MAX_CONCURRENT_SUBAGENT_TASKS = 8;

/** The slot one running actor holds, given up while the actor is blocked joining another task. */
interface ActorSlot {
  holding: boolean;
  finished: boolean;
  joins: number;
  reacquiring: Promise<void> | undefined;
}

const MAX_NOTICE_RESULT_CHARACTERS = 8_000;
const REMINDER_CLOSE_TAG = /<\/system-reminder/giu;

function addressLabel(address: AgentAddress, name: string | undefined): string {
  if (address.kind === "foreground") return `foreground session ${address.id}`;
  return name ? `subagent "${name}" (${address.id})` : `subagent ${address.id}`;
}

/**
 * Render mailbox messages as one runtime reminder. Content is untrusted actor data; only the
 * closing delimiter is neutralized so the block cannot be terminated from inside.
 */
export function renderCollaborationReminder(
  entries: readonly {
    readonly sender: AgentAddress;
    readonly senderName?: string;
    readonly kind: AgentMessageKind;
    readonly content: string;
  }[],
): string {
  const body = entries.map((entry) => {
    const label = addressLabel(entry.sender, entry.senderName);
    const heading = entry.kind === "completion" ? `Task update from ${label}:` : `Message from ${label}:`;
    return `${heading}\n${entry.content.replace(REMINDER_CLOSE_TAG, "<\\/system-reminder")}`;
  });
  return wrapCollaborationReminder(body.join("\n\n"));
}

/**
 * Text a subagent receives for one mailbox message, identical live and on replay. Actor messages
 * keep their attribution prefix; host completion notices arrive as reminders.
 */
export function renderSubAgentMailboxText(
  message: Pick<AgentMailboxMessageRecord, "sender" | "kind" | "content">,
  senderName?: string,
): string {
  if (message.kind !== "completion")
    return `[${message.sender.kind}:${message.sender.id}]\n${message.content}`;
  return renderCollaborationReminder([
    createConditionalObject({ sender: message.sender, kind: message.kind, content: message.content } as const)
      .addOptional(senderName ? { senderName } : undefined)
      .finish(),
  ]);
}

function completionNoticeContent(task: SubAgentTaskRecord, resultText: string | undefined): string {
  if (task.status !== "completed") return `Task ${task.taskId} ${task.status}: ${task.error ?? "no detail"}`;
  const text = resultText ?? task.resultPreview ?? "";
  if (text.length <= MAX_NOTICE_RESULT_CHARACTERS) return `Task ${task.taskId} completed.\nResult:\n${text}`;
  return [
    `Task ${task.taskId} completed.`,
    `Result (first ${String(MAX_NOTICE_RESULT_CHARACTERS)} of ${String(text.length)} characters):`,
    text.slice(0, MAX_NOTICE_RESULT_CHARACTERS),
    `[Truncated. Use agents.inspect({ agentId: "${task.agentId}", taskId: "${task.taskId}" }) for the transcript artifact.]`,
  ].join("\n");
}

function sameAddress(left: AgentAddress, right: AgentAddress): boolean {
  return left.kind === right.kind && left.id === right.id;
}

function taskResult(task: SubAgentTaskRecord): SubAgentTaskResult {
  return Object.freeze(
    createConditionalObject({
      taskId: task.taskId,
      agentId: task.agentId,
      status: task.status,
    } as const)
      .addOptional(task.resultPreview !== undefined ? { result: task.resultPreview } : undefined)
      .addOptional(task.error ? { error: task.error } : undefined)
      .addOptional(task.usage ? { usage: task.usage } : undefined)
      .addOptional(task.startedAt ? { startedAt: task.startedAt } : undefined)
      .addOptional(task.completedAt ? { completedAt: task.completedAt } : undefined)
      .finish(),
  );
}

function isTerminal(task: SubAgentTaskRecord): boolean {
  return terminalTaskStatuses.has(task.status);
}

/** A change carries no content, so only the newest of each agent and task is worth replaying. */
function heldAs(event: SubAgentRuntimeEvent, sequence: number): string | undefined {
  if (event.type === "changed") return `changed:${event.agentId}:${event.taskId ?? ""}`;
  if (event.type === "message") return String(sequence);
  if (event.event.type === "delta" || event.event.type === "reasoning-delta") return undefined;
  return event.event.type === "tool-update"
    ? `progress:${event.taskId}:${event.event.actionId}`
    : String(sequence);
}

export function createSubAgentSupervisor(options: CreateSubAgentSupervisorOptions): SubAgentSupervisor {
  const now = options.now ?? (() => new Date().toISOString());
  const events = createFollowLog<SubAgentRuntimeEvent>({ now: Date.now, heldAs });
  const running = new Map<string, Promise<void>>();
  const deliveries = new Set<Promise<void>>();
  interface TaskWaiter {
    readonly resolve: (result: SubAgentTaskResult) => void;
    readonly actor?: AgentAddress;
  }
  const waiters = new Map<string, Set<TaskWaiter>>();
  const started = new Map<string, string>();
  const agentTails = new Map<string, Promise<void>>();
  const maxConcurrentTasks = options.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_SUBAGENT_TASKS;
  if (!Number.isSafeInteger(maxConcurrentTasks) || maxConcurrentTasks < 1)
    throw new Error("maxConcurrentTasks must be a positive integer");
  let occupiedSlots = 0;
  const slotQueue: (() => void)[] = [];
  const actorSlots = new Map<string, ActorSlot>();
  let closing = false;
  /** The next start goes on with what is unfinished, so nothing that stops now may settle it. */
  let goOnLater = false;

  /** A resuming actor was already running, so it takes the next free slot ahead of tasks that never started. */
  const acquireSlot = async (resuming = false): Promise<void> => {
    if (closing || occupiedSlots < maxConcurrentTasks) {
      occupiedSlots += 1;
      return;
    }
    const granted = Promise.withResolvers<void>();
    if (resuming) slotQueue.unshift(granted.resolve);
    else slotQueue.push(granted.resolve);
    await granted.promise;
  };
  const releaseSlot = (): void => {
    // The freed slot passes straight to the oldest queued task, keeping the count unchanged.
    const next = slotQueue.shift();
    if (next) next();
    else occupiedSlots -= 1;
  };
  /**
   * A parent joining its child gives up its slot, so a tree of waiting parents cannot occupy every
   * slot while the children they wait on stay queued. The returned function takes a slot back.
   */
  const yieldSlotWhileJoining = (actor: AgentAddress | undefined): (() => Promise<void>) => {
    const slot = actor?.kind === "subagent" ? actorSlots.get(actor.id) : undefined;
    if (!slot) return async () => undefined;
    slot.joins += 1;
    if (slot.holding) {
      slot.holding = false;
      releaseSlot();
    }
    return async () => {
      slot.joins -= 1;
      if (slot.joins > 0 || slot.holding || slot.finished) return;
      slot.reacquiring ??= acquireSlot(true).then(() => {
        slot.reacquiring = undefined;
        slot.holding = true;
        // The actor ended or began another join while it queued, so it no longer needs this slot.
        if (slot.finished || slot.joins > 0) {
          slot.holding = false;
          releaseSlot();
        }
      });
      await slot.reacquiring;
    };
  };

  const { publish } = events;
  const serializeAgent = async <Value>(agentId: string, operation: () => Promise<Value>): Promise<Value> => {
    const prior = agentTails.get(agentId) ?? Promise.resolve();
    const active = prior.catch(() => undefined).then(operation);
    const tail = active.then(
      () => undefined,
      () => undefined,
    );
    agentTails.set(agentId, tail);
    try {
      return await active;
    } finally {
      if (agentTails.get(agentId) === tail) agentTails.delete(agentId);
    }
  };
  const resolveWaiters = (task: SubAgentTaskRecord): void => {
    if (!isTerminal(task)) return;
    const pending = waiters.get(task.taskId);
    if (!pending) return;
    waiters.delete(task.taskId);
    const result = taskResult(task);
    for (const waiter of pending) waiter.resolve(result);
  };
  const updateAgentStatus = async (
    agent: SubAgentRecord,
    status: SubAgentRecord["status"],
    updatedAt: string,
    closedAt?: string,
  ): Promise<SubAgentRecord> => {
    const updated = Object.freeze(
      createConditionalObject({ ...agent, status, updatedAt })
        .addOptional(closedAt ? { closedAt } : undefined)
        .finish(),
    );
    await options.workspace.operational.subAgents.put(updated);
    publish({ type: "changed", agentId: agent.agentId });
    return updated;
  };
  /**
   * Ends a task once, together with the notice for the actor that requested it. Cancellation answers its
   * caller directly, a joined wait already carries the value, and a task that a notice triggered never
   * notifies back. The caller delivers the notice.
   */
  const settleTask = async (
    { taskId }: Pick<SubAgentTaskRecord, "taskId">,
    settlement: Pick<SubAgentTaskRecord, "status" | "resultArtifactId" | "resultPreview" | "error" | "usage">,
    resultText?: string,
  ): Promise<{ readonly task: SubAgentTaskRecord; readonly notice?: AgentMailboxMessageRecord }> => {
    const { subAgents } = options.workspace.operational;
    const task = await subAgents.getTask(taskId);
    if (!task) throw new Error(`Subagent task ${taskId} does not exist`);
    const [agent, trigger] = await Promise.all([
      subAgents.get(task.agentId),
      subAgents.getMessage(task.triggerMessageId),
    ]);
    // From here to the stored settlement nothing else runs, so who waits now is who gets the value.
    const latest = await subAgents.getTask(taskId);
    if (latest && isTerminal(latest)) return Object.freeze({ task: latest });
    const settledAt = now();
    const settled: SubAgentTaskRecord = Object.freeze({
      ...(latest ?? task),
      ...settlement,
      completedAt: settledAt,
    });
    const requester = trigger?.kind === "completion" ? undefined : trigger?.sender;
    const joined = Array.from(waiters.get(taskId) ?? []).some(
      ({ actor }) => actor && requester && sameAddress(actor, requester),
    );
    const notifies =
      agent !== undefined &&
      requester !== undefined &&
      requester.id !== agent.agentId &&
      !joined &&
      !closing &&
      settled.status !== "cancelled";
    const notice = await subAgents.settleTask(
      createConditionalObject({ task: settled, settledAt })
        .addOptional(
          notifies
            ? {
                notice: {
                  messageId: options.createId("message"),
                  projectId: agent.projectId,
                  sender: { kind: "subagent" as const, id: agent.agentId },
                  recipient: requester,
                  kind: "completion" as const,
                  content: completionNoticeContent(settled, resultText),
                  sensitivity: "normal" as const,
                  status: "accepted" as const,
                  createdAt: settledAt,
                },
              }
            : undefined,
        )
        .finish(),
    );
    resolveWaiters(settled);
    publish({ type: "changed", agentId: task.agentId, taskId });
    return Object.freeze(
      createConditionalObject({ task: settled })
        .addOptional(notice ? { notice } : undefined)
        .finish(),
    );
  };
  const schedule = (agentId: string, taskId: string, goesOn = false): void => {
    if (closing || running.has(taskId)) return;
    const execution = (async () => {
      // Queue outside the agent's serial tail so messages and cancellation still reach a queued task.
      await acquireSlot();
      let start;
      try {
        start = await serializeAgent(agentId, async () => {
          if (closing) return undefined;
          const startedAt = now();
          const claimed = goesOn
            ? await options.workspace.operational.subAgents.getTask(taskId)
            : await options.workspace.operational.subAgents.claimTask(taskId, startedAt);
          if (!claimed || isTerminal(claimed)) return undefined;
          let agent = await options.workspace.operational.subAgents.get(agentId);
          if (!agent || agent.status === "closed" || agent.status === "suspended") {
            await settleTask(claimed, {
              status: "interrupted",
              error: "Subagent became unavailable before task start",
            });
            return undefined;
          }
          agent = await updateAgentStatus(agent, "running", startedAt);
          const allMessages = await options.workspace.operational.subAgents.listMessages(agentId);
          // A follow-up task's trigger may be a message first addressed to an earlier task.
          const own = allMessages.filter(
            (message) =>
              sameAddress(message.recipient, { kind: "subagent", id: agentId }) &&
              (message.taskId === taskId || message.messageId === claimed.triggerMessageId),
          );
          // What a task that goes on was given before is in its timeline. The rest reaches it as it runs.
          const given = new Set(
            goesOn
              ? (await options.workspace.operational.subAgents.listTimeline(taskId)).map(
                  ({ entryId }) => entryId,
                )
              : [],
          );
          const messages =
            given.size === 0 ? own : allMessages.filter(({ messageId }) => given.has(messageId));
          const waiting = goesOn
            ? allMessages.filter(
                (message) =>
                  message.status === "accepted" &&
                  message.recipient.id === agentId &&
                  !messages.includes(message),
              )
            : [];
          for (const message of messages) {
            if (message.status !== "accepted") continue;
            await options.workspace.operational.subAgents.putMessage({
              ...message,
              status: "claimed",
              claimedAt: startedAt,
            });
          }
          publish({ type: "changed", agentId, taskId });
          return { agent, claimed, messages, waiting };
        });
      } catch (cause) {
        releaseSlot();
        throw cause;
      }
      if (!start) {
        releaseSlot();
        return;
      }
      const { agent, claimed, messages, waiting } = start;
      started.set(taskId, agentId);
      const slot: ActorSlot = { holding: true, finished: false, joins: 0, reacquiring: undefined };
      actorSlots.set(agentId, slot);
      let notice: AgentMailboxMessageRecord | undefined;
      try {
        const result = await options.taskExecution.run({
          agent,
          task: claimed,
          messages,
          goesOn,
          emit: (event) => {
            publish({ type: "live", agentId, taskId, event });
            if (event.type !== "status" || event.status !== "started") return;
            const late = waiting.splice(0);
            trackDelivery(
              (async () => {
                for (const message of late) await deliverToRunningTask(agent, claimed, message);
              })(),
            );
          },
        });
        const persisted = await options.persistResult({ agent, task: claimed, text: result.text });
        ({ notice } = await settleTask(
          claimed,
          createConditionalObject({
            status: "completed" as const,
            resultArtifactId: persisted.artifactId,
            resultPreview: persisted.preview,
          })
            .addOptional(result.usage ? { usage: result.usage } : undefined)
            .finish(),
          result.text,
        ));
      } catch (cause) {
        if (goOnLater) return;
        const error = cause instanceof Error ? cause.message : String(cause);
        ({ notice } = await settleTask(claimed, {
          status: isAgentRunNotResumable(cause)
            ? "interrupted"
            : error === "Subagent task was cancelled"
              ? "cancelled"
              : "failed",
          error,
        }));
      } finally {
        if (actorSlots.get(agentId) === slot) actorSlots.delete(agentId);
        slot.finished = true;
        if (slot.holding) {
          slot.holding = false;
          releaseSlot();
        }
        const currentAgent = await options.workspace.operational.subAgents.get(agentId);
        if (!goOnLater && currentAgent?.status === "running")
          await updateAgentStatus(currentAgent, closing ? "suspended" : "idle", now());
      }
      // Notify only after the actor is idle again, so the requester can immediately follow up.
      if (notice) deliverAccepted(notice);
      for (const { messageId } of waiting.splice(0))
        trackDelivery(redeliverAfterTask(agentId, taskId, messageId, "accepted"));
    })()
      .catch(async (cause: unknown) => {
        if (goOnLater) return;
        await settleTask(
          { taskId },
          { status: "failed", error: cause instanceof Error ? cause.message : String(cause) },
        );
        const agent = await options.workspace.operational.subAgents.get(agentId);
        if (agent?.status === "running" || agent?.status === "starting")
          await updateAgentStatus(agent, closing ? "suspended" : "idle", now());
      })
      .finally(() => {
        running.delete(taskId);
        started.delete(taskId);
      });
    running.set(taskId, execution);
    void execution;
  };
  const trackDelivery = (operation: Promise<void>): void => {
    deliveries.add(operation);
    const done = (): void => void deliveries.delete(operation);
    void operation.then(done, done);
  };

  const spawn: SubAgentSupervisor["spawn"] = async (request) => {
    if (closing) throw new Error("Subagent supervisor is shutting down");
    await options.workspace.operational.subAgents.admit(request);
    publish({ type: "changed", agentId: request.agent.agentId, taskId: request.task.taskId });
    schedule(request.agent.agentId, request.task.taskId);
    return Object.freeze(
      createConditionalObject({
        agentId: request.agent.agentId,
        taskId: request.task.taskId,
        status: "accepted" as const,
      })
        .addOptional(request.agent.name ? { name: request.agent.name } : undefined)
        .finish(),
    );
  };

  const senderNames = async (
    messages: readonly AgentMailboxMessageRecord[],
  ): Promise<ReadonlyMap<string, string>> => {
    const names = new Map<string, string>();
    for (const message of messages) {
      if (message.sender.kind !== "subagent" || names.has(message.sender.id)) continue;
      const sender = await options.workspace.operational.subAgents.get(message.sender.id);
      if (sender?.name) names.set(message.sender.id, sender.name);
    }
    return names;
  };
  const reminderText = (
    messages: readonly AgentMailboxMessageRecord[],
    names: ReadonlyMap<string, string>,
  ): string =>
    renderCollaborationReminder(
      messages.map((message) =>
        createConditionalObject({
          sender: message.sender,
          kind: message.kind,
          content: message.content,
        } as const)
          .addOptional(
            message.sender.kind === "subagent" && names.has(message.sender.id)
              ? { senderName: names.get(message.sender.id) }
              : undefined,
          )
          .finish(),
      ),
    );
  const publishMessage = (message: AgentMailboxMessageRecord, status: "accepted" | "delivered"): void =>
    publish({
      type: "message",
      agentId: message.sender.kind === "subagent" ? message.sender.id : message.recipient.id,
      messageId: message.messageId,
      recipient: message.recipient,
      kind: message.kind,
      status,
    });

  /** Claim every accepted foreground message for one recipient session, oldest first. */
  const claimForeground = async (sessionId: string): Promise<ForegroundReminder | undefined> => {
    const accepted = await options.workspace.operational.subAgents.listAcceptedMessagesForRecipient({
      kind: "foreground",
      id: sessionId,
    });
    const claimedAt = now();
    const claimed: AgentMailboxMessageRecord[] = [];
    for (const message of accepted) {
      const current = await options.workspace.operational.subAgents.getMessage(message.messageId);
      if (!current || current.status !== "accepted") continue;
      const next = Object.freeze({ ...current, status: "claimed" as const, claimedAt });
      await options.workspace.operational.subAgents.putMessage(next);
      claimed.push(next);
    }
    if (claimed.length === 0) return undefined;
    const names = await senderNames(claimed);
    return Object.freeze({
      sessionId,
      messages: Object.freeze(claimed),
      text: reminderText(claimed, names),
      render: (messages: readonly AgentMailboxMessageRecord[]) => reminderText(messages, names),
    });
  };
  const releaseForeground = async (reminder: ForegroundReminder): Promise<void> => {
    for (const message of reminder.messages) {
      const current = await options.workspace.operational.subAgents.getMessage(message.messageId);
      if (current?.status !== "claimed") continue;
      const { claimedAt: _claimedAt, ...accepted } = current;
      void _claimedAt;
      await options.workspace.operational.subAgents.putMessage({ ...accepted, status: "accepted" });
    }
  };
  const failForeground = async (reminder: ForegroundReminder, failure: string): Promise<void> => {
    for (const message of reminder.messages) {
      const current = await options.workspace.operational.subAgents.getMessage(message.messageId);
      if (current?.status !== "claimed") continue;
      await options.workspace.operational.subAgents.putMessage({
        ...current,
        status: "failed",
        failedAt: now(),
        failure,
      });
    }
  };

  const deliverPendingForeground: SubAgentSupervisor["deliverPendingForeground"] = async (sessionId) =>
    await serializeAgent(`foreground:${sessionId}`, async () => {
      const reminder = await claimForeground(sessionId);
      if (!reminder) return 0;
      let delivered: "delivered" | "pending" | undefined;
      try {
        delivered = await options.deliverForeground?.(reminder);
      } catch (cause) {
        await failForeground(
          reminder,
          `Foreground delivery outcome is unknown: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        throw cause;
      }
      if (delivered !== "delivered") {
        await releaseForeground(reminder);
        return 0;
      }
      for (const message of reminder.messages) publishMessage(message, "delivered");
      return reminder.messages.length;
    });

  const claimForegroundReminder: SubAgentSupervisor["claimForegroundReminder"] = async (sessionId) =>
    await serializeAgent(`foreground:${sessionId}`, async () => await claimForeground(sessionId));

  const settleForegroundReminder: SubAgentSupervisor["settleForegroundReminder"] = async (
    reminder,
    outcome,
  ) =>
    await serializeAgent(`foreground:${reminder.sessionId}`, async () => {
      if (outcome === "released") {
        await releaseForeground(reminder);
        return;
      }
      const deliveredAt = now();
      for (const message of reminder.messages) {
        const current = await options.workspace.operational.subAgents.getMessage(message.messageId);
        if (current?.status !== "claimed") continue;
        await options.workspace.operational.subAgents.putMessage({
          ...current,
          status: "delivered",
          deliveredAt,
        });
        publishMessage(current, "delivered");
      }
    });

  const failUndelivered = async (messageId: string, failure: string): Promise<void> => {
    if (goOnLater) return;
    const current = await options.workspace.operational.subAgents.getMessage(messageId);
    if (current?.status === "claimed" || current?.status === "accepted")
      await options.workspace.operational.subAgents.putMessage({
        ...current,
        status: "failed",
        failedAt: now(),
        failure,
      });
  };
  /**
   * Steer a claimed message into a running task. When the task settles before consuming it, the
   * message moves to the agent's next task instead of being lost.
   */
  const deliverToRunningTask = async (
    agent: SubAgentRecord,
    task: SubAgentTaskRecord,
    accepted: AgentMailboxMessageRecord,
  ): Promise<void> => {
    const message = Object.freeze({ ...accepted, status: "claimed" as const, claimedAt: now() });
    await options.workspace.operational.subAgents.putMessage(message);
    const text = renderSubAgentMailboxText(message, (await senderNames([message])).get(message.sender.id));
    // Completion notices never preempt proposed tool calls; actor messages steer the child.
    const delivery =
      message.kind === "completion"
        ? options.taskExecution.remind(task.taskId, text)
        : options.taskExecution.steer(task.taskId, text);
    trackDelivery(
      delivery
        // A task that ends before consuming the message, or rejects it while ending, hands it on.
        .catch(() => undefined)
        .then(async (receipt) => {
          if (receipt?.status !== "consumed") {
            await redeliverAfterTask(agent.agentId, task.taskId, message.messageId, "claimed");
            return;
          }
          await options.persistDeliveredMessage({
            agent,
            task,
            message,
            timelineSequence: receipt.timelineSequence,
            consumedAt: receipt.consumedAt,
          });
          const current = await options.workspace.operational.subAgents.getMessage(message.messageId);
          if (current?.status === "claimed")
            await options.workspace.operational.subAgents.putMessage({
              ...current,
              status: "delivered",
              deliveredAt: receipt.consumedAt,
            });
        })
        .catch(async (cause: unknown) => {
          await failUndelivered(message.messageId, cause instanceof Error ? cause.message : String(cause));
        }),
    );
  };
  /** Once a task that missed a message has settled, give the message to the agent's next task. */
  const redeliverAfterTask = async (
    agentId: string,
    taskId: string,
    messageId: string,
    held: "accepted" | "claimed",
  ): Promise<void> => {
    await running.get(taskId);
    await handOn(agentId, messageId, held);
  };
  /** Gives a message to the agent's running task, or starts a task with it. */
  const handOn = async (agentId: string, messageId: string, held: "accepted" | "claimed"): Promise<void> => {
    await serializeAgent(agentId, async () => {
      const current = await options.workspace.operational.subAgents.getMessage(messageId);
      // Another task may have taken it meanwhile.
      if (current?.status !== held) return;
      const agent = await options.workspace.operational.subAgents.get(agentId);
      if (closing || !agent || agent.status === "closed" || agent.status === "suspended") {
        await failUndelivered(messageId, "The recipient became unavailable before it consumed this message");
        return;
      }
      const tasks = await options.workspace.operational.subAgents.listTasks(agentId);
      const active = tasks.find((task) => task.status === "pending" || task.status === "running");
      if (active?.status === "running") {
        await deliverToRunningTask(agent, active, current);
        return;
      }
      // A pending task gathers what was sent to it when it starts.
      if (active && current.taskId === active.taskId) return;
      if (held === "accepted")
        await options.workspace.operational.subAgents.putMessage({
          ...current,
          status: "claimed",
          claimedAt: now(),
        });
      if (active) {
        // A pending task has already gathered its input; follow up once it settles.
        if (running.has(active.taskId))
          trackDelivery(redeliverAfterTask(agentId, active.taskId, messageId, "claimed"));
        else await failUndelivered(messageId, "The recipient has an unscheduled pending task");
        return;
      }
      const task: SubAgentTaskRecord = Object.freeze({
        taskId: options.createId("task"),
        agentId,
        triggerMessageId: messageId,
        status: "pending",
        createdAt: now(),
      });
      await options.workspace.operational.subAgents.admitMissedMessageTask({ messageId, task });
      publish({ type: "changed", agentId, taskId: task.taskId });
      schedule(agentId, task.taskId);
    });
  };
  /** Brings a stored message to its recipient. One that cannot take it now keeps it waiting. */
  const deliverAccepted = (message: AgentMailboxMessageRecord): void => {
    publishMessage(message, "accepted");
    const { recipient, messageId } = message;
    trackDelivery(
      recipient.kind === "foreground"
        ? deliverPendingForeground(recipient.id).then(
            () => undefined,
            () => undefined,
          )
        : handOn(recipient.id, messageId, "accepted").catch(
            async (cause: unknown) =>
              await failUndelivered(messageId, cause instanceof Error ? cause.message : String(cause)),
          ),
    );
  };

  const send: SubAgentSupervisor["send"] = async (request) => {
    if (closing) throw new Error("Subagent supervisor is shutting down");
    if (!request.content.trim()) throw new Error("Agent message must not be empty");
    const messageId = options.createId("message");
    if (request.recipient.kind === "foreground") {
      const message = await options.workspace.operational.subAgents.appendMessage({
        messageId,
        projectId: request.projectId,
        sender: request.sender,
        recipient: request.recipient,
        kind: "message",
        content: request.content,
        sensitivity: request.sensitivity ?? "normal",
        status: "accepted",
        createdAt: now(),
      });
      deliverAccepted(message);
      return Object.freeze({ messageId, status: "accepted" as const });
    }
    return await serializeAgent(request.recipient.id, async () => {
      const agent = await options.workspace.operational.subAgents.get(request.recipient.id);
      if (!agent || agent.projectId !== request.projectId || agent.status === "closed")
        throw new Error(`Subagent ${request.recipient.id} is unavailable`);
      const tasks = await options.workspace.operational.subAgents.listTasks(agent.agentId);
      const active = tasks.find((task) => task.status === "pending" || task.status === "running");
      if (active) {
        const message = await options.workspace.operational.subAgents.appendMessage({
          messageId,
          projectId: request.projectId,
          sender: request.sender,
          recipient: request.recipient,
          kind: "message",
          content: request.content,
          sensitivity: request.sensitivity ?? "normal",
          status: "accepted",
          taskId: active.taskId,
          createdAt: now(),
        });
        publishMessage(message, "accepted");
        const currentTask = await options.workspace.operational.subAgents.getTask(active.taskId);
        if (currentTask?.status === "running") await deliverToRunningTask(agent, currentTask, message);
        // It settled just now, so the message starts the next one.
        else if (currentTask?.status !== "pending")
          trackDelivery(redeliverAfterTask(agent.agentId, active.taskId, messageId, "accepted"));
        return Object.freeze({ messageId, taskId: active.taskId, status: "accepted" as const });
      }
      if (agent.status !== "idle") throw new Error(`Subagent ${agent.agentId} cannot accept new work`);
      const taskId = options.createId("task");
      const createdAt = now();
      const task: SubAgentTaskRecord = Object.freeze({
        taskId,
        agentId: agent.agentId,
        triggerMessageId: messageId,
        status: "pending",
        createdAt,
      });
      const message = Object.freeze({
        messageId,
        projectId: request.projectId,
        sender: request.sender,
        recipient: request.recipient,
        kind: "message",
        content: request.content,
        sensitivity: request.sensitivity ?? "normal",
        status: "accepted" as const,
        taskId,
        createdAt,
      });
      await options.workspace.operational.subAgents.admitMessageTask({ message, task });
      publish({
        type: "message",
        agentId: agent.agentId,
        messageId,
        recipient: request.recipient,
        kind: "message",
        status: "accepted",
      });
      publish({ type: "changed", agentId: agent.agentId, taskId });
      schedule(agent.agentId, taskId);
      return Object.freeze({ messageId, taskId, status: "accepted" as const });
    });
  };
  /** A task of another project's agent is not there for this one. */
  const projectTask = async (projectId: string, taskId: string): Promise<SubAgentTaskRecord> => {
    const task = await options.workspace.operational.subAgents.getTask(taskId);
    const agent = task && (await options.workspace.operational.subAgents.get(task.agentId));
    if (!task || agent?.projectId !== projectId) throw new Error(`Subagent task ${taskId} does not exist`);
    return task;
  };

  const wait: SubAgentSupervisor["wait"] = async (projectId, taskId, signal, timeoutMs, waiter) => {
    const current = await projectTask(projectId, taskId);
    if (isTerminal(current)) return taskResult(current);
    const reclaimSlot = yieldSlotWhileJoining(waiter);
    const joined = new Promise<SubAgentTaskResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const listenersForTask = waiters.get(taskId) ?? new Set();
      const entry: TaskWaiter = createConditionalObject({
        resolve: (result: SubAgentTaskResult): void => {
          cleanup();
          resolve(result);
        },
      })
        .addOptional(waiter ? { actor: waiter } : undefined)
        .finish();
      const settle = entry.resolve;
      const abort = (): void => {
        cleanup();
        reject(new Error("Subagent wait was cancelled; the task is still running"));
      };
      const cleanup = (): void => {
        listenersForTask.delete(entry);
        if (listenersForTask.size === 0) waiters.delete(taskId);
        signal?.removeEventListener("abort", abort);
        if (timer) clearTimeout(timer);
      };
      listenersForTask.add(entry);
      waiters.set(taskId, listenersForTask);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      if (timeoutMs !== undefined)
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Timed out waiting for subagent task ${taskId}; the task is still running`));
        }, timeoutMs);
      void options.workspace.operational.subAgents.getTask(taskId).then((latest) => {
        if (latest && isTerminal(latest)) settle(taskResult(latest));
      }, reject);
    });
    let result: SubAgentTaskResult;
    try {
      result = await joined;
    } catch (cause) {
      // A cancelled actor is stopping, so it does not wait for a slot. A timed-out actor keeps running,
      // so it resumes only once it holds a slot again and the concurrency cap stays exact.
      if (signal?.aborted) void reclaimSlot();
      else await reclaimSlot();
      throw cause;
    }
    await reclaimSlot();
    return result;
  };

  const cancel: SubAgentSupervisor["cancel"] = async (projectId, taskId, reason) => {
    const task = await projectTask(projectId, taskId);
    if (isTerminal(task)) return taskResult(task);
    // First, so that a process that ends now does not go on with what was stopped.
    const settled = await settleTask(task, {
      status: "cancelled",
      error: reason?.trim() || "Subagent task was cancelled",
    });
    try {
      await options.taskExecution.cancel(taskId);
    } finally {
      // A task cancelled while queued leaves its agent still `starting`.
      const agent = await options.workspace.operational.subAgents.get(task.agentId);
      if (agent && (agent.status === "running" || agent.status === "starting"))
        await updateAgentStatus(agent, "idle", now());
    }
    return taskResult(settled.task);
  };

  const close: SubAgentSupervisor["close"] = async (projectId, agentId, reason) => {
    await serializeAgent(agentId, async () => {
      const agent = await options.workspace.operational.subAgents.get(agentId);
      if (!agent || agent.projectId !== projectId) throw new Error(`Subagent ${agentId} is unavailable`);
      if (agent.status === "closed") return;
      const active = (await options.workspace.operational.subAgents.listTasks(agentId)).find(
        (task) => task.status === "pending" || task.status === "running",
      );
      if (active) await cancel(projectId, active.taskId, reason ?? "Subagent was closed");
      const current = (await options.workspace.operational.subAgents.get(agentId)) ?? agent;
      await updateAgentStatus(current, "closed", now(), now());
    });
  };

  const list: SubAgentSupervisor["list"] = async (projectId) => {
    const agents = await options.workspace.operational.subAgents.listForProject(projectId);
    return Object.freeze(
      await Promise.all(
        agents.map(async (agent): Promise<SubAgentSummary> => {
          const tasks = await options.workspace.operational.subAgents.listTasks(agent.agentId);
          const latest = tasks.at(-1);
          const active = tasks.find((task) => task.status === "pending" || task.status === "running");
          return Object.freeze(
            createConditionalObject({
              agentId: agent.agentId,
              childSessionId: agent.childSessionId,
              projectId: agent.projectId,
              originSessionId: agent.originSessionId,
              status: agent.status,
              route: Object.freeze({ ...agent.frozenPlan.route }),
              thinkingLevel: agent.frozenPlan.thinkingLevel,
              createdAt: agent.createdAt,
              updatedAt: agent.updatedAt,
            } as const)
              .addOptional(agent.parentAgentId ? { parentAgentId: agent.parentAgentId } : undefined)
              .addOptional(agent.name ? { name: agent.name } : undefined)
              .addOptional(active ? { activeTaskId: active.taskId } : undefined)
              .addOptional(
                latest ? { latestTaskId: latest.taskId, latestTaskStatus: latest.status } : undefined,
              )
              .addOptional(
                latest
                  ? { latestActivity: latest.completedAt ?? latest.startedAt ?? latest.createdAt }
                  : undefined,
              )
              .finish(),
          );
        }),
      ),
    );
  };

  const inspect: SubAgentSupervisor["inspect"] = async (projectId, agentId, taskId) => {
    const agent = await options.workspace.operational.subAgents.get(agentId);
    if (!agent || agent.projectId !== projectId) throw new Error(`Subagent ${agentId} is unavailable`);
    const summaries = await list(projectId);
    const summary = summaries.find((candidate) => candidate.agentId === agentId);
    if (!summary) throw new Error(`Subagent ${agentId} is unavailable`);
    const tasks = await options.workspace.operational.subAgents.listTasks(agentId);
    if (taskId && !tasks.some((task) => task.taskId === taskId))
      throw new Error(`Task ${taskId} does not belong to subagent ${agentId}`);
    const messages = await options.workspace.operational.subAgents.listMessages(agentId);
    const artifact = await options.transcriptArtifact?.(agent, taskId);
    return Object.freeze(
      createConditionalObject({
        ...summary,
        systemPrompt: agent.frozenPlan.renderedSystemPrompt,
        tools: Object.freeze(agent.frozenPlan.frozenTools.map((tool) => tool.name)),
        tasks: Object.freeze(tasks.map(taskResult)),
        recentMessages: Object.freeze(
          messages.slice(-50).map((message) =>
            Object.freeze({
              messageId: message.messageId,
              sender: Object.freeze({ ...message.sender }),
              recipient: Object.freeze({ ...message.recipient }),
              kind: message.kind,
              content: message.content,
              status: message.status,
              createdAt: message.createdAt,
            }),
          ),
        ),
      } as const)
        .addOptional(artifact ? { transcriptArtifact: artifact } : undefined)
        .finish(),
    );
  };

  const transcript: SubAgentSupervisor["transcript"] = async (projectId, agentId, taskId) => {
    const agent = await options.workspace.operational.subAgents.get(agentId);
    if (!agent || agent.projectId !== projectId) throw new Error(`Subagent ${agentId} is unavailable`);
    return await options.transcript(agent, taskId);
  };

  const resume: SubAgentSupervisor["resume"] = async () => {
    if (closing) return;
    const { subAgents } = options.workspace.operational;
    const unfinished = await subAgents.listUnfinishedTasks();
    for (const { agentId, taskId, status } of unfinished) schedule(agentId, taskId, status === "running");
    // A task that goes on takes its agent's messages itself once it runs.
    const goingOn = new Set(
      unfinished.flatMap(({ agentId, status }) => (status === "running" ? [agentId] : [])),
    );
    const foreground = new Map<string, AgentMailboxMessageRecord>();
    for (const message of await subAgents.listWaitingMessages()) {
      const { kind, id } = message.recipient;
      // One delivery takes everything that waits for a session.
      if (kind === "foreground") foreground.set(id, message);
      else if (!goingOn.has(id)) deliverAccepted(message);
    }
    for (const message of foreground.values()) deliverAccepted(message);
  };

  const shutdown: SubAgentSupervisor["shutdown"] = async ({ tasksGoOn }) => {
    if (closing) return;
    closing = true;
    goOnLater = tasksGoOn;
    try {
      // Queued tasks wake, see the shutdown, and end without starting.
      for (const grant of slotQueue.splice(0)) {
        occupiedSlots += 1;
        grant();
      }
      const agents = await Promise.all(
        [...running.keys()].map(async (taskId) => {
          const task = await options.workspace.operational.subAgents.getTask(taskId);
          if (task) await options.taskExecution.cancel(taskId).catch(() => undefined);
          return task;
        }),
      );
      await Promise.allSettled(running.values());
      await Promise.allSettled(deliveries);
      if (goOnLater) return;
      const interruptedAt = now();
      for (const task of agents) {
        if (!task) continue;
        const current = await options.workspace.operational.subAgents.getTask(task.taskId);
        if (current && !isTerminal(current))
          await settleTask(current, {
            status: "interrupted",
            error: "Primary process shut down before task settled",
          });
        const agent = await options.workspace.operational.subAgents.get(task.agentId);
        if (agent && agent.status !== "closed" && agent.status !== "suspended")
          await updateAgentStatus(agent, "suspended", interruptedAt);
      }
    } finally {
      events.end("closed");
    }
  };

  return Object.freeze({
    spawn,
    send,
    wait,
    cancel,
    close,
    list,
    inspect,
    transcript,
    deliverPendingForeground,
    claimForegroundReminder,
    settleForegroundReminder,
    read: async (projectId: string) => {
      // Read before the rows, so a change made meanwhile is repeated rather than lost.
      const sequence = events.latest();
      return Object.freeze({ sequence, agents: await list(projectId) });
    },
    follow: events.follow,
    resume,
    startedTasks: () => Array.from(started, ([taskId, agentId]) => ({ taskId, agentId })),
    isAwaited: (taskId: string) => waiters.has(taskId),
    shutdown,
  });
}
