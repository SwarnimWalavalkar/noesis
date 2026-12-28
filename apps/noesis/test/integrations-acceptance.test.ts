import { chmod, mkdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSecureMcpOAuthCredentialStore, mcpCredentialPath } from "@noesis/mcp";
import type { JsonValue } from "@noesis/domain";
import { afterEach, expect, test, vi } from "vitest";
import { controlledHome } from "./support/controlled-home.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});
const server = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/mcp/test/fixtures/server.mjs",
);
/** An integration with a skill, a server whose command names a file as it lies in the folder, and a Program. */
async function writeIntegration(directory: string, name: string, skill = "Use it."): Promise<void> {
  const write = async (path: string, content: JsonValue | string) => {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), typeof content === "string" ? content : JSON.stringify(content));
  };
  await write("integration.json", {
    name,
    description: `Works with ${name}.`,
    settings: { rooms: { type: "string[]", description: "Rooms to post in.", default: ["lobby"] } },
  });
  await write(
    `skills/${name}/SKILL.md`,
    `---\nname: ${name}\ndescription: Works with ${name}.\n---\n${skill}\n`,
  );
  await write("server.mjs", `await import(${JSON.stringify(server)});\n`);
  await write("mcp.json", {
    servers: { [name]: { type: "local", command: process.execPath, args: ["server.mjs"] } },
  });
  await write("programs/rooms/program.json", {
    name: "rooms",
    mode: "script",
    description: "Gives the rooms.",
    inputSchema: {},
    outputSchema: {},
    requiredTools: ["integrations.settings"],
  });
  await write(
    "programs/rooms/index.mjs",
    `return (await tools.integrations.settings({ name: ${JSON.stringify(name)} })).rooms;`,
  );
}
const tools = (name: string) =>
  `return (await noesis.search("mcp.${name} echo", 50)).map((tool) => tool.name).filter((tool) => tool.startsWith("mcp.${name}."));`;

