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
import { createServerService, serviceUnit } from "../src/server-service.ts";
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

function runNoesis(
  args: readonly string[],
  home: string,
  cwd = repositoryRoot,
  input?: string,
  environment: NodeJS.ProcessEnv = {},
) {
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
        ...environment,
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

  test("a turn whose server was killed during a tool call completes at the next start, with every effect once", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "noesis-serve-")));
    homes.push(home);
    const log = join(home, "effects");
    const effects = async (): Promise<string> => await readFile(log, "utf8").catch(() => "");
    const calls = [
      ["shell", { command: `echo one >> ${log}` }],
      ["shell", { command: `echo two >> ${log}; sleep 3` }],
      ["shell", { command: `echo three >> ${log}` }],
    ];
    const killed = runNoesis(["serve"], home);
    await killed.serves();
    const first = await connectToServer(serverSocketPath(home));
    const { trailId } = (await first?.port.startTrail({ title: "Killed" })) ?? { trailId: "" };
    await first?.port.interact(trailId, { type: "submit", text: `Call ${JSON.stringify(calls)}` });
    await vi.waitFor(async () => expect(await effects()).toBe("one\ntwo\n"), { timeout: 25_000 });
    killed.child.kill("SIGKILL");
    await killed.ended();
    first?.close();

    const server = runNoesis(["serve"], home);
    await server.serves();
    const connection = await connectToServer(serverSocketPath(home));
    await vi.waitFor(
      async () => expect((await connection?.port.inspectInteraction(trailId))?.phase).toBe("idle"),
      { timeout: 25_000 },
    );
    expect(await effects()).toBe("one\ntwo\nthree\n");
    const transcript = (await connection?.port.readSession(trailId))?.transcript ?? [];
    expect(
      transcript.map((entry) =>
        entry.kind === "message" ? entry.role : entry.kind === "action" && entry.status,
      ),
    ).toEqual(["user", "completed", "ambiguous", "system", "completed", "assistant"]);
    expect(JSON.stringify(transcript[2])).toContain("not run again");
    connection?.close();
    server.child.kill("SIGTERM");
    await expect(server.ended()).resolves.toMatchObject({ code: 0 });
  }, 90_000);

  test("an agent whose server was killed goes on at the next start, and the turn that waited for it hears its result once", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "noesis-serve-")));
    homes.push(home);
    const log = join(home, "effects");
    const effects = async (): Promise<string> => await readFile(log, "utf8").catch(() => "");
    const work = JSON.stringify([
      ["shell", { command: `echo one >> ${log}` }],
      ["shell", { command: `echo two >> ${log}; sleep 3` }],
      ["shell", { command: `echo three >> ${log}` }],
    ]);
    const source = `const child = await agents.spawn({ name: "worker", prompt: ${JSON.stringify(`Call ${work}`)} }); return await agents.wait(child);`;
    const killed = runNoesis(["serve"], home);
    await killed.serves();
    const first = await connectToServer(serverSocketPath(home));
    const { trailId } = (await first?.port.startTrail({ title: "Killed" })) ?? { trailId: "" };
    await first?.port.interact(trailId, {
      type: "submit",
      text: `Call ${JSON.stringify([["execute", { source }]])}`,
    });
    await vi.waitFor(async () => expect(await effects()).toBe("one\ntwo\n"), { timeout: 25_000 });
    killed.child.kill("SIGKILL");
    await killed.ended();
    first?.close();

    const server = runNoesis(["serve"], home);
    await server.serves();
    const connection = await connectToServer(serverSocketPath(home));
    const read = async () => (await connection?.port.readSession(trailId))?.transcript ?? [];
    const heard = async () =>
      (await read()).filter(
        (entry) =>
          entry.kind === "message" && entry.role === "user" && entry.text.includes("Task update from"),
      );
    await vi.waitFor(
      async () => {
        expect(await heard()).toHaveLength(1);
        expect((await connection?.port.inspectInteraction(trailId))?.phase).toBe("idle");
      },
      { timeout: 25_000 },
    );
    expect(await effects()).toBe("one\ntwo\nthree\n");
    expect(JSON.stringify(await read())).toContain("Do not start them again.");
    const { agents = [] } = (await connection?.port.readSubAgents(trailId)) ?? {};
    expect(agents).toMatchObject([{ name: "worker", status: "idle" }]);
    const transcript = await connection?.port.getSubAgentTranscript(trailId, agents[0]?.agentId ?? "");
    expect(
      transcript?.flatMap((entry) =>
        entry.kind === "message"
          ? [entry.role]
          : entry.kind === "action" && entry.name === "shell.run"
            ? [entry.status]
            : [],
      ),
    ).toEqual(["system", "completed", "ambiguous", "system", "completed", "assistant"]);
    connection?.close();
    server.child.kill("SIGTERM");
    await expect(server.ended()).resolves.toMatchObject({ code: 0 });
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

  test("the server starts, tells what it does, starts again with its listeners, and stops", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "noesis-serve-")));
    homes.push(home);
    const server = async (...args: string[]) => await runNoesis(["server", ...args], home, home).ended();
    expect(await server("status")).toMatchObject({
      code: 1,
      output: expect.stringContaining("`noesis server start` starts one"),
    });
    const started = await server("start", "--webhooks", "127.0.0.1:0");
    expect(started).toMatchObject({ code: 0, output: expect.stringContaining(`is serving ${home}`) });
    expect(await server("start")).toMatchObject({
      code: 0,
      output: expect.stringContaining("The server already runs."),
    });

    // A check goes the whole way of a delivery, and starts nothing.
    const triggers = async (args: readonly string[], input?: string) =>
      await runNoesis(["triggers", ...args], home, home, input).ended();
    await writeFile(
      join(home, "triggers", "deploy.md"),
      "---\nsource: webhook\nscheme: github\nsecret: deploy\n---\nSay what was deployed.\n",
    );
    expect(await triggers(["check", "deploy"])).toMatchObject({
      code: 1,
      output: expect.stringContaining("noesis secrets set deploy"),
    });
    expect(
      await runNoesis(["secrets", "set", "deploy"], home, home, "a-long-enough-secret").ended(),
    ).toMatchObject({ code: 0 });
    expect(await runNoesis(["secrets"], home, home).ended()).toMatchObject({
      code: 0,
      output: expect.stringContaining("deploy"),
    });
    expect(await triggers(["check", "deploy"])).toMatchObject({
      code: 0,
      output: expect.stringContaining("A signed test delivery arrived"),
    });
    expect(await triggers(["runs", "deploy"])).toMatchObject({
      code: 0,
      output: "deploy has not run yet.\n",
    });

    const held = runNoesis(["run", "Hold on."], home, home);
    const status = async () => {
      const { output } = await server("status", "--json");
      const facts: unknown = JSON.parse(output);
      return { facts, pid: /"pid": (\d+)/u.exec(output)?.[1] };
    };
    const before = await vi.waitFor(
      async () => {
        const { facts, pid } = await status();
        expect(facts).toMatchObject({
          running: true,
          home,
          installed: false,
          webhooksUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/u),
          turns: [{ startedBy: "person" }],
          queued: 0,
          maxConcurrent: 10,
          paused: null,
          spending: { dollars: 0 },
          approvals: 0,
          log: join(home, "logs", "server.log"),
        });
        return pid;
      },
      { timeout: 25_000 },
    );

    // The turn waits for its model for good, so it is cut there and asks again.
    expect(await server("restart", "--now")).toMatchObject({
      code: 0,
      output: expect.stringContaining("1 turn or agent goes on when the server starts again."),
    });
    expect(await held.ended()).not.toMatchObject({ code: 0 });
    const after = await status();
    expect(after.facts).toMatchObject({
      running: true,
      turns: [{ startedBy: "person" }],
      webhooksUrl: expect.any(String),
    });
    expect(after.pid).not.toBe(before);
    expect((await server("logs", "-n", "1")).output).toMatch(/^\S+ \[\d+\] Serving\n$/u);

    expect(await server("stop", "--now")).toMatchObject({ code: 0 });
    expect(await server("status", "--json")).toMatchObject({
      code: 1,
      output: expect.stringContaining('"running": false'),
    });
  }, 90_000);

  test("an update changes nothing while a turn runs, and with --now stops the server and starts it again", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "noesis-serve-")));
    homes.push(home);
    // The npm that the update finds installs nothing, so the program that starts the server is this one.
    await mkdir(join(home, "bin"));
    await writeFile(join(home, "bin", "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const update = async (...args: string[]) =>
      await runNoesis(["update", ...args], home, home, undefined, {
        PATH: `${join(home, "bin")}:${process.env["PATH"] ?? ""}`,
      }).ended();
    const status = async (): Promise<string> =>
      (await runNoesis(["server", "status"], home, home).ended()).output;
    expect(await runNoesis(["server", "start"], home, home).ended()).toMatchObject({ code: 0 });
    const before = Number(/Process: +(\d+)/u.exec(await status())?.[1]);
    const first = await connectToServer(serverSocketPath(home));
    const { trailId } = (await first?.port.startTrail({ title: "Long work" })) ?? { trailId: "" };
    await first?.port.interact(trailId, {
      type: "submit",
      text: `Call ${JSON.stringify([["shell", { command: "sleep 3" }]])}`,
    });
    await vi.waitFor(
      async () => expect((await first?.port.inspectInteraction(trailId))?.phase).toBe("running"),
      {
        timeout: 25_000,
      },
    );

    expect(await update()).toMatchObject({
      code: 1,
      output: expect.stringMatching(/the turn “Long work”[^]*Nothing was changed[^]*noesis update --now/u),
    });
    expect(Number(/Process: +(\d+)/u.exec(await status())?.[1])).toBe(before);

    expect(await update("--now")).toMatchObject({
      code: 0,
      output: expect.stringContaining("The server was stopped for that and runs the installed version now."),
    });
    first?.close();
    expect(Number(/Process: +(\d+)/u.exec(await status())?.[1])).not.toBe(before);
    // The release is the same here, so the turn that was cut off goes on in the new server.
    const connection = await connectToServer(serverSocketPath(home));
    await vi.waitFor(
      async () => expect((await connection?.port.inspectInteraction(trailId))?.phase).toBe("idle"),
      { timeout: 25_000 },
    );
    expect((await connection?.port.getTrail(trailId))?.status).not.toBe("aborted");
    connection?.close();
  }, 120_000);

  test("an installed server is started by the system, and one that was told to stop stays stopped", async () => {
    const definition = {
      home: "/Users/me/No & esis",
      userHome: "/Users/me",
      command: ["/opt/node/bin/node", "/opt/noesis/cli.js"],
      path: "/opt/node/bin:/usr/bin",
    };
    const launchd = serviceUnit({ ...definition, platform: "darwin" });
    expect(launchd?.name).toMatch(/^ai\.noesis\.server\.[0-9a-f]{8}$/u);
    expect(launchd?.directory).toBe("/Users/me/Library/LaunchAgents");
    for (const part of [
      "<string>/opt/node/bin/node</string>\n    <string>/opt/noesis/cli.js</string>\n    <string>serve</string>\n    <string>--home</string>\n    <string>/Users/me/No &amp; esis</string>",
      "<key>RunAtLoad</key>\n  <true/>",
      "<key>SuccessfulExit</key>\n    <false/>",
      "<string>/Users/me/No &amp; esis/logs/server.log</string>",
    ])
      expect(launchd?.text).toContain(part);
    expect(serviceUnit({ ...definition, home: "/Users/me/.noesis", platform: "darwin" })?.file).toBe(
      "ai.noesis.server.plist",
    );
    const systemd = serviceUnit({ ...definition, home: "/Users/me/.noesis", platform: "linux" });
    expect(systemd?.file).toBe("noesis.service");
    for (const part of [
      'ExecStart="/opt/node/bin/node" "/opt/noesis/cli.js" "serve" "--home" "/Users/me/.noesis"\n',
      "Restart=on-failure\n",
      "StandardOutput=append:/Users/me/.noesis/logs/server.log\n",
      "WantedBy=default.target\n",
    ])
      expect(systemd?.text).toContain(part);
    expect(serviceUnit({ ...definition, platform: "win32" })).toBeUndefined();

    const home = await mkdtemp(join(tmpdir(), "noesis-serve-"));
    homes.push(home);
    const calls: string[] = [];
    let stuck = false;
    const service = createServerService(home, {
      platform: "darwin",
      directory: join(home, "agents"),
      userId: 501,
      stopCheckMs: 0,
      run: async (command, args) => {
        calls.push([command, ...args.slice(0, 2)].join(" "));
        return { ok: !(stuck && args[0] === "bootout"), output: "Boot-out failed" };
      },
    });
    expect(await service.isInstalled()).toBe(false);
    await service.install();
    expect(await service.isCurrent()).toBe(true);
    expect(calls).toContain("launchctl bootstrap gui/501");
    // A server that the system still keeps stays installed, so that the user can see and stop it.
    stuck = true;
    await expect(service.uninstall()).rejects.toThrow("still installed. Boot-out failed");
    expect(await service.isInstalled()).toBe(true);
    stuck = false;
    expect(await service.uninstall()).toBe(true);
    expect(await service.isInstalled()).toBe(false);
    expect(await service.uninstall()).toBe(false);
  });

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
    process.kill(Number(/Process: +(\d+)/u.exec(status.output)?.[1]), "SIGKILL");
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
