import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { chmod, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectToServer, type NoesisConnection, readServerStatus, requestServerStop } from "@noesis/client";
import type { ResolvedNoesisConfig } from "@noesis/config";
import { homeKey } from "@noesis/credentials";
import { createConditionalObject } from "@noesis/domain";
import type {
  ServerListeners,
  ServerProcess,
  ServerSecretsReply,
  ServerSecretsRequest,
  ServerStatus,
  ServerStopping,
} from "@noesis/protocol";
import { protectionOf, sealCredentialFiles } from "./credential-files.ts";
import { createApplicationHost } from "./host.ts";
import { createSecrets, isOverridden, SecretNameSchema, secretVariable } from "./secrets.ts";
import { resolveListenAddress } from "./server-address.ts";
import { createServerTokens } from "./server-tokens.ts";
import { type ClientServer, listenForClients, listenForDevices, serverSocketPath } from "./server.ts";
import { listenForWebhooks } from "./webhooks.ts";
import { NOESIS_VERSION } from "./update.ts";

/** `noesis serve` ends with this code when another process already has the home. */
export const HOME_IN_USE_EXIT_CODE = 75;
/** Starting reads the home's whole state, which takes longest on a slow or busy machine. */
const START_TIMEOUT_MS = 30_000;
/** How long a process that has the home may take to answer on its socket. */
const OWNER_TIMEOUT_MS = 10_000;
/** How long a server that stops lets its turns get to where they can stop without losing anything. */
const DRAIN_TIMEOUT_MS = 30_000;
/** What the system waits before it kills a server it stops, so it is longer than the server's own wait. */
export const STOP_TIMEOUT_MS = 60_000;
const POLL_MS = 50;
/** These are choices of one terminal, so they are not the server's. */
const TERMINAL_ONLY_ENVIRONMENT = [
  "NOESIS_PROVIDER",
  "NOESIS_MODEL",
  "NOESIS_THINKING_LEVEL",
  "NOESIS_SERVER_TOKEN",
];

export const serverLogPath = (home: string): string => join(home, "logs", "server.log");

