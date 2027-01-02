import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ActionApprovalRequest,
  type ClientRequest,
  type NoesisClientPort,
  SURFACE_ENVIRONMENT,
  SURFACE_UNUSABLE_EXIT_CODE,
  type SurfaceFrame,
  type SurfaceOutbound,
  type SurfaceSummary,
} from "@noesis/protocol";
import {
  type NoesisWorkspaceStore,
  type SurfaceItemRecord,
  type SurfaceMessageRecord,
  surfaceApprovalId,
  surfaceReplyId,
} from "@noesis/workspace";
import { childEnvironment } from "@noesis/tools";
import { createIntegrations, type IntegrationSurface, type SurfaceDefinition } from "./integrations.ts";
import { setSurfacesNotify } from "@noesis/config";
import { createLiveConfig } from "./live-config.ts";
import { createSecrets } from "./secrets.ts";

/*
 * A surface is a program that an installed global integration brings with `surface.json`. The server
 * runs it, and it reaches the user somewhere else, such as a chat. It is an ordinary client. This is all
 * that the core does for surfaces, and none of it knows a platform:
 *
 *   - it starts the programs and starts them again when they end,
 *   - it keeps the one queue of messages for their owners, and
 *   - it takes what an owner wrote there as the user's message in the session it belongs to.
 */

/** How often it is checked which programs should run. */
const CHECK_MS = 2_000;
/** The pause before a program that ended starts again. It doubles each time, up to the longest. */
const RESTART_MS = 1_000;
const LONGEST_PAUSE_MS = 5 * 60_000;
/** A program that ran this long counts as working, so its next pause is short again. */
const STEADY_MS = 60_000;
/** Whether a program can be given a process group of its own, which a signal then reaches whole. */
const OWN_GROUP = process.platform !== "win32";
/** How long a program may take to end when it is told to, before it is killed. */
const STOP_WAIT_MS = 3_000;
const STOP_POLL_MS = 50;
/** How long `surfaces.send` waits for the surface to say what became of the message. */
const SEND_WAIT_MS = 5_000;
/** An action that takes more than this to show in full is decided in the terminal. */
const APPROVAL_CHARACTERS = 3_000;
const MAX_FOLDER_ENTRIES = 5_000;

export const surfaceLogPath = (home: string, name: string): string =>
  join(home, "logs", `surface-${name}.log`);

/**
 * One line for the model of a turn that a message from a surface started. It is part of the system
 * prompt of that turn, so it cannot be taken for the user's own words.
 */
export const surfaceTurnPrompt = (surface: string): string =>
  `# This message came from a surface\n\nThe user wrote the message below on the surface \`${surface}\`, away from the terminal. Only your final answer of this turn is shown to them there, and nothing in between. A form, a secret, or a sign-in cannot be answered there.`;

/** What the owner reads about an action that waits. Without `requestId` it does not fit and has no choices. */
export function approvalMessage(
  action: ActionApprovalRequest,
  requestId: string,
  sessionTitle: string | undefined,
): { readonly text: string; readonly requestId?: string } {
  const text = [
    "An action waits for your approval.",
    `Tool: ${action.tool}`,
    `Reason: ${action.reason}`,
    `Working directory: ${action.workingDirectory}`,
    ...(action.subAgentId === undefined ? [] : [`Subagent: ${action.subAgentId}`]),
    "Arguments:",
    JSON.stringify(action.arguments, null, 2),
    ...(action.program ? [`Program ${action.program.revisionId}:`, action.program.source] : []),
  ].join("\n");
  if (text.length <= APPROVAL_CHARACTERS) return { text, requestId };
  return {
    text: `An action waits for your approval: ${action.tool}. ${action.reason}\nIt is too long to show here in full. Decide it in the terminal${sessionTitle === undefined ? "" : `, in the session "${sessionTitle}"`}.`,
  };
}

export type SurfaceSendResult =
  | { readonly status: "delivered" }
  | { readonly status: "queued"; readonly detail: string }
  | { readonly status: "failed"; readonly reason: string };

