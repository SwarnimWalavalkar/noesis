import { open, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { NoesisConnection } from "@noesis/client";
import { createConditionalObject } from "@noesis/domain";
import type { ServerListeners, ServerState, ServerStatus, SurfaceSummary } from "@noesis/protocol";
import { durationInWords, localTime } from "@noesis/tui";
import type { CliInput } from "./cli-args.ts";
import {
  findServer,
  listenerOptions,
  serverLogPath,
  serverStatus,
  startServer,
  stopServer,
} from "./serve.ts";
import { resolveListenAddress } from "./server-address.ts";
import { createServerService } from "./server-service.ts";
import { createServerTokens } from "./server-tokens.ts";
import { isNewerVersion, NOESIS_VERSION, type ServerToUpdate } from "./update.ts";

const LOG_LINES = 50;
/** The end of the log is looked for in this much of it. */
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const LOG_POLL_MS = 500;
const LABEL_WIDTH = 17;

/** Everything there is to say about a server. One that is older tells less. */
interface ServerFacts {
  readonly status: ServerStatus;
  readonly home: string;
  readonly state?: ServerState;
  /** Missing for a server on another device. */
  readonly installed?: boolean;
}

const line = (label: string, value: string): string => `${`${label}:`.padEnd(LABEL_WIDTH)}${value}`;
const counted = (count: number, one: string, many = `${one}s`): string =>
  `${String(count)} ${count === 1 ? one : many}`;
const dollars = (amount: number): string => `$${amount.toFixed(2)}`;

const STARTED_BY = {
  person: "started by you",
  trigger: "started by a trigger",
  agent: "started by another agent",
};

/**
 * One line for a server and a program that talks to it that are of different releases, as plain text
 * for a terminal or the TUI. On one computer both come from the same installation, so the server only
 * has to start again. `remote` is a server on another device, where the older side needs the update.
 */
export function versionDifference(
  serverVersion: string,
  remote: boolean,
  programVersion = NOESIS_VERSION,
): string | undefined {
  if (serverVersion === programVersion) return undefined;
  const fix = !remote
    ? "Run noesis server restart to start the server with this version"
    : isNewerVersion(serverVersion, programVersion)
      ? "Run noesis update here"
      : "Run noesis update on the server's computer";
  return `The server runs Noesis ${serverVersion} and this program is ${programVersion}. ${fix}`;
}

/** What `noesis server status` prints. */
export function describeServer(
  { status, home, state, installed }: ServerFacts,
  now = Date.now(),
  programVersion = NOESIS_VERSION,
): readonly string[] {
  const { pid, version, startedAt, url, webhooksUrl } = status;
  const up = durationInWords(now - Date.parse(startedAt));
  const turns = (state?.running ?? []).map(({ title, startedBy, trigger, since }) =>
    [
      `“${title}”`,
      trigger === undefined ? STARTED_BY[startedBy] : `started by trigger ${trigger}`,
      `for ${durationInWords(now - Date.parse(since))}`,
    ].join(", "),
  );
  const tasks = state?.agentTasks ?? 0;
  if (tasks > 0) turns.push(counted(tasks, "subagent task"));
  const programs = (state?.programs ?? []).map(({ program, runId, state: at, until, signal }) => {
    const waits = [
      ...(signal === undefined ? [] : [`the signal ${signal}`]),
      ...(until === undefined ? [] : [localTime(until)]),
    ].join(" or ");
    const does = {
      running: "runs",
      ready: "goes on soon",
      waiting: `waits for ${waits}`,
      stopped: "stopped",
    }[at];
    return `${program} ${does} (${runId})`;
  });
  const { secrets } = status;
  return [
    `Noesis ${version} is serving ${home}`,
    // Only a server on another device has no word on whether it is installed.
    ...[versionDifference(version, installed === undefined, programVersion)].flatMap((difference) =>
      difference === undefined ? [] : [difference],
    ),
    // A key that cannot be read stops every model call and webhook, so it comes before everything else.
    ...(secrets?.problem === undefined ? [] : [line("Secrets", `cannot be read. ${secrets.problem}`)]),
    line("Process", `${String(pid)}, up ${up}, since ${localTime(startedAt)}`),
    ...(installed === undefined
      ? []
      : [
          line(
            "Starts at login",
            installed
              ? "yes (`noesis server uninstall` ends that)"
              : "no (`noesis server install` does that)",
          ),
        ]),
    ...(state ? [line("Socket", state.process.socket)] : []),
    line("Other devices", url ?? "off"),
    line("Webhooks", webhooksUrl === undefined ? "off" : `${webhooksUrl}/hooks/NAME`),
    ...(secrets === undefined || secrets.problem !== undefined ? [] : [line("Secrets", secrets.sentence)]),
    ...(state
      ? [
          line("Clients", `${String(state.clients)} attached`),
          line("Sessions", `${String(state.sessions)} loaded`),
          ...(turns.length === 0
            ? [line("Running now", "nothing")]
            : turns.map((turn, index) =>
                index === 0 ? line("Running now", turn) : `${" ".repeat(LABEL_WIDTH)}${turn}`,
              )),
          ...programs.map((program, index) =>
            index === 0 ? line("Programs", program) : `${" ".repeat(LABEL_WIDTH)}${program}`,
          ),
          line(
            "Triggers",
            [
              state.paused ? `paused. ${state.paused.reason} \`noesis resume\` goes on` : "on",
              ...(state.maxConcurrent === undefined || state.paused
                ? []
                : [`at most ${counted(state.maxConcurrent, "run")} at the same time`]),
              ...(state.queued > 0 ? [`${counted(state.queued, "run")} waiting`] : []),
            ].join(", "),
          ),
          line(
            "Spent this hour",
            [
              `${dollars(state.spending.dollars)} by triggers and agents`,
              ...(state.spending.tokens > 0
                ? [`${state.spending.tokens.toLocaleString("en-US")} tokens of models without a known price`]
                : []),
            ].join(", "),
          ),
          line(
            "Approvals",
            state.approvals === 0
              ? "none waiting"
              : `${counted(state.approvals, "action")} waiting. Open noesis and press ctrl+r`,
          ),
          line("Log", state.process.log),
        ]
      : [line("More", "this server is older than the program you run. `noesis server restart` updates it")]),
  ];
}

/** The same facts as data. */
function serverData({ status, home, state, installed }: ServerFacts) {
  return createConditionalObject({ running: true, home, ...status })
    .addOptional(installed === undefined ? undefined : { installed })
    .addOptional(
      state && {
        socket: state.process.socket,
        log: state.process.log,
        clients: state.clients,
        sessions: state.sessions,
        turns: state.running,
        agentTasks: state.agentTasks ?? 0,
        programs: state.programs ?? [],
        queued: state.queued,
        maxConcurrent: state.maxConcurrent ?? null,
        paused: state.paused ?? null,
        spending: state.spending,
        approvals: state.approvals,
      },
    )
    .finish();
}

async function readFacts(home: string): Promise<ServerFacts | undefined> {
  const status = await serverStatus(home);
  if (!status) return undefined;
  const connection = await findServer(home).catch(() => undefined);
  try {
    // A server from before this release has no such member, and says so.
    const state = await connection?.port.readServerState().catch(() => undefined);
    return createConditionalObject({ status, home, installed: await createServerService(home).isInstalled() })
      .addOptional(state && { state })
      .finish();
  } finally {
    connection?.close();
  }
}

/** Stops the server when one runs, and says what it waits for and what goes on later. */
async function stopHomeServer(home: string, now: boolean): Promise<boolean> {
  const turns = (await readFacts(home))?.state?.running ?? [];
  if (turns.length > 0 && !now)
    console.log(
      `${counted(turns.length, "turn is", "turns are")} running: ${turns.map(({ title }) => `“${title}”`).join(", ")}. Waiting up to 30 seconds for each to finish its step. \`noesis server stop --now\` in another terminal skips the wait.`,
    );
  const stopped = await stopServer(home, now);
  const continues = stopped?.continues ?? 0;
  if (continues > 0)
    console.log(
      `${counted(continues, "turn or agent goes", "turns and agents go")} on when the server starts again.`,
    );
  return stopped !== undefined;
}

/** The running server of a home as `noesis update` handles it. Undefined when none runs. */
export async function serverToUpdate(home: string): Promise<ServerToUpdate | undefined> {
  const facts = await readFacts(home);
  if (!facts) return undefined;
  const turns = facts.state?.running ?? [];
  const tasks = facts.state?.agentTasks ?? 0;
  return {
    work: [
      ...turns.map(({ title }) => `the turn “${title}”`),
      ...(tasks > 0 ? [counted(tasks, "subagent task")] : []),
    ],
    stop: async () => {
      await stopServer(home, false);
    },
    start: ["server", "start", "--home", home, ...listenerOptions(facts.status.startedWith ?? {})],
  };
}

/** What was asked for now wins over what the running server was started with, for each listener. */
const mergeListeners = (before: ServerListeners, given: ServerListeners): ServerListeners => {
  const devices = given.listen === undefined && !given.allowAnyAddress ? before : { ...before, ...given };
  const { listen, allowAnyAddress } = devices;
  const webhooks = given.webhooks ?? before.webhooks;
  return createConditionalObject({})
    .addOptional(listen === undefined ? undefined : { listen })
    .addOptional(allowAnyAddress ? { allowAnyAddress } : undefined)
    .addOptional(webhooks === undefined ? undefined : { webhooks })
    .finish();
};

const givenListeners = ({ listen, allowAnyAddress, webhooks }: CliInput): ServerListeners =>
  createConditionalObject({})
    .addOptional(listen === undefined ? undefined : { listen })
    .addOptional(listen === undefined && !allowAnyAddress ? undefined : { allowAnyAddress })
    .addOptional(webhooks === undefined ? undefined : { webhooks })
    .finish();

/** Finds a mistake in an address before a running server is stopped for it. */
async function checkListeners({ listen, allowAnyAddress, webhooks }: ServerListeners): Promise<void> {
  if (listen !== undefined && listen !== "off") await resolveListenAddress(listen, allowAnyAddress ?? false);
  if (webhooks !== undefined && webhooks !== "off") await resolveListenAddress(webhooks, true);
}

/** The system's own start of an installed server. It reads the listeners from the configuration. */
async function installedStart(
  home: string,
  listeners: ServerListeners,
): Promise<{ readonly start: () => Promise<void> } | undefined> {
  const service = createServerService(home);
  if (!(await service.isInstalled())) return undefined;
  if (listenerOptions(listeners).length > 0)
    throw new Error(
      "This server is installed, so it takes its listeners from the configuration. Set them with `noesis config set --listen` or `--webhooks`, or run `noesis server uninstall` first.",
    );
  return service;
}

/** Starts the server of a home the way it is set up, for a terminal or for `noesis server start`. */
export async function startHomeServer(
  home: string,
  agentOptions: readonly string[],
  listeners: ServerListeners = {},
): Promise<NoesisConnection> {
  const service = await installedStart(home, listeners);
  return await startServer(home, [...agentOptions, ...listenerOptions(listeners)], service);
}

async function printStatus(home: string, json: boolean): Promise<void> {
  const facts = await readFacts(home);
  if (!facts) {
    console.log(
      json
        ? JSON.stringify(
            { running: false, home, installed: await createServerService(home).isInstalled() },
            null,
            2,
          )
        : `No Noesis server runs for ${home}. \`noesis server start\` starts one, and so does \`noesis\`.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(json ? JSON.stringify(serverData(facts), null, 2) : describeServer(facts).join("\n"));
}

async function printLog(home: string, lines: number, follow: boolean): Promise<void> {
  const path = serverLogPath(home);
  const size = async (): Promise<number> => (await stat(path).catch(() => undefined))?.size ?? 0;
  /** What was written from a position on, and where it ends. */
  const readFrom = async (start: number, end: number): Promise<Buffer> => {
    const file = await open(path, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(end - start), 0, end - start, start);
      return buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  };
  let end = await size();
  if (end === 0) console.error(`The server of ${home} has not written a log yet.`);
  else {
    const text = (await readFrom(Math.max(0, end - MAX_LOG_BYTES), end)).toString("utf8");
    const last = text.replace(/\n$/u, "").split("\n").slice(-lines).join("\n");
    if (last) console.log(last);
  }
  if (!follow) return;
  const stopped = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stopped.abort());
  // Whoever read the output has gone.
  process.stdout.once("error", () => stopped.abort());
  while (!stopped.signal.aborted) {
    await delay(LOG_POLL_MS, undefined, { signal: stopped.signal }).catch(() => undefined);
    const next = await size();
    // It was emptied, and begins again.
    if (next < end) end = 0;
    if (next > end) {
      const added = await readFrom(end, next);
      process.stdout.write(added);
      end += added.length;
    }
  }
}

export interface ServerCommandTools {
  /** What the server needs to be told about the agent when the home has no configuration. */
  readonly agentOptions: () => Promise<readonly string[]>;
  readonly hasConfig: () => Promise<boolean>;
  readonly connectRemote: () => Promise<{
    readonly port: Pick<NoesisConnection["port"], "readServerState">;
    readonly close: () => Promise<void>;
  }>;
}

/** One surface as `noesis surfaces` prints it. `homeOption` is what a command to copy adds for this home. */
export function describeSurface(surface: SurfaceSummary, homeOption: string): readonly string[] {
  const state =
    surface.state === "running"
      ? surface.connected
        ? "running and connected"
        : "running, not connected yet"
      : surface.state === "waiting"
        ? "waiting to start"
        : "stopped";
  return [
    `${surface.name}  ${state}`,
    `  ${surface.description}`,
    surface.owner === null
      ? `  No owner. Write to it to learn your ID, then run \`noesis surfaces owner ${surface.name} ID${homeOption}\` on the computer that runs Noesis.`
      : `  Owner: ${surface.owner}`,
    ...(surface.problem === null ? [] : [`  ${surface.problem}`]),
  ];
}

/** Runs `noesis server start`, `stop`, `restart`, `status`, `logs`, `install`, `uninstall`, and `invite`. */
export async function runServerCommand(input: CliInput, tools: ServerCommandTools): Promise<void> {
  const { home, subcommand, json } = input;
  if (subcommand === "status") {
    if (input.server === undefined) return await printStatus(home, json);
    const { port, close } = await tools.connectRemote();
    try {
      const state = await port.readServerState();
      const facts = { status: state.process, home: state.home, state };
      console.log(json ? JSON.stringify(serverData(facts), null, 2) : describeServer(facts).join("\n"));
    } finally {
      await close();
    }
    return;
  }
  if (subcommand === "logs") return await printLog(home, input.count ?? LOG_LINES, input.follow);

  const start = async (listeners: ServerListeners): Promise<void> => {
    (await startHomeServer(home, await tools.agentOptions(), listeners)).close();
    await printStatus(home, false);
  };
  if (subcommand === "start") {
    const listeners = givenListeners(input);
    if (await serverStatus(home)) {
      console.log(
        listenerOptions(listeners).length > 0
          ? "The server already runs, so these options were not used. `noesis server restart` takes them.\n"
          : "The server already runs.\n",
      );
      return await printStatus(home, false);
    }
    await checkListeners(listeners);
    return await start(listeners);
  }
  if (subcommand === "restart") {
    const running = await serverStatus(home);
    const listeners = mergeListeners(running?.startedWith ?? {}, givenListeners(input));
    await checkListeners(listeners);
    await installedStart(home, listeners);
    await tools.agentOptions();
    if (running) {
      await stopHomeServer(home, input.now);
      console.log("Stopped the server. Starting it again.\n");
    } else console.log("No server was running. Starting one.\n");
    return await start(listeners);
  }
  if (subcommand === "stop") {
    const stopped = await stopHomeServer(home, input.now);
    const installed = await createServerService(home).isInstalled();
    console.log(
      !stopped
        ? `No Noesis server runs for ${home}.`
        : installed
          ? "Stopped the Noesis server. It is installed, so it starts again at your next login, or with `noesis server start`."
          : "Stopped the Noesis server.",
    );
    return;
  }
  if (subcommand === "install") {
    if (!(await tools.hasConfig()))
      throw new Error("An installed server needs a configuration. Run `noesis onboard` first.");
    const service = createServerService(home);
    if (await service.isCurrent()) console.log("The server is already installed.\n");
    else {
      await stopHomeServer(home, false);
      (await startServer(home, [], { start: service.install })).close();
      console.log(
        [
          `Installed ${service.path ?? ""}. The server starts when you log in, and again if it dies.`,
          "It does not see the variables of this terminal, such as API keys. `noesis auth login` keeps a key for it.",
          ...(process.platform === "linux"
            ? ["`loginctl enable-linger` also starts it without a login."]
            : []),
          "",
        ].join("\n"),
      );
    }
    return await printStatus(home, false);
  }
  if (subcommand === "uninstall") {
    const service = createServerService(home);
    // Before the system stops it, so that what it says about its turns is seen here.
    if (await service.isInstalled()) await stopHomeServer(home, false);
    console.log(
      (await service.uninstall())
        ? "Uninstalled the server and stopped it. `noesis` and `noesis server start` start one when you need it."
        : `The server of ${home} is not installed.`,
    );
    return;
  }
  if (subcommand === "invite") {
    const status = await serverStatus(home);
    if (!status)
      throw new Error("No server runs. Start it with `noesis server start`, then invite a device.");
    if (status.url === undefined)
      throw new Error(
        [
          "The server does not listen for other devices yet. To turn that on:",
          "  noesis config set --listen HOST:PORT   with this computer's Tailscale address, which `tailscale ip -4` prints",
          "  noesis server restart",
        ].join("\n"),
      );
    console.log(
      [
        "On the other device, install Noesis and run this once:",
        `  noesis server login ${status.url}`,
        "It asks for this token. Paste it there, and not into a command, so that no shell history keeps it:",
        await createServerTokens(home).own(),
      ].join("\n"),
    );
    return;
  }
  throw new Error(`Unknown server command ${subcommand ?? ""}.`);
}
