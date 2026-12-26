import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectToServer } from "@noesis/client";
import type { SessionFrame } from "@noesis/protocol";
import { afterEach, describe, expect, test, vi } from "vitest";
import { stopServer } from "../src/serve.ts";
import { serverSocketPath } from "../src/server.ts";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const children = new Set<ChildProcess>();
const homes: string[] = [];
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  children.clear();
  for (const home of homes.splice(0)) {
    // A server that a client started is no child of this process.
    await stopServer(home);
    await rm(home, { recursive: true, force: true });
  }
});

function runNoesis(args: readonly string[], home: string, cwd = repositoryRoot, input?: string) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      "--import",
      join(import.meta.dirname, "mock_openrouter_fetch.mjs"),
      join(import.meta.dirname, "../src/cli.ts"),
      ...args,
      "--home",
      home,
    ],
    {
      cwd,
      env: {
        ...process.env,
        NO_COLOR: "1",
        OPENROUTER_API_KEY: "test-key",
        NOESIS_PROVIDER: "openrouter",
        NOESIS_MODEL: "anthropic/claude-sonnet-4.5",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdin.end(input);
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
    const dead = runNoesis(["serve"], home);
    await dead.serves();
    dead.child.kill("SIGKILL");
    await dead.ended();
    expect(existsSync(socketPath)).toBe(true);
    await expect(connectToServer(socketPath)).resolves.toBeUndefined();

    const server = runNoesis(["serve"], home);
    await server.serves();
    const second = await runNoesis(["serve"], home).ended();
    expect(second.code).toBe(75);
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
    const servers = [runNoesis(["serve"], home), runNoesis(["serve"], home)];
    const refused = await Promise.race(
      servers.map(async (server) => ({ server, result: await server.ended() })),
    );
    expect(refused.result.code).toBe(75);
    expect(refused.result.output).toMatch(/already (?:running|has a live runtime owner)/u);
    const winner = servers.find((server) => server !== refused.server);
    await winner?.serves();
    const connection = await connectToServer(serverSocketPath(home));
    expect(connection?.port.handshake).toMatchObject({ home });
    connection?.close();
    winner?.child.kill("SIGTERM");
    await expect(winner?.ended()).resolves.toMatchObject({ code: 0 });
  }, 60_000);

  test("clients launched together start one server, which outlives them until it is stopped", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "noesis-serve-")));
    const project = await realpath(await mkdtemp(join(tmpdir(), "noesis-project-")));
    homes.push(home, project);
    const noesis = async (...args: string[]) => await runNoesis(args, home, project).ended();
    expect(await noesis("server", "status")).toMatchObject({ code: 1 });

    const answers = await Promise.all([noesis("run", "First."), noesis("run", "Second.")]);
    expect(answers.map(({ code }) => code)).toEqual([0, 0]);
    expect(answers.map(({ output }) => output)).toEqual([
      "Controlled Pi completion for: First.\n",
      "Controlled Pi completion for: Second.\n",
    ]);
    const running = await noesis("server", "status");
    expect(running).toMatchObject({ code: 0, output: expect.stringContaining(`is serving ${home}`) });
    expect((await readFile(join(home, "logs", "server.log"), "utf8")).match(/Serving/gu)).toHaveLength(1);

    const continued = await noesis("run", "Third.", "--continue");
    expect(continued).toMatchObject({ code: 0, output: expect.stringContaining("Third.") });
    const failed = await noesis("run", "Fourth.", "--provider", "anthropic", "--model", "claude-sonnet-4-6");
    expect(failed.code).toBe(1);
    const connection = await connectToServer(serverSocketPath(home));
    const sessions = await connection?.port.listTrailSummaries({ directory: project });
    // The failed turn left no completed one.
    expect(sessions?.map(({ turnCount }) => turnCount).toSorted()).toEqual([0, 1, 2]);
    connection?.close();

    expect(await noesis("server", "stop")).toMatchObject({ code: 0 });
    expect(await noesis("server", "status")).toMatchObject({ code: 1 });
    expect(existsSync(serverSocketPath(home))).toBe(false);
  }, 90_000);

  test("a run that can no longer finish says so, and reading the home leaves a running turn alone", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "noesis-serve-")));
    homes.push(home);
    const run = (args: readonly string[], input?: string) => runNoesis(args, home, home, input);
    const piped = await run(["run", "Review this."], "the piped diff\n").ended();
    expect(piped).toMatchObject({
      code: 0,
      output: expect.stringMatching(/Review this\.[^]*piped-input\.txt/u),
    });

    const connection = await connectToServer(serverSocketPath(home));
    if (!connection) throw new Error("Expected the server that the first run started");
    const trailId = (await connection.port.listTrailSummaries())[0]?.trailId ?? "";
    // Only the typed words are the user's own. The piped text is a file next to them.
    const asked = (await connection.port.getTranscript(trailId)).find((entry) => entry.kind === "message");
    expect(asked).toMatchObject({ text: "Review this.", attachments: [{ name: "piped-input.txt" }] });
    const interaction = async () => await connection.port.inspectInteraction(trailId);
    const held = run(["run", "Hold on.", "--session", trailId]);
    await vi.waitFor(async () => expect((await interaction()).phase).toBe("running"), { timeout: 25_000 });
    const queued = run(["run", "After it.", "--session", trailId]);
    const reads = [run(["inspect"]).ended(), run(["rebuild"]).ended()];
    expect((await Promise.all(reads)).map(({ code }) => code)).toEqual([0, 0]);
    await vi.waitFor(async () => expect((await interaction()).pending).toHaveLength(1), { timeout: 25_000 });
    expect((await interaction()).phase).toBe("running");

    held.child.kill("SIGTERM");
    await expect(held.ended()).resolves.toMatchObject({ code: 130 });
    await expect(queued.ended()).resolves.toMatchObject({
      code: 1,
      output: expect.stringContaining("The queue of this session was paused"),
    });
    const cut = run(["run", "Hold again."]);
    await vi.waitFor(
      async () =>
        expect((await connection.port.listTrailSummaries()).some(({ status }) => status === "running")).toBe(
          true,
        ),
      { timeout: 25_000 },
    );
    connection.close();
    const status = await run(["server", "status"]).ended();
    process.kill(Number(/Process: (\d+)/u.exec(status.output)?.[1]), "SIGKILL");
    await expect(cut.ended()).resolves.toMatchObject({
      code: 1,
      output: expect.stringContaining("Lost the Noesis server."),
    });
  }, 90_000);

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