export async function prepareServerLog(home: string): Promise<string> {
  const path = serverLogPath(home);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, "", { flag: "a", mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

async function openServerLog(home: string): Promise<(line: string) => void> {
  const path = await prepareServerLog(home);
  return (line) => {
    try {
      appendFileSync(path, `${new Date().toISOString()} [${String(process.pid)}] ${line}\n`);
    } catch {
      // A full disk must not stop the server.
    }
  };
}

/** Node has no Unix sockets on Windows, so Noesis runs inside each terminal there. */
export const serversAreSupported = process.platform !== "win32";

/** Finds the server of this home. */
export async function findServer(home: string): Promise<NoesisConnection | undefined> {
  return serversAreSupported ? await connectToServer(serverSocketPath(home)) : undefined;
}

export async function serverStatus(home: string): Promise<ServerStatus | undefined> {
  return serversAreSupported ? await readServerStatus(serverSocketPath(home)) : undefined;
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return !(cause instanceof Error && "code" in cause && cause.code === "ESRCH");
  }
};

/**
 * Stops the server of this home and waits until its process ended. Resolves to undefined when none runs.
 * `now` does not let running turns finish their step first.
 */
export async function stopServer(home: string, now = false): Promise<ServerStopping | undefined> {
  const stopping = serversAreSupported ? await requestServerStop(serverSocketPath(home), { now }) : undefined;
  if (!stopping) return undefined;
  for (const deadline = Date.now() + STOP_TIMEOUT_MS; isRunning(stopping.pid); await delay(POLL_MS))
    if (Date.now() > deadline)
      throw new Error(
        `The Noesis server (process ${String(stopping.pid)}) is still finishing its work. See ${serverLogPath(home)}.`,
      );
  return stopping;
}

/**
 * Attaches to the server of this home and starts one first when none runs. It goes on after this
 * program ends, with this program's environment. Terminals that start at once end up with the same
 * one: a home has one owner, so every other server gives up and its terminal finds the first.
 *
 * `options` are the listeners, and the agent options for a home that has no configuration to read them
 * from. A home whose server is installed is started by the system instead, as `service` does.
 */
export async function startServer(
  home: string,
  options: readonly string[],
  service?: { readonly start: () => Promise<void> },
): Promise<NoesisConnection> {
  const [, program] = process.argv;
  if (!program) throw new Error("Noesis can't tell which program to start the server with.");
  const logPath = await prepareServerLog(home);
  const before = (await stat(logPath)).size;
  const environment = { ...process.env };
  for (const name of TERMINAL_ONLY_ENVIRONMENT) delete environment[name];
  const launch = async (): Promise<() => number | undefined> => {
    if (service) {
      await service.start();
      return () => undefined;
    }
    const log = await open(logPath, "a");
    try {
      const child = spawn(
        process.execPath,
        [...process.execArgv, program, "serve", "--home", home, ...options],
        { detached: true, stdio: ["ignore", "ignore", log.fd], env: environment },
      );
      child.unref();
      let ended: number | undefined;
      child.once("error", () => (ended = 1));
      child.once("exit", (code) => (ended = code ?? 1));
      return () => ended;
    } finally {
      await log.close();
    }
  };
  const startedAt = Date.now();
  let ended = await launch();
  let ownedSince: number | undefined;
  for (;;) {
    const connection = await findServer(home);
    if (connection) return connection;
    const code = ended();
    if (code === HOME_IN_USE_EXIT_CODE) {
      ownedSince ??= Date.now();
      if (Date.now() - ownedSince > OWNER_TIMEOUT_MS)
        throw new Error(
          `Another Noesis process is using ${home} without serving it, such as one started with --standalone. Close it and try again.`,
        );
      // The owner may be a server on its way out, which leaves the home to the next one.
      await delay(POLL_MS * 5);
      ended = await launch();
    } else if (code !== undefined || Date.now() - startedAt > START_TIMEOUT_MS) {
      const reason = (await readFile(logPath)).subarray(before).toString("utf8").trim();
      throw new Error(`The Noesis server didn't start. ${reason || `See ${logPath}.`}`);
    }
    await delay(POLL_MS);
  }
}

/** `noesis secrets` for a server that holds the key. Nothing here is logged. */
async function answerSecrets(home: string, request: ServerSecretsRequest): Promise<ServerSecretsReply> {
  const secrets = createSecrets(home);
  const key = homeKey(home);
  if (request.op === "status") return { protection: protectionOf(await key.status()) };
  if (request.op === "export") return { key: await key.exportKey() };
  if (request.op === "list")
    return {
      secrets: (await secrets.names()).map((name) =>
        createConditionalObject({ name })
          .addOptional(isOverridden(name) ? { overriddenBy: secretVariable(name) } : undefined)
          .finish(),
      ),
    };
  if (request.op === "remove") await secrets.remove(SecretNameSchema.parse(request.name));
  if (request.op === "set") await secrets.save(SecretNameSchema.parse(request.name), request.value);
  return {};
}

/** The options of `noesis serve` that choose these listeners. */
export const listenerOptions = ({
  listen,
  allowAnyAddress,
  webhooks,
}: ServerListeners): readonly string[] => [
  ...(listen === undefined ? [] : ["--listen", listen]),
  ...(allowAnyAddress ? ["--allow-any-address"] : []),
  ...(webhooks === undefined ? [] : ["--webhooks", webhooks]),
];

/**
 * Runs the host without a TUI until it is told to stop. It then lets every turn finish its step, and a
 * second signal ends that wait. One more ends the process at once. The configured listeners are used where `options` names no other, and `off` there leaves one out.
 */
export async function serve(config: ResolvedNoesisConfig, options: ServerListeners): Promise<void> {
  if (!serversAreSupported) throw new Error("noesis serve needs Unix sockets and can't run on Windows.");
  const { home } = config;
  const addressOf = (given: string | undefined, configured: string | undefined): string | undefined =>
    given === "off" ? undefined : (given ?? configured);
  const listen = addressOf(options.listen, config.server.listen);
  const network =
    listen === undefined ? undefined : await resolveListenAddress(listen, options.allowAnyAddress ?? false);
  const webhooksAt = addressOf(options.webhooks, config.webhooks.listen);
  // Any address will do, because every request has to be signed.
  const webhookAddress = webhooksAt === undefined ? undefined : await resolveListenAddress(webhooksAt, true);
  if (await serverStatus(home)) {
    process.exitCode = HOME_IN_USE_EXIT_CODE;
    console.error(
      `A Noesis server is already running for ${home}. \`noesis server restart\` starts it again, also with other options.`,
    );
    return;
  }
  const stopped = Promise.withResolvers<string>();
  const hurry = new AbortController();
  /** Once nothing keeps the server any more, how many turns and agents go on at the next start. */
  const drained = Promise.withResolvers<number>();
  let phase: "serving" | "waiting" | "stopping" = "serving";
  const onSignal = (signal: NodeJS.Signals): void => {
    if (phase === "waiting" && !hurry.signal.aborted) hurry.abort();
    else if (phase !== "serving") {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.kill(process.pid, signal);
    }
    stopped.resolve(signal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const ready = Promise.withResolvers<void>();
  const log = await openServerLog(home);
  // The key is read once, here, and held. A server that cannot read it still starts, so that the user
  // can reach it, and every read of a credential says why it fails and asks the provider again. A home
  // without a key gets one when its first credential is sealed, not before.
  const key = homeKey(home);
  await key.status();
  const protection = (): ReturnType<typeof protectionOf> => protectionOf(key.known());
  const told = protection().sentence;
  log(told);
  const problem = protection().problem;
  if (problem !== undefined) log(`The secrets key cannot be read: ${problem}`);
  // It outlives the terminal it was started from, so it must not keep that terminal's directory busy.
  process.chdir(home);
  let host: Awaited<ReturnType<typeof createApplicationHost>>;
  let current: ServerProcess | undefined;
  try {
    // The host takes ownership of the home first, so from here on no other server can be live.
    host = await createApplicationHost(config, { server: () => current, ready: ready.promise });
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "home-in-use")) throw cause;
    process.exitCode = HOME_IN_USE_EXIT_CODE;
    console.error(cause.message);
    return;
  }
  const servers: ClientServer[] = [];
  try {
    // After the host owns the home, so that no other server seals the same files.
    if (problem === undefined) for (const line of await sealCredentialFiles(home)) log(line);
    if (protection().sentence !== told) log(protection().sentence);
    const startedAt = new Date().toISOString();
    // Without its token the server still serves this machine, where the user can see what is wrong.
    const token =
      network &&
      (await createServerTokens(home)
        .own()
        .catch((cause: unknown) => {
          log(`Not listening for other devices: ${cause instanceof Error ? cause.message : String(cause)}`);
          return undefined;
        }));
    const devices = network && token ? await listenForDevices(host, { ...network, token }, log) : undefined;
    if (devices) servers.push(devices);
    const webhooks = webhookAddress && (await listenForWebhooks(host.webhooks, webhookAddress, log));
    if (webhooks) servers.push(webhooks);
    const socketPath = serverSocketPath(home);
    const status: ServerStatus = createConditionalObject({
      pid: process.pid,
      version: NOESIS_VERSION,
      startedAt,
    })
      .addOptional(devices ? { url: devices.url } : undefined)
      .addOptional(webhooks ? { webhooksUrl: webhooks.url } : undefined)
      .addOptional(listenerOptions(options).length > 0 ? { startedWith: options } : undefined)
      .finish();
    current = { ...status, socket: socketPath, log: serverLogPath(home) };
    // Last, because terminals take the server as started once its socket answers.
    servers.push(
      await listenForClients(host, socketPath, log, {
        status: () => ({ ...status, secrets: protection() }),
        stop: async ({ now }) => {
          if (now) hurry.abort();
          stopped.resolve("request");
          return await drained.promise;
        },
        secrets: async (request) => await answerSecrets(home, request),
      }),
    );
    log("Serving");
    ready.resolve();
    console.log(
      [
        `Noesis is serving ${home}`,
        `Socket: ${socketPath}`,
        ...(devices
          ? [`Other devices: ${devices.url}`, "`noesis server token` prints the token they need."]
          : []),
        ...(webhooks ? [`Webhooks: ${webhooks.url}/hooks/NAME`] : []),
        `Log: ${serverLogPath(home)}`,
        "Press Ctrl+C to stop.",
      ].join("\n"),
    );
    log(`Stopping on ${await stopped.promise}`);
    phase = "waiting";
    // Its senders try again later. Clients stay, to see how the turns get on and to stop the wait.
    webhooks?.stopAccepting();
    const say = (line: string): void => {
      log(line);
      console.log(line);
    };
    const continues = await host.drain({
      timeoutMs: DRAIN_TIMEOUT_MS,
      signal: hurry.signal,
      onWaiting: (titles) => {
        say(
          `Waiting up to ${String(DRAIN_TIMEOUT_MS / 1000)} seconds until a step ends in: ${titles.join(", ")}`,
        );
        console.log("Press Ctrl+C again to stop now.");
      },
    });
    phase = "stopping";
    if (continues > 0)
      say(
        `${continues === 1 ? "1 turn or agent goes" : `${String(continues)} turns and agents go`} on when Noesis starts again.`,
      );
    drained.resolve(continues);
    for (const server of servers) server.stopAccepting();
    await host.shutdown();
    await Promise.all(servers.map(async (server) => await server.close()));
    log("Stopped");
  } catch (error) {
    log("Stopped because of an error");
    throw error;
  } finally {
    await host.shutdown();
    await Promise.all(servers.map(async (server) => await server.close()));
  }
}