export interface SurfacesOptions {
  readonly home: string;
  /** What a command to copy adds so that it reaches this home. */
  readonly homeOption: string;
  readonly records: NoesisWorkspaceStore["operational"]["surfaces"];
  readonly inbox: Pick<NoesisWorkspaceStore["operational"]["userIntents"], "enqueue">;
  /** The socket of the server, once this process is one. No program is started without a server. */
  readonly socket: () => string | undefined;
  readonly checkMs?: number | undefined;
  /** A session that a client can open, by its title. Undefined for one that is gone. */
  readonly sessionTitle: (sessionId: string) => Promise<string | undefined>;
  /** A new session in the home's own workspace. */
  readonly createSession: (title: string) => Promise<string>;
  /** Hands an inbox item that is already stored to its session, which starts its turn when it can. */
  readonly submit: (sessionId: string, intentId: string, text: string) => Promise<void>;
  readonly turnStatus: (
    turnId: string,
  ) => Promise<"running" | "completed" | "aborted" | "failed" | undefined>;
  /** The last thing the agent said in a turn. */
  readonly answerOf: (sessionId: string, turnId: string) => Promise<string | undefined>;
  /** The inbox item that started a turn, and whether a person or a client sent it. */
  readonly startOf: (
    sessionId: string,
    turnId: string,
  ) => Promise<{ readonly intentId?: string | undefined; readonly attended: boolean }>;
}

