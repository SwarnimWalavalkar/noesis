import { appendFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { connectToServer, type NoesisConnection } from "@noesis/client";
import type { ResolvedNoesisConfig } from "@noesis/config";
import { createApplicationHost } from "./host.ts";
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

/** Runs the host without a TUI until SIGINT or SIGTERM. A second signal ends the process at once. */
export async function serve(config: ResolvedNoesisConfig): Promise<void> {
  if (process.platform === "win32")
    throw new Error("noesis serve needs Unix sockets and can't run on Windows.");
  const running = await findServer(config.home);
  if (running) {
    running.close();
    throw new Error(`A Noesis server is already running for ${config.home}.`);
  }
  const stopped = new Promise<NodeJS.Signals>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  const log = await openServerLog(config.home);
  // The host takes ownership of the home first, so from here on no other server can be live.
  const host = await createApplicationHost(config, { recoverInterruptedOperations: true, enableMcp: true });
  try {
    const socketPath = serverSocketPath(config.home);
    const server = await listenForClients(host, socketPath, log);
    try {
      log("Serving");
      console.log(
        `Noesis is serving ${config.home}\nSocket: ${socketPath}\nLog: ${serverLogPath(config.home)}\nPress Ctrl+C to stop.`,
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
