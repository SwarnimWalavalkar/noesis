import { appendFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { connectToServer, type NoesisConnection } from "@noesis/client";
import type { ResolvedNoesisConfig } from "@noesis/config";
import { createApplicationHost } from "./host.ts";
import { resolveActiveProject } from "./runtime-composition.ts";
import { listenForClients, serverSocketPath } from "./server.ts";

const serverLogPath = (home: string): string => join(home, "logs", "server.log");

async function openServerLog(home: string): Promise<(line: string) => void> {
  const path = serverLogPath(home);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, "", { flag: "a", mode: 0o600 });
  await chmod(path, 0o600);
  return (line) => {
    try {
      appendFileSync(path, `${new Date().toISOString()} [${String(process.pid)}] ${line}\n`);
    } catch {
      // A full disk must not stop the server.
    }
  };
}

/** Finds the server of this home. Windows has no Unix sockets in Node, so it never has one. */
export async function findServer(home: string): Promise<NoesisConnection | undefined> {
  return process.platform === "win32" ? undefined : await connectToServer(serverSocketPath(home));
}

/**
 * Finds the server a TUI started here should attach to. Throws when the home's server works in
 * another project, because one home has one server and a server has one project.
 */
export async function findProjectServer(
  home: string,
  directory: string,
): Promise<NoesisConnection | undefined> {
  const server = await findServer(home);
  if (!server) return undefined;
  const { root } = await resolveActiveProject(directory);
  const { projectRoot } = server.port.handshake;
  if (projectRoot === root) return server;
  server.close();
  throw new Error(
    `The Noesis server for ${home} is working in ${projectRoot}, not in ${root}. Run noesis from that project, stop the server, or use another home with --home.`,
  );
}

/** Runs the host without a TUI until SIGINT or SIGTERM. A second signal ends the process at once. */
export async function serve(
  config: ResolvedNoesisConfig,
  options: { readonly directory: string; readonly workspaceTrusted: boolean },
): Promise<void> {
  if (process.platform === "win32")
    throw new Error("noesis serve needs Unix sockets and can't run on Windows.");
  const running = await findServer(config.home);
  if (running) {
    const { projectRoot } = running.port.handshake;
    running.close();
    throw new Error(`A Noesis server is already running for ${config.home}, in ${projectRoot}.`);
  }
  const stopped = new Promise<NodeJS.Signals>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  const log = await openServerLog(config.home);
  // The host takes ownership of the home first, so from here on no other server can be live.
  const host = await createApplicationHost(config, {
    ...options,
    recoverInterruptedOperations: true,
    enableMcp: true,
  });
  try {
    const socketPath = serverSocketPath(config.home);
    const server = await listenForClients(host, socketPath, log);
    try {
      log(`Serving ${host.handshake.projectRoot}`);
      console.log(
        `Noesis is serving ${host.handshake.projectRoot}\nSocket: ${socketPath}\nLog: ${serverLogPath(config.home)}\nPress Ctrl+C to stop.`,
      );
      log(`Stopping on ${await stopped}`);
      server.stopAccepting();
      await host.shutdown();
    } finally {
      await server.close();
    }
    log("Stopped");
  } catch (error) {
    log("Stopped because of an error");
    throw error;
  } finally {
    await host.shutdown();
  }
}