test("installing an integration connects its server at once, and removing it takes all of it away", async () => {
  const { directory, root, start } = await controlledHome(cleanups);
  const folder = join(root, "demo");
  await writeIntegration(folder, "demo");
  await symlink("server.mjs", join(folder, "linked.mjs"));
  const first = await start();
  const { trailId } = await first.host.startTrail({ title: "Integrations" });
  const installed = await first.ask(
    trailId,
    "Install it.",
    `const source = await tools.integrations.install({ source: ${JSON.stringify(folder)} });
     const status = await tools.mcp.status({ scope: "global", name: "demo" });
     const echo = status.tools.find((tool) => tool.definition.name === "echo/tool");
     const said = await tools.mcp.call_tool({ tool: echo.canonicalName, identityDigest: echo.identityDigest, arguments: { value: "same turn" } });
     return { source, said: said.structuredContent };`,
  );
  expect(installed).toContain('"echoed":"same turn"');
  expect(installed).toContain("server.mjs");
  await expect(readlink(join(directory, "integrations", "demo", "linked.mjs"))).resolves.toBe("server.mjs");
  await first.host.shutdown();

  const second = await start();
  await expect(second.ask(trailId, "What is there?", tools("demo"))).resolves.toContain("mcp.demo.echo");
  await expect(
    second.ask(trailId, "Read it.", `return (await tools.skills.load({ name: "demo" })).content;`),
  ).resolves.toContain("Use it.");
  await expect(
    second.ask(
      trailId,
      "Turn its server off.",
      `return await tools.mcp.set_enabled({ scope: "global", name: "demo", enabled: false }).catch((error) => error.message);`,
    ),
  ).resolves.toContain("comes from");
  // A Program and a skill of the integration both know the settings, with the default until the user chooses.
  const rooms = `return (await tools.programs.run({ mode: "script", integration: "demo", name: "rooms", input: {} })).value;`;
  await expect(second.ask(trailId, "Rooms?", rooms)).resolves.toContain("lobby");
  await second.ask(
    trailId,
    "Choose.",
    `return await tools.integrations.configure({ name: "demo", settings: { rooms: ["kitchen"] } });`,
  );
  await expect(second.ask(trailId, "Rooms now?", rooms)).resolves.toContain("kitchen");
  await expect(
    second.ask(trailId, "In its skill?", `return (await tools.skills.load({ name: "demo" })).content;`),
  ).resolves.toMatch(/rooms.*kitchen.*Rooms to post in/u);
  await expect(
    second.ask(
      trailId,
      "Wrong.",
      `return await tools.integrations.configure({ name: "demo", settings: { rooms: 3 } }).catch((error) => error.message);`,
    ),
  ).resolves.toContain("must be a list of text");
  // An update brings the new files and keeps what the user chose.
  await writeIntegration(folder, "demo", "Use the new way.");
  await second.ask(
    trailId,
    "Update it.",
    `return await tools.integrations.install({ source: ${JSON.stringify(folder)}, update: true });`,
  );
  await expect(
    second.ask(trailId, "Updated?", `return (await tools.skills.load({ name: "demo" })).content;`),
  ).resolves.toMatch(/new way[^]*kitchen/u);
  const credentials = createSecureMcpOAuthCredentialStore(mcpCredentialPath(directory));
  await credentials.write("global:demo", { serverUrl: "https://example.com/mcp" });
  // While another integration has a server of that name, its sign-in stays.
  const twin = join(directory, "integrations", "twin");
  await writeIntegration(twin, "twin");
  await writeFile(join(twin, "mcp.json"), await readFile(join(folder, "mcp.json"), "utf8"));
  await second.ask(trailId, "Remove twin.", `return await tools.integrations.remove({ name: "twin" });`);
  await expect(credentials.read("global:demo")).resolves.toMatchObject({
    serverUrl: "https://example.com/mcp",
  });
  // It goes with the integration, also when its server cannot be used because a setting has no value.
  await writeFile(
    join(directory, "integrations", "demo", "mcp.json"),
    JSON.stringify({ servers: { demo: { type: "remote", url: "${settings.address}" } } }),
  );
  const removed = await second.ask(
    trailId,
    "Remove it.",
    `await tools.integrations.remove({ name: "demo" });
     return { status: await tools.mcp.status({ scope: "global", name: "demo" }), sources: await tools.integrations.list({}) };`,
  );
  expect(removed).toContain('"server":null');
  expect(removed).toContain('"name":"github"');
  expect(removed).not.toContain('"name":"demo"');
  await expect(second.ask(trailId, "What is left?", tools("demo"))).resolves.not.toContain("mcp.demo.echo");
  // The home had a copy, so what it was installed from is still there.
  await expect(readFile(join(folder, "integration.json"), "utf8")).resolves.toContain("demo");
  await expect(readFile(join(directory, "integrations", "demo", "integration.json"))).rejects.toThrow(
    "ENOENT",
  );
  await expect(credentials.read("global:demo")).resolves.toBeUndefined();
}, 60_000);

test("an integration in a project folder stays off until the project is trusted, and a bad one harms no other", async () => {
  const { directory, root, start } = await controlledHome(cleanups);
  const project = join(root, "project");
  await writeIntegration(join(project, ".noesis", "integrations", "cloned"), "cloned");
  // One that was put there by hand needs no install.
  await writeIntegration(join(directory, "integrations", "mine"), "mine");
  await writeIntegration(join(directory, "integrations", "broken"), "broken");
  await writeFile(join(directory, "integrations", "broken", "mcp.json"), "{ not json");
  const { host, ask } = await start();
  const { trailId } = await host.startTrail({ title: "Cloned", directory: project });
  await expect(ask(trailId, "Mine?", tools("mine"))).resolves.toContain("mcp.mine.echo");
  await expect(ask(trailId, "Cloned?", tools("cloned"))).resolves.not.toContain("mcp.cloned.echo");
  await expect(ask(trailId, "Broken?", "return await tools.integrations.list({});")).resolves.toContain(
    "invalid JSON",
  );
  await host.trustProject(project);
  await expect(ask(trailId, "Cloned now?", tools("cloned"))).resolves.toContain("mcp.cloned.echo");
}, 60_000);

