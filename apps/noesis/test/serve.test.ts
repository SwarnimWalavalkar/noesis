import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectToServer } from "@noesis/client";
import type { SessionFrame } from "@noesis/protocol";
import { afterEach, describe, expect, test, vi } from "vitest";
import { serverSocketPath } from "../src/server.ts";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const children = new Set<ChildProcess>();
const homes: string[] = [];
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  children.clear();
  await Promise.all(homes.splice(0).map(async (home) => await rm(home, { recursive: true, force: true })));
});

function runNoesis(command: "serve" | "tui", home: string, cwd = repositoryRoot) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      "--import",
      join(import.meta.dirname, "mock_openrouter_fetch.mjs"),
      join(import.meta.dirname, "../src/cli.ts"),
      command,
      "--home",
      home,
      "--provider",
      "openrouter",
      "--model",
      "anthropic/claude-sonnet-4.5",
    ],
    { cwd, env: { ...process.env, NO_COLOR: "1", OPENROUTER_API_KEY: "test-key" } },
  );
  children.add(child);
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const exited = once(child, "exit");
  return {
    child,
    ended: async () => {
      const [code, signal] = await exited;
      return { code, signal, output };
    },
    serves: async () =>
      await vi.waitFor(() => expect(output).toContain(`Noesis is serving ${home}`), {
        timeout: 25_000,
      }),
  };
}

describe.skipIf(process.platform === "win32")("noesis serve", () => {
  test("replaces a dead server, is never displaced by another, and stops cleanly on SIGTERM", async () => {
    const home = await mkdtemp(join(tmpdir(), "noesis-serve-"));
    homes.push(home);
    const socketPath = serverSocketPath(home);
    const dead = runNoesis("serve", home);
    await dead.serves();
    dead.child.kill("SIGKILL");
    await dead.ended();
    expect(existsSync(socketPath)).toBe(true);
    await expect(connectToServer(socketPath)).resolves.toBeUndefined();

    const server = runNoesis("serve", home);
    await server.serves();
    const second = await runNoesis("serve", home).ended();
    expect(second.code).toBe(1);
    expect(second.output).toContain(`A Noesis server is already running for ${home}.`);

    const connection = await connectToServer(socketPath);
    expect(connection?.port.handshake).toMatchObject({ home });
    const { trailId } = (await connection?.port.startTrail({ title: "Served" })) ?? { trailId: "" };
    const frames: SessionFrame[] = [];
    connection?.port.followSession(trailId, (frame) => frames.push(frame));
    expect(await connection?.port.discardTrailIfEmpty(trailId)).toBe(false);
    server.child.kill("SIGTERM");
    await expect(server.ended()).resolves.toMatchObject({ code: 0, signal: null });
    expect(frames).toEqual([{ type: "ended", reason: "closed" }]);
    connection?.close();
    expect(existsSync(socketPath)).toBe(false);
    const log = join(home, "logs", "server.log");
    expect((await stat(log)).mode & 0o777).toBe(0o600);
    expect(await readFile(log, "utf8")).toMatch(/Stopping on SIGTERM\n.*Stopped\n$/u);
  }, 90_000);

  test("of two servers started together on a new home one serves and the other says why not", async () => {
    const home = await mkdtemp(join(tmpdir(), "noesis-serve-"));
    homes.push(home);
    // Something that is not a socket where the socket goes is in the way of neither.
    await mkdir(join(home, "run"));
    await writeFile(serverSocketPath(home), "leftover");
    await expect(connectToServer(serverSocketPath(home))).resolves.toBeUndefined();
    const servers = [runNoesis("serve", home), runNoesis("serve", home)];
    const refused = await Promise.race(
      servers.map(async (server) => ({ server, result: await server.ended() })),
    );
    expect(refused.result.code).toBe(1);
    expect(refused.result.output).toMatch(/already (?:running|has a live runtime owner)/u);
    const winner = servers.find((server) => server !== refused.server);
    await winner?.serves();
    const connection = await connectToServer(serverSocketPath(home));
    expect(connection?.port.handshake).toMatchObject({ home });
    connection?.close();
    winner?.child.kill("SIGTERM");
    await expect(winner?.ended()).resolves.toMatchObject({ code: 0 });
  }, 60_000);

  test("a server that takes the connection but never answers is reported", async () => {
    const home = await mkdtemp(join(tmpdir(), "noesis-serve-"));
    homes.push(home);
    const socketPath = join(home, "mute.sock");
    const mute = createServer().listen(socketPath);
    await once(mute, "listening");
    try {
      await expect(connectToServer(socketPath)).rejects.toThrow("didn't answer within 5 seconds");
    } finally {
      mute.close();
    }
  }, 15_000);
});