interface Supervised {
  /** What it was started from. It is started anew only when this changes. */
  readonly fingerprint: string;
  state: SurfaceSummary["state"];
  problem: string | null;
  child?: ChildProcess;
  /** How often it ended without having worked for a while. */
  failures: number;
  retryAt?: number;
  /** Set while what a program left behind when it ended by itself is being stopped. */
  stopping?: Promise<void>;
}

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
const digestOf = (parts: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** The files of a folder with their sizes and times, so that a change to any of them is seen. */
async function folderState(directory: string): Promise<readonly string[]> {
  const entries = (await readdir(directory, { recursive: true }).catch(() => []))
    .filter((path) => !path.split(/[\\/]/u).some((part) => part === "node_modules" || part === ".git"))
    .toSorted()
    .slice(0, MAX_FOLDER_ENTRIES);
  return await Promise.all(
    entries.map(async (path) => {
      const entry = await stat(join(directory, path)).catch(() => undefined);
      return `${path}:${String(entry?.size)}:${String(entry?.mtimeMs)}`;
    }),
  );
}

export function createSurfaces(options: SurfacesOptions) {
  const { home, records } = options;
  const integrations = createIntegrations({ home });
  const secrets = createSecrets(home);
  const readConfig = createLiveConfig(home);
  const timestamp = (): string => new Date().toISOString();
  const ownerCommand = (surface: string): string =>
    `\`noesis surfaces owner ${surface} ID${options.homeOption}\``;

  // ── The programs ──────────────────────────────────────────────────────────────────────────────

  const supervised = new Map<string, Supervised>();
  let stopped = false;
  const note = async (name: string, line: string): Promise<void> => {
    await appendFile(surfaceLogPath(home, name), `${timestamp()} [noesis] ${line}\n`).catch(() => undefined);
  };
  /**
   * Signals the program and what it started. It runs in a process group of its own where there are
   * such groups, so a command that only launches the real program does not leave that one behind.
   */
  const signalAll = (child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void => {
    try {
      if (OWN_GROUP && child.pid !== undefined) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // The group is gone already.
    }
  };
  /** Whether the program and everything it started are gone. */
  const isGone = (child: ChildProcess): boolean => {
    if (!OWN_GROUP || child.pid === undefined) return child.exitCode !== null || child.signalCode !== null;
    try {
      process.kill(-child.pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  /**
   * Tells the program and what it started to end, and kills what is left after the wait. A worker may
   * outlive the command that launched it, so this goes by the group and not by the command alone.
   */
  const stopAll = async (child: ChildProcess): Promise<void> => {
    signalAll(child, "SIGTERM");
    for (const deadline = Date.now() + STOP_WAIT_MS; !isGone(child); await delay(STOP_POLL_MS))
      if (Date.now() >= deadline) {
        signalAll(child, "SIGKILL");
        break;
      }
    // A kill cannot be refused, so this only lets the system take the group away.
    for (const deadline = Date.now() + STOP_WAIT_MS; !isGone(child) && Date.now() < deadline;)
      await delay(STOP_POLL_MS);
  };
  const end = async (name: string, entry: Supervised): Promise<void> => {
    const { child } = entry;
    // Its end is then no reason to start it again.
    delete entry.child;
    // One that ended by itself may still have a worker that is being stopped.
    await entry.stopping;
    if (!child || isGone(child)) return;
    await stopAll(child);
    await note(name, "Stopped");
  };
  /** The values of the secrets that a surface names, or why it cannot start. */
  const readSecrets = async (
    definition: SurfaceDefinition,
  ): Promise<{ readonly values: Readonly<Record<string, string>>; readonly problem?: string }> => {
    const values: Record<string, string> = {};
    for (const [variable, name] of Object.entries(definition.secrets)) {
      try {
        // A key that could not be read is not asked for again on every check.
        const value = await secrets.read(name, true);
        if (value === undefined)
          return {
            values,
            problem: `The secret ${name} is not set. Set it with \`noesis secrets set ${name}${options.homeOption}\`.`,
          };
        values[variable] = value;
      } catch (error) {
        return { values, problem: `The secret ${name} cannot be read: ${errorMessage(error)}` };
      }
    }
    return { values };
  };
  const begin = async (
    surface: IntegrationSurface,
    definition: SurfaceDefinition,
    entry: Supervised,
    secretValues: Readonly<Record<string, string>>,
    socket: string,
  ): Promise<void> => {
    // What the program before left behind is gone first, so two never work side by side.
    await entry.stopping;
    delete entry.stopping;
    const logPath = surfaceLogPath(home, surface.name);
    await mkdir(join(home, "logs"), { recursive: true, mode: 0o700 });
    const log = await open(logPath, "a", 0o600);
    try {
      await chmod(logPath, 0o600);
      await note(surface.name, `Starting ${[definition.command, ...definition.args].join(" ")}`);
      const startedAt = Date.now();
      const child = spawn(definition.command, definition.args, {
        cwd: surface.directory,
        detached: OWN_GROUP,
        stdio: ["ignore", log.fd, log.fd],
        env: {
          // Nothing of Noesis's own, such as the key of its secrets, is for this program.
          ...childEnvironment(),
          ...secretValues,
          [SURFACE_ENVIRONMENT.socket]: socket,
          [SURFACE_ENVIRONMENT.name]: surface.name,
          [SURFACE_ENVIRONMENT.settings]: JSON.stringify(surface.settings),
        },
      });
      entry.child = child;
      entry.state = "running";
      entry.problem = null;
      delete entry.retryAt;
      const ended = (how: string, code?: number): void => {
        if (entry.child !== child) return;
        delete entry.child;
        // What it started must not go on beside the program that is started next.
        entry.stopping = stopAll(child);
        void note(surface.name, `Its program ${how}`);
        if (code === SURFACE_UNUSABLE_EXIT_CODE) {
          entry.state = "stopped";
          entry.problem = `Its program ended with the exit code ${String(code)}, which says that it cannot work as it is installed. It starts again when its files, its settings, its secrets, or its owner change. See ${logPath}.`;
          return;
        }
        if (Date.now() - startedAt > STEADY_MS) entry.failures = 0;
        const pause = Math.min(RESTART_MS * 2 ** entry.failures, LONGEST_PAUSE_MS);
        entry.failures += 1;
        entry.state = "waiting";
        entry.retryAt = Date.now() + pause;
        entry.problem = `Its program ${how}. It starts again after ${String(Math.ceil(pause / 1_000))} seconds. See ${logPath}.`;
      };
      child.once("error", (error) => ended(`could not be started: ${error.message}`));
      child.once("exit", (code, signal) =>
        ended(
          code === null ? `was ended by ${String(signal)}` : `ended with the exit code ${String(code)}`,
          code ?? undefined,
        ),
      );
    } finally {
      await log.close();
    }
  };
  /** A start that failed before there was a program, such as over its log file, is tried again. */
  const tryBegin = async (...[surface, definition, entry, values, socket]: Parameters<typeof begin>) => {
    try {
      await begin(surface, definition, entry, values, socket);
    } catch (error) {
      // The program runs, and only something after its start failed. Its own end starts it again.
      if (entry.child) return;
      const pause = Math.min(RESTART_MS * 2 ** entry.failures, LONGEST_PAUSE_MS);
      entry.failures += 1;
      entry.state = "waiting";
      entry.retryAt = Date.now() + pause;
      entry.problem = `Its program could not be started: ${errorMessage(error)}`;
    }
  };
  /** Starts, starts again, and stops programs until those run that should. */
  const reconcile = async (): Promise<void> => {
    const socket = options.socket();
    const wanted = stopped || socket === undefined ? [] : await integrations.surfaces();

    for (const [name, entry] of supervised)
      if (!wanted.some((surface) => surface.name === name)) {
        await end(name, entry);
        supervised.delete(name);
      }
    if (socket === undefined) return;
    for (const surface of wanted) {
      const { definition } = surface;
      const broken = "problem" in definition;
      // A `surface.json` with a mistake is shown with it and never started.
      const { values, problem } = broken
        ? { values: {}, problem: `Its surface.json has a mistake: ${definition.problem}` }
        : await readSecrets(definition);
      const fingerprint = digestOf([
        digestOf(await folderState(surface.directory)),
        JSON.stringify(surface.settings),
        // Only to see that a value changed. It is kept nowhere.
        problem ?? digestOf(Object.entries(values).flat()),
        JSON.stringify((await records.owner(surface.name)) ?? null),
      ]);
      const running = supervised.get(surface.name);
      if (running?.fingerprint === fingerprint) {
        if (!broken && running.state === "waiting" && Date.now() >= (running.retryAt ?? 0))
          await tryBegin(surface, definition, running, values, socket);
        continue;
      }
      if (running) await end(surface.name, running);
      const entry: Supervised = { fingerprint, state: "stopped", problem: problem ?? null, failures: 0 };
      supervised.set(surface.name, entry);
      if (!broken && problem === undefined) await tryBegin(surface, definition, entry, values, socket);
    }
  };
  let checking: Promise<void> = Promise.resolve();
  let checkWaits = false;
  /** Looks now at which programs should run. One check at a time, and at most one that waits. */
  const check = (): Promise<void> => {
    if (checkWaits) return checking;
    checkWaits = true;
    checking = checking.then(async () => {
      checkWaits = false;
      await reconcile().catch(() => undefined);
    });
    return checking;
  };
  let timer: NodeJS.Timeout | undefined;

  // ── The queue ─────────────────────────────────────────────────────────────────────────────────

  const followers = new Map<string, Set<(frame: SurfaceFrame) => void>>();
  const settlements = new Map<string, Set<() => void>>();
  const outbound = (message: SurfaceMessageRecord): SurfaceOutbound => ({
    messageId: message.messageId,
    sessionId: message.sessionId,
    text: message.text,
    createdAt: message.createdAt,
    ...(message.conversation !== undefined && { conversation: message.conversation }),
    ...(message.requestId !== undefined && { requestId: message.requestId }),
  });
  const tell = (surface: string, frame: SurfaceFrame): void => {
    for (const follower of Array.from(followers.get(surface) ?? [])) follower(frame);
  };
  const enqueue = async (
    message: Parameters<SurfacesOptions["records"]["enqueue"]>[0],
  ): Promise<SurfaceMessageRecord> => {
    const queued = await records.enqueue(message);
    // What was for no owner, or for the owner before, is stored as failed and never sent.
    if (queued.created && queued.message.status === "pending")
      tell(message.surface, { type: "message", message: outbound(queued.message) });
    return queued.message;
  };
  const follow: NoesisClientPort["followSurface"] = (surface, listener) => {
    let over = false;
    /** What came before the waiting messages were read. It goes out after them. */
    let early: SurfaceFrame[] | undefined = [];
    const sent = new Set<string>();
    const deliver = (frame: SurfaceFrame): void => {
      if (over) return;
      if (frame.type === "message") {
        if (sent.has(frame.message.messageId)) return;
        sent.add(frame.message.messageId);
      }
      try {
        listener(frame);
      } catch {
        // One follower that fails does not keep a message from the others.
      }
    };
    const follower = (frame: SurfaceFrame): void => {
      if (early) early.push(frame);
      else deliver(frame);
    };
    const all = followers.get(surface) ?? new Set();
    followers.set(surface, all);
    all.add(follower);
    void (async () => {
      const owner = await records.owner(surface);
      deliver({ type: "owner", owner: owner ?? null });
      if (owner !== undefined)
        for (const message of await records.waiting(surface))
          deliver({ type: "message", message: outbound(message) });
      const waited = early ?? [];
      early = undefined;
      for (const frame of waited) deliver(frame);
    })().catch(() => undefined);
    return () => {
      over = true;
      all.delete(follower);
      if (all.size === 0) followers.delete(surface);
    };
  };
  const settle: NoesisClientPort["settleSurfaceMessage"] = async (messageId, settlement) => {
    await records.settle({ messageId, result: settlement, at: timestamp() });
    for (const settled of Array.from(settlements.get(messageId) ?? [])) settled();
  };
  /** Waits until a message is settled, at most for the given time. */
  const settled = async (messageId: string, signal: AbortSignal): Promise<void> => {
    const waiting = Promise.withResolvers<void>();
    const done = (): void => waiting.resolve();
    const all = settlements.get(messageId) ?? new Set();
    settlements.set(messageId, all);
    all.add(done);
    const limit = AbortSignal.any([signal, AbortSignal.timeout(SEND_WAIT_MS)]);
    limit.addEventListener("abort", done, { once: true });
    try {
      // It may have been settled before this began to wait, and the wait may be over before it began.
      if (!limit.aborted && (await records.get(messageId))?.status === "pending") await waiting.promise;
    } finally {
      limit.removeEventListener("abort", done);
      all.delete(done);
      if (all.size === 0) settlements.delete(messageId);
    }
  };

  const list = async (): Promise<readonly SurfaceSummary[]> => {
    const serves = options.socket() !== undefined;
    return await Promise.all(
      (await integrations.surfaces()).map(async ({ name, definition }): Promise<SurfaceSummary> => {
        const running = supervised.get(name);
        return {
          name,
          description: "problem" in definition ? "" : definition.description,
          state: "problem" in definition ? "stopped" : (running?.state ?? (serves ? "waiting" : "stopped")),
          connected: (followers.get(name)?.size ?? 0) > 0,
          owner: (await records.owner(name)) ?? null,
          problem:
            running?.problem ??
            ("problem" in definition
              ? `Its surface.json has a mistake: ${definition.problem}`
              : serves
                ? null
                : "Surfaces run with the Noesis server, and this Noesis runs without one."),
        };
      }),
    );
  };
  const setOwner: NoesisClientPort["setSurfaceOwner"] = async (surface, owner) => {
    // An owner that is left over from a surface that was removed can still be taken away.
    if (owner !== null && !(await integrations.surfaces()).some(({ name }) => name === surface))
      throw new Error(`There is no surface named ${surface}. \`noesis surfaces\` lists them.`);
    if (!(await records.setOwner({ surface, owner, at: timestamp() }))) return;
    tell(surface, { type: "owner", owner });
    // Its old choices were for the owner before, so the program starts anew.
    await check();
  };

  // ── Messages in ───────────────────────────────────────────────────────────────────────────────

  /** One at a time for each conversation, so that its first two messages do not start two sessions. */
  const receiving = new Map<string, Promise<unknown>>();
  const receive: NoesisClientPort["receiveFromSurface"] = async (surface, message) => {
    const owner = await records.owner(surface);
    if (owner === undefined) return { status: "refused", reason: "no-owner" };
    if (message.sender !== owner) return { status: "refused", reason: "not-owner" };
    if (!message.text.trim()) throw new Error("A message needs text.");
    const { conversation } = message;
    const intentId = `surface:${digestOf([surface, conversation, message.messageId]).slice(0, 48)}`;
    const key = JSON.stringify([surface, conversation]);
    const take = async (): Promise<string> => {
      const earlier = await records.item(intentId);
      // The same message again. One that still waits is handed over once more, in case that was cut off.
      if (earlier) {
        if (earlier.waits) await options.submit(earlier.sessionId, intentId, message.text);
        return earlier.sessionId;
      }
      const found = await records.sessionFor({
        surface,
        conversation,
        ...(message.replyTo !== undefined && { replyTo: message.replyTo }),
      });
      const sessionId =
        found !== undefined && (await options.sessionTitle(found)) !== undefined
          ? found
          : await options.createSession(`From ${surface}`);
      // Stored with where it came from before it is acknowledged, so its turn knows where to answer.
      await options.inbox.enqueue({
        intentId,
        sessionId,
        text: message.text,
        surface: { name: surface, conversation, sender: message.sender },
        createdAt: timestamp(),
      });
      await options.submit(sessionId, intentId, message.text);
      return sessionId;
    };
    const taking = (receiving.get(key) ?? Promise.resolve()).catch(() => undefined).then(take);
    receiving.set(key, taking);
    try {
      return { status: "accepted", sessionId: await taking };
    } finally {
      if (receiving.get(key) === taking) receiving.delete(key);
    }
  };

  // ── The answer of a turn ──────────────────────────────────────────────────────────────────────

  /**
   * Queues the answer of the turn that an item from a surface started, once, when that turn is over.
   * `failure` is why a turn ended that may not even have been recorded as started.
   */
  const answer = async (item: SurfaceItemRecord, failure?: string): Promise<void> => {
    if (item.turnId === undefined) return;
    const status = (await options.turnStatus(item.turnId)) ?? (failure === undefined ? undefined : "failed");
    if (status === undefined || status === "running") return;
    const said = status === "completed" ? await options.answerOf(item.sessionId, item.turnId) : undefined;
    await enqueue({
      messageId: surfaceReplyId(item.turnId),
      surface: item.surface,
      sessionId: item.sessionId,
      turnId: item.turnId,
      conversation: item.conversation,
      // For the account that wrote. When the owner changed since, it fails instead of being sent.
      owner: item.sender,
      text: said?.trim()
        ? said
        : status === "completed"
          ? "The turn ended without an answer."
          : status === "aborted"
            ? "This turn was stopped before it had an answer."
            : `This turn failed${failure ? `: ${failure}` : ". Open its session in the terminal to see why."}`,
      createdAt: timestamp(),
    });
  };

  /**
   * Hands a message that still waited when Noesis ended to its session again. Messages that were queued
   * in a terminal for that session would start with it, and those may wait on purpose, so then the owner
   * is only told, once.
   */
  const resume = async (item: Awaited<ReturnType<typeof records.waitingItems>>[number]): Promise<void> => {
    if ((await records.owner(item.surface)) !== item.sender) return;
    if (!item.behindOthers) return await options.submit(item.sessionId, item.intentId, item.text);
    await enqueue({
      messageId: `waits:${item.intentId}`,
      surface: item.surface,
      sessionId: item.sessionId,
      conversation: item.conversation,
      owner: item.sender,
      text: "Noesis was started again. Your message waits behind messages that were queued for this session in the terminal, and starts when those are started there.",
      createdAt: timestamp(),
    });
  };

  // ── Actions that wait ─────────────────────────────────────────────────────────────────────────

  /** Chooses one place for an action that waits for a person, and queues the message that asks there. */
  const place = async (
    request: Extract<ClientRequest, { readonly kind: "action" }>,
    /** A Program that goes on without its turn asks. That is unattended work, whoever started the turn. */
    detached: boolean,
  ): Promise<void> => {
    const { sessionId, turnId, requestId } = request;
    if (sessionId === undefined) return;
    const start =
      turnId === undefined || detached
        ? { attended: false, intentId: undefined }
        : await options.startOf(sessionId, turnId);
    const item = start.intentId === undefined ? undefined : await records.item(start.intentId);
    // A turn that a person started in a terminal is decided there.
    if (!item && start.attended) return;
    const notify = item ? undefined : (await readConfig())?.surfaces?.notify;
    const surface = item?.surface ?? notify;
    if (surface === undefined || (await records.owner(surface)) === undefined) return;
    if (!item && !(await integrations.surfaces()).some(({ name }) => name === surface)) return;
    await enqueue({
      messageId: surfaceApprovalId(requestId),
      surface,
      sessionId,
      ...(turnId !== undefined && { turnId }),
      ...(item && { conversation: item.conversation, owner: item.sender }),
      ...approvalMessage(request.action, requestId, await options.sessionTitle(sessionId)),
      createdAt: timestamp(),
    });
  };
  return Object.freeze({
    list,
    setOwner,
    receive,
    follow,
    settle,
    check,
    /** The surface of the inbox item that started a turn, when a surface sent it. */
    surfaceOf: async (intentId: string): Promise<string | undefined> =>
      (await records.item(intentId))?.surface,
    /** The surface that is asked about actions of unattended work, which only the user chooses. */
    notify: async (): Promise<string | undefined> => (await readConfig())?.surfaces?.notify,
    setNotify: async (surface: string | null): Promise<void> => {
      await setSurfacesNotify(home, surface);
    },
    /** The surface whose message started a turn, if one did. */
    surfaceOfTurn: async (sessionId: string, turnId: string): Promise<string | undefined> => {
      const { intentId } = await options.startOf(sessionId, turnId);
      return intentId === undefined ? undefined : (await records.item(intentId))?.surface;
    },
    /** Sends what the agent wants the owner to read, and says what became of it within a few seconds. */
    send: async (message: {
      readonly surface: string;
      readonly sessionId: string;
      readonly turnId?: string | undefined;
      /** The identity of the tool call, so that a turn that goes on after a restart sends once. */
      readonly callId: string;
      readonly text: string;
      readonly signal: AbortSignal;
    }): Promise<SurfaceSendResult> => {
      const { surface } = message;
      if (!(await integrations.surfaces()).some(({ name }) => name === surface))
        throw new Error(`There is no surface named ${surface}. surfaces.list gives the ones there are.`);
      if ((await records.owner(surface)) === undefined)
        throw new Error(
          `The surface ${surface} has no owner yet, so nothing is sent there. Only the user sets it, with ${ownerCommand(surface)} in a terminal. The surface tells them their ID when they write to it.`,
        );
      const queued = await enqueue({
        messageId: `send:${message.callId}`,
        surface,
        sessionId: message.sessionId,
        ...(message.turnId !== undefined && { turnId: message.turnId }),
        text: message.text,
        createdAt: timestamp(),
      });
      await settled(queued.messageId, message.signal);
      const now = (await records.get(queued.messageId)) ?? queued;
      if (now.status === "delivered") return { status: "delivered" };
      if (now.status === "failed") return { status: "failed", reason: now.error ?? "It could not be shown." };
      return {
        status: "queued",
        detail:
          (followers.get(surface)?.size ?? 0) > 0
            ? "The surface has it and has not said yet that it is shown."
            : "The surface is not connected now. The message goes out when it connects.",
      };
    },
    /** A turn ended. When an item from a surface started it, its answer goes there. */
    turnEnded: async (intentId: string, turnId: string, failure?: string): Promise<void> => {
      const item = await records.item(intentId);
      if (item) await answer({ ...item, turnId }, failure);
    },
    requestWaits: place,
    /** The action was decided or given up. A message that was not shown yet would ask about nothing. */
    requestOver: async (requestId: string): Promise<void> =>
      await records.closeRequests({
        requestId,
        error: "The action does not wait any more.",
        at: timestamp(),
      }),
    /** Begins to run the programs, and makes up for what a stop of the process cut off. */
    start: async (): Promise<void> => {
      // A request of the process before is gone with it, and no turn answers twice.
      await records.closeRequests({ error: "Noesis was started again.", at: timestamp() });
      for (const item of await records.unanswered()) await answer(item).catch(() => undefined);
      // After a start nothing that a client queued starts by itself. What the owner wrote on a surface
      // is not left like that, because nobody may open a terminal for it.
      for (const item of await records.waitingItems()) await resume(item).catch(() => undefined);
      timer = setInterval(() => void check(), options.checkMs ?? CHECK_MS);
      timer.unref();
      void check();
    },
    /** Ends every program. Nothing is started after this. */
    stop: async (): Promise<void> => {
      stopped = true;
      clearInterval(timer);
      await checking.catch(() => undefined);
      await Promise.all(Array.from(supervised, async ([name, entry]) => await end(name, entry)));
      supervised.clear();
    },
  });
}
export type Surfaces = ReturnType<typeof createSurfaces>;