test("clients see global and project integrations, and turn each on and off without losing it", async () => {
  const { directory, root, start } = await controlledHome(cleanups);
  const project = join(root, "project");
  const own = join(project, ".noesis", "integrations", "shared");
  const global = join(directory, "integrations", "shared");
  // Two of the same name, so the one of the project is used while it is on.
  await writeIntegration(own, "shared", "Project text.");
  await writeIntegration(global, "shared");
  await mkdir(join(global, "skills", "extra"));
  await writeFile(
    join(global, "skills", "extra", "SKILL.md"),
    "---\nname: extra\ndescription: Only the global one has it.\n---\nExtra text.\n",
  );
  const { host, ask } = await start();
  const { trailId } = await host.startTrail({ title: "Both", directory: project });
  const rows = async () =>
    (await host.listIntegrations(trailId)).installed.map(({ name, scope, enabled, servers }) => [
      name,
      scope,
      enabled,
      ...servers.map(({ status }) => status),
    ]);
  const turn = async (folder: string, enabled: boolean) =>
    await host.changeIntegration(trailId, { type: "configure", directory: folder, enabled });
  const text = `return (await tools.skills.load({ name: "shared" }))?.content ?? "no such skill";`;

  await expect(rows()).resolves.toEqual([
    ["shared", "global", true, "connected"],
    ["shared", "project", true, "disabled"],
  ]);
  await expect(turn(own, false)).rejects.toThrow("not trusted");
  await host.trustProject(project);
  await expect(rows()).resolves.toEqual([
    ["shared", "global", true, "overridden"],
    ["shared", "project", true, "connected"],
  ]);
  await expect(ask(trailId, "Which?", text)).resolves.toContain("Project text.");
  const extra = `return (await tools.skills.load({ name: "extra" }))?.content ?? "no such skill";`;
  await expect(ask(trailId, "Extra?", extra)).resolves.toContain("no such skill");
  await turn(own, false);
  await expect(rows()).resolves.toEqual([
    ["shared", "global", true, "connected"],
    ["shared", "project", false, "disabled"],
  ]);
  // The global one takes the place of the one that is off.
  await expect(ask(trailId, "Which now?", text)).resolves.toContain("Use it.");
  await expect(ask(trailId, "Extra now?", extra)).resolves.toContain("Extra text.");
  await ask(
    trailId,
    "Off.",
    `return await tools.integrations.configure({ name: "shared", scope: "global", enabled: false });`,
  );
  await expect(ask(trailId, "None?", text)).resolves.toContain("no such skill");
  await expect(ask(trailId, "No tools?", tools("shared"))).resolves.not.toContain("mcp.shared.echo");
  await host.shutdown();

  // It holds over a restart. config.json says it, and nothing was written into either folder.
  const config = async () => JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
  expect(await config()).toMatchObject({
    integrations: { [own]: { enabled: false }, shared: { enabled: false } },
  });
  const second = await start();
  await second.host.trustProject(project);
  const again = await second.host.listIntegrations(trailId);
  expect(again.installed.map(({ enabled }) => enabled)).toEqual([false, false]);
  await second.host.changeIntegration(trailId, { type: "configure", directory: global, enabled: true });
  expect((await config()).integrations.shared).toEqual({ enabled: true });
  await expect(second.ask(trailId, "Back?", tools("shared"))).resolves.toContain("mcp.shared.echo");
  await expect(second.host.changeIntegration(trailId, { type: "remove", directory: own })).rejects.toThrow(
    "Delete",
  );
  await expect(
    second.host.changeIntegration(trailId, { type: "install", name: "https://example.com/a.git" }),
  ).rejects.toThrow("does not come with Noesis");
  // One skill can be off while the rest of the integration is on.
  await second.ask(
    trailId,
    "Skill off.",
    `return await tools.skills.set_enabled({ name: "shared", enabled: false });`,
  );
  await expect(second.ask(trailId, "Skill gone?", text)).resolves.toContain("no such skill");
  await expect(second.ask(trailId, "Server there?", tools("shared"))).resolves.toContain("mcp.shared.echo");
  // An installed one is listed with its state, and gone from the list once it is removed.
  await second.host.changeIntegration(trailId, { type: "install", name: "github" });
  expect((await config()).integrations.github).toEqual({ enabled: true });
  await second.host.changeIntegration(trailId, {
    type: "remove",
    directory: join(directory, "integrations", "github"),
  });
  expect(Object.keys((await config()).integrations).toSorted()).toEqual([own, "shared"].toSorted());
}, 60_000);

test("a server that takes a setting is there once the setting has a value", async () => {
  const { directory, root, start } = await controlledHome(cleanups);
  const folder = join(root, "demo");
  await writeIntegration(folder, "demo");
  await writeFile(
    join(folder, "integration.json"),
    JSON.stringify({
      name: "demo",
      description: "Works with demo.",
      settings: { entry: { type: "string", description: "What to start." } },
    }),
  );
  await writeFile(
    join(folder, "mcp.json"),
    JSON.stringify({
      servers: { demo: { type: "local", command: process.execPath, args: ["${settings.entry}.mjs"] } },
    }),
  );
  const { host, ask } = await start();
  const { trailId } = await host.startTrail({ title: "Setting" });
  await expect(
    ask(
      trailId,
      "Install it.",
      `return (await tools.integrations.install({ source: ${JSON.stringify(folder)} })).problem;`,
    ),
  ).resolves.toContain("needs the setting entry");
  const set = async (entry: string | null) => {
    await host.changeIntegration(trailId, {
      type: "configure",
      directory: join(directory, "integrations", "demo"),
      settings: { entry },
    });
    const [demo] = (await host.listIntegrations(trailId)).installed;
    return [demo?.problem, demo?.servers.map(({ status }) => status)];
  };
  await expect(set("server")).resolves.toEqual([null, ["connected"]]);
  await expect(ask(trailId, "What is there?", tools("demo"))).resolves.toContain("mcp.demo.echo");
  await expect(set(null)).resolves.toEqual(["It needs the setting entry.", []]);
  const servers = join(directory, "integrations", "demo", "mcp.json");
  await writeFile(servers, (await readFile(servers, "utf8")).replace("entry", "entyr"));
  await expect(set("server")).resolves.toEqual([
    expect.stringContaining("takes the setting entyr, which integration.json does not have"),
    [],
  ]);
}, 60_000);

test("the Slack integration asks for what its app is made with", async () => {
  const folder = fileURLToPath(new URL("../integrations/slack/", import.meta.url));
  const read = async (path: string) => JSON.parse(await readFile(join(folder, path), "utf8"));
  const { oauth } = (await read("mcp.json")).servers.slack;
  const { oauth_config: app } = await read("skills/slack/references/app-manifest.json");
  expect(oauth.scope.split(" ")).toEqual(app.scopes.user);
  expect(app.redirect_urls).toEqual([oauth.redirectUri]);
});

test("the GitHub integration watches a pull request across a restart and speaks only when something is new", async () => {
  const { directory, root, seen, start } = await controlledHome(cleanups);
  // Stands in for the gh command: it answers from a file that the test changes.
  const github = join(root, "github.json");
  const command = join(root, "bin", "gh");
  await mkdir(dirname(command));
  await writeFile(
    command,
    `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const state = JSON.parse(readFileSync(${JSON.stringify(github)}, "utf8"));
const path = process.argv[3];
appendFileSync(${JSON.stringify(join(root, "looks"))}, path + "\\n");
if (state.away) process.exit(1);
const answer = path === "user" ? { login: "me" }
  : path.includes("/check-runs") ? state.checks
  : path.includes("/status") ? []
  : path.includes("/issues/") ? state.comments
  : path.includes("/reviews") ? state.reviews
  : path.includes("/comments") ? []
  : { state: "open", merged: false, title: "Fix it", html_url: "https://github.com/a/b/pull/1", head: { sha: "c0ffee" } };
// Without --paginate, gh gives the first page alone.
const page = process.argv.includes("--paginate") ? Infinity : 100;
console.log((Array.isArray(answer) ? answer.slice(0, page) : [answer]).map((entry) => JSON.stringify(entry)).join("\\n"));
`,
  );
  await chmod(command, 0o755);
  vi.stubEnv("PATH", `${dirname(command)}${delimiter}${process.env["PATH"] ?? ""}`);
  const say = async (state: Readonly<Record<string, JsonValue>>) =>
    await writeFile(github, JSON.stringify({ checks: [], comments: [], reviews: [], ...state }));
  const requests = async () => (await readFile(join(root, "looks"), "utf8").catch(() => "")).split("\n");
  const looks = async () => (await requests()).filter((path) => path === "user").length;
  await say({});

  const first = await start();
  const { trailId } = await first.host.startTrail({ title: "Watch" });
  await first.ask(trailId, "Install it.", `return await tools.integrations.install({ source: "github" });`);
  // What was installed is a copy that the user may change.
  const program = join(directory, "integrations/github/programs/watch-pull-request/program.json");
  await writeFile(program, (await readFile(program, "utf8")).replaceAll('"minimum": 1', '"minimum": 0'));
  await first.ask(
    trailId,
    "Watch it.",
    `return await tools.programs.run({ mode: "workflow", integration: "github", name: "watch-pull-request",
       input: { pull: "a/b#1", everyMinutes: 0.001, tellWhenPassed: true }, detached: true });`,
  );
  await vi.waitFor(async () => expect(await looks()).toBeGreaterThan(1), { timeout: 15_000 });
  await first.host.shutdown();
  const before = (await requests()).length;
  await say({ away: true });

  const second = await start();
  // GitHub is away, so each look asks for the pull request alone.
  await vi.waitFor(async () => expect((await requests()).length).toBeGreaterThan(before + 2), {
    timeout: 15_000,
  });
  const comment = (login: string, body: string, seconds = 1) => ({
    user: { login },
    body,
    created_at: new Date(Date.now() + seconds * 1000).toISOString(),
    html_url: `https://github.com/a/b/pull/1#${body}`,
  });
  // A cancelled check did not pass.
  const cancelled = { name: "build", status: "completed", conclusion: "cancelled", html_url: "https://x" };
  await say({ checks: [cancelled], comments: [comment("me", "My own words.", 40)] });
  const looked = await looks();
  await vi.waitFor(async () => expect(await looks()).toBeGreaterThan(looked + 1), { timeout: 15_000 });
  expect(seen).toEqual(["Install it.", "Watch it."]);
  await say({
    checks: [{ name: "lint", status: "completed", conclusion: "failure", html_url: "https://example.com" }],
    // It is older than the last one that was seen, because the lists are not read at the same moment.
    comments: [comment("someone", "Please look at this.", 20)],
    // A busy pull request, where the newest review is on the second page.
    reviews: [
      ...Array.from({ length: 100 }, () => ({ ...comment("someone", "Old."), created_at: "2020-01-01" })),
      comment("reviewer", "One more thing."),
    ],
  });
  await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 15_000 });
  expect(seen[2]).toContain('"name": "lint"');
  expect(seen[2]).toContain("Please look at this.");
  expect(seen[2]).toContain("One more thing.");
  expect(seen[2]).not.toContain("Old.");
  expect(seen[2]).toContain('"goOnWith"');
  await second.host.shutdown();
}, 90_000);
