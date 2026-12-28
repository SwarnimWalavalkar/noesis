#!/usr/bin/env node
import { createConditionalObject } from "@noesis/domain";
import { createWorkspaceStore, REFLECTION_TRIGGER } from "@noesis/workspace";
// Imported first so the filter is installed before any module can emit a load-time warning.
import "./process-warnings.ts";
import { once } from "node:events";
import { fstatSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import {
  initializeNoesisConfig,
  readNoesisConfig,
  resolveNoesisConfig,
  updateNoesisConfig,
} from "@noesis/config";
import { connectToServer, requestServerSecrets } from "@noesis/client";
import { homeKey } from "@noesis/credentials";
import {
  hasErrorCode,
  type NoesisClientPort,
  type ServerSecretsReply,
  type ServerSecretsRequest,
  parseIntegrationSetting,
  type UnattendedState,
} from "@noesis/protocol";
import {
  createPiModelServices,
  createPiSkillLibrary,
  listPiModelRoutes,
  NOESIS_PROVIDER_IDS,
  preparePiModelSelection,
  type PiAuthOperations,
} from "@noesis/runtime-pi";
import {
  describeCheck,
  describeTrigger,
  describeTriggerRun,
  OnboardingInterruptedError,
  type OnboardingSurface,
  pickStartupNote,
  runNoesisOnboardingTui,
  startNoesisTui,
  type TuiServer,
} from "@noesis/tui";
import { createBrowserUrlOpener } from "./browser-auth.ts";
import { protectionOf, unsealCredentialFiles } from "./credential-files.ts";
import { runFirstLaunchOnboarding, shouldAutoOnboard } from "./onboarding.ts";
import { createSurfaceAuthCallbacks, promptsFromSurface } from "./prompt-surface.ts";
import { type Choose, chooseProject, clientAgent, openSession } from "./client-session.ts";
import { createApplicationHost } from "./host.ts";
import { runPrompt, type Prompt } from "./run-prompt.ts";
import { readTrailState } from "./runtime-composition.ts";
import { helpFor } from "./help.ts";
import { findServer, serve, serversAreSupported, serverStatus } from "./serve.ts";
import { resolveListenAddress, serverUrl } from "./server-address.ts";
import {
  describeSurface,
  runServerCommand,
  serverToUpdate,
  startHomeServer,
  versionDifference,
} from "./server-commands.ts";
import { serverSocketPath } from "./server.ts";
import { createServerTokens } from "./server-tokens.ts";
import { prepareNoesisBuiltInSkills } from "./noesis-skill.ts";
import { readReflectionStatus } from "./reflection.ts";
import { createSkillSettings } from "./skill-settings.ts";
import { homeOptionFor } from "./unattended.ts";
import { createIntegrations, type Integrations } from "./integrations.ts";
import { createSecrets, isOverridden, SECRETS_FILE, SecretNameSchema, secretVariable } from "./secrets.ts";
import { checkForUpdate, NOESIS_VERSION, updateNoesis } from "./update.ts";
import { type CliInput, parseArgs } from "./cli-args.ts";
import { computeLearningReport, formatLearningReport } from "./learning-report.ts";
const openAuthUrl = createBrowserUrlOpener({
  enabled: process.env["NOESIS_DISABLE_BROWSER_OPEN"] !== "1",
});
function surfaceAuthCallbacks(surface: OnboardingSurface) {
  return createSurfaceAuthCallbacks(surface, {
    openUrl: openAuthUrl,
  });
}
function requireInteractiveTerminal(message: string): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(message);
}
async function runSetupSurface<T>(
  run: (surface: OnboardingSurface) => Promise<T>,
  options: {
    readonly subtitle: string;
    readonly cancelMessage: string;
    readonly requiresTerminal: string;
    readonly startupNote?: string;
    readonly updateNotice?: Promise<string | undefined>;
  },
): Promise<T> {
  requireInteractiveTerminal(options.requiresTerminal);
  try {
    return await runNoesisOnboardingTui(
      run,
      createConditionalObject({ subtitle: options.subtitle })
        .addOptional(options.updateNotice ? { updateNotice: options.updateNotice } : undefined)
        .addOptional(options.startupNote ? { startupNote: options.startupNote } : undefined)
        .finish(),
    );
  } catch (error) {
    if (!(error instanceof OnboardingInterruptedError)) throw error;
    console.error(options.cancelMessage);
    // The setup terminal is in raw mode, so Ctrl+C arrives as input rather than SIGINT. An
    // interrupted sign-in can leave its local OAuth listener holding the event loop open.
    process.exit(1);
  }
}
function hasExplicitAgentSettings(input: CliInput): boolean {
  return (
    Object.values(input.overrides).some((value) => value !== undefined) ||
    ["NOESIS_PROVIDER", "NOESIS_MODEL", "NOESIS_THINKING_LEVEL"].some(
      (name) => process.env[name] !== undefined,
    )
  );
}
async function runOnboarding(
  input: CliInput,
  startupNote?: string,
  updateNotice?: Promise<string | undefined>,
): Promise<void> {
  const services = await createPiModelServices(input.home);
  await runSetupSurface(
    async (surface) =>
      await runFirstLaunchOnboarding({
        home: input.home,
        prompts: promptsFromSurface(surface),
        auth: services.auth,
        authCallbacks: surfaceAuthCallbacks(surface),
        modelRoutes: listPiModelRoutes(services.catalog),
        validateModelSelection: (selection) => preparePiModelSelection(services.catalog, selection),
      }),
    createConditionalObject({
      subtitle: "first-launch setup",
      cancelMessage: "Setup cancelled; no configuration was written.",
      requiresTerminal:
        "First-launch onboarding requires an interactive terminal. Run `noesis config init` for non-interactive setup.",
    })
      .addOptional(updateNotice ? { updateNotice } : undefined)
      .addOptional(startupNote ? { startupNote } : undefined)
      .finish(),
  );
}
async function runAuth(input: CliInput, auth: PiAuthOperations): Promise<void> {
  const action = input.subcommand ?? "status";
  const provider = input.authProvider;
  if (action === "status") {
    const providers = provider ? [provider] : NOESIS_PROVIDER_IDS;
    console.log(JSON.stringify(await Promise.all(providers.map((id) => auth.status(id))), null, 2));
    return;
  }
  const selected = provider ?? "openai-codex";
  if (action === "login") {
    await runSetupSurface(
      async (surface) => {
        const status = await auth.login(selected, surfaceAuthCallbacks(surface));
        surface.note(`Authenticated ${status.provider} via ${status.source}.`);
        return status;
      },
      {
        subtitle: "sign in",
        cancelMessage: "Sign-in cancelled; no credentials were written.",
        requiresTerminal: "Authentication requires an interactive terminal.",
      },
    );
    return;
  }
  if (action === "logout") {
    await auth.logout(selected);
    console.log(`Removed stored credentials for ${selected}.`);
    return;
  }
  throw new Error("Unknown auth command. Use auth login, auth status, or auth logout.");
}
async function runConfig(input: CliInput): Promise<void> {
  const action = input.subcommand ?? "show";
  if (action === "show") {
    console.log(
      JSON.stringify(await resolveNoesisConfig({ home: input.home, cli: input.overrides }), null, 2),
    );
    return;
  }
  if (action === "init") {
    console.log(`Initialized ${await initializeNoesisConfig(input.home)}`);
    return;
  }
  if (action === "set") {
    if (Object.values(input.overrides).some((value) => value !== undefined)) {
      const current = await resolveNoesisConfig({ home: input.home, env: {} });
      const selection = {
        provider: input.overrides.provider ?? current.agent.provider,
        model: input.overrides.model ?? current.agent.model,
      };
      const services = await createPiModelServices(input.home);
      preparePiModelSelection(services.catalog, selection);
    }
    const [listen, webhooks] = [input.listen, input.webhooks].map((value) =>
      value === "off" ? null : value,
    );
    if (listen) await resolveListenAddress(listen, false);
    if (webhooks) await resolveListenAddress(webhooks, true);
    const patch = createConditionalObject({ agent: input.overrides })
      .addOptional(listen === undefined ? undefined : { server: { listen } })
      .addOptional(webhooks === undefined ? undefined : { webhooks: { listen: webhooks } })
      .finish();
    console.log(JSON.stringify(await updateNoesisConfig(input.home, patch), null, 2));
    return;
  }
  throw new Error("Unknown config command. Use config show, config init, or config set.");
}
async function runSkills(input: CliInput): Promise<void> {
  const settings = createSkillSettings(input.home);
  const library = createPiSkillLibrary({
    cwd: process.cwd(),
    agentDirectory: join(input.home, "agent"),
    workspaceTrusted: input.workspaceTrusted,
    builtInSkills: await prepareNoesisBuiltInSkills(input.home),
    readDisabled: settings.readDisabled,
    readExtraSkills: integrationsFor(input).skills,
  });
  const action = input.subcommand ?? "list";
  if (action === "list") {
    const snapshot = await library.snapshot();
    console.log(
      JSON.stringify(
        {
          skills: snapshot.skills.map(({ content: _content, ...skill }) => skill),
          diagnostics: snapshot.diagnostics,
          packages: library.configured(),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (action === "install") {
    if (!input.skillSource) throw new Error("skills install requires a source");
    await library.install(input.skillSource, input.skillScope ?? "personal");
    console.log(`Installed ${input.skillSource} for ${input.skillScope ?? "personal"} use.`);
    return;
  }
  if (action === "remove") {
    if (!input.skillSource) throw new Error("skills remove requires a source");
    const removed = await library.remove(input.skillSource, input.skillScope ?? "personal");
    console.log(removed ? `Removed ${input.skillSource}.` : `${input.skillSource} was not configured.`);
    return;
  }
  if (action === "update") {
    await library.update(input.skillSource, input.skillScope ?? "personal");
    console.log(input.skillSource ? `Updated ${input.skillSource}.` : "Updated configured skill packages.");
    return;
  }
  if (action === "enable" || action === "disable") {
    const name = input.skillSource ?? "";
    await settings.setEnabled(
      await library.folders(),
      name,
      input.skillScope ?? "personal",
      action === "enable",
    );
    console.log(`Turned ${name} ${action === "enable" ? "on" : "off"}.`);
    return;
  }
  throw new Error("Unknown skills command. Use skills list, install, enable, disable, update, or remove.");
}
const integrationsFor = (input: CliInput): Integrations =>
  createIntegrations({
    home: input.home,
    projectDirectory: process.cwd(),
    projectTrusted: input.workspaceTrusted,
    cwd: process.cwd(),
  });
/** A running server takes a change up before its next turn. */
async function runIntegrations(input: CliInput): Promise<void> {
  const integrations = integrationsFor(input);
  const { target = "", key = "", value } = input.integration ?? {};
  const action = input.subcommand ?? "list";
  if (action === "list") {
    const installed = (await integrations.contents()).map(
      ({ configKey: _key, isReadable: _readable, ...integration }) => integration,
    );
    console.log(JSON.stringify({ installed, available: await integrations.available() }, null, 2));
    return;
  }
  if (action === "install" || action === "update") {
    const { name, skills, programs, servers, surface, settings, problem } = await integrations.install(
      target,
      {
        update: action === "update",
      },
    );
    console.log(
      [
        `${action === "update" ? "Updated" : "Installed"} ${name}.`,
        ...(skills.length === 0 ? [] : [`  Skills: ${skills.join(", ")}`]),
        ...(programs.length === 0 ? [] : [`  Programs: ${programs.join(", ")}`]),
        ...servers.map(
          (server) =>
            `  MCP server ${server.name}: ${server.runs}${server.replaced ? " (not used, because you configured one of the same name)" : ""}`,
        ),
        ...(surface === null
          ? []
          : [
              `  Surface: the server runs ${surface.runs}. \`noesis surfaces${homeOptionFor(input.home)}\` shows it, and \`noesis surfaces owner ${name} ID${homeOptionFor(input.home)}\` says which account there is you.`,
            ]),
        ...(settings.length === 0
          ? []
          : [`  Settings: ${settings.map((setting) => setting.key).join(", ")}`]),
        ...(problem === null ? [] : [`  Problem: ${problem}`]),
        ...(servers.length > 0 && action === "install"
          ? ["Ask Noesis to sign in to it, or use /mcp in a session."]
          : []),
      ].join("\n"),
    );
    return;
  }
  if (action === "remove") {
    await integrations.remove(target);
    console.log(`Removed ${target}.`);
    return;
  }
  const found = await integrations.find(target, input.skillScope === "workspace" ? "project" : "global");
  if (action === "enable" || action === "disable") {
    await integrations.configure(found, { enabled: action === "enable" });
    console.log(`Turned ${target} ${action === "enable" ? "on" : "off"}.`);
    return;
  }
  const type = found.settings.find((setting) => setting.key === key)?.type ?? "string";
  const changed = await integrations.configure(found, {
    settings: { [key]: value === undefined ? null : parseIntegrationSetting(type, value) },
  });
  const now = changed.settings.find((setting) => setting.key === key)?.value ?? null;
  console.log(`${key} of ${target} is ${now === null ? "not set" : JSON.stringify(now)}.`);
}
const noConfigError = (): Error =>
  new Error(
    "No Noesis config found. Run `noesis onboard` in an interactive terminal or `noesis config init` for non-interactive setup.",
  );
interface ClientNotes {
  readonly startupNote: string;
  readonly updateNotice: Promise<string | undefined>;
}
interface OpenedPort {
  readonly port: NoesisClientPort;
  readonly close: () => Promise<void>;
  /** The server goes on without this program. */
  readonly attached: boolean;
  /** That server, for a terminal that has to notice when it goes away. */
  readonly server?: TuiServer;
}
async function connectToOtherDevice(home: string, url: string, given?: string): Promise<OpenedPort> {
  const token = given ?? (await createServerTokens(home).read(url));
  if (!token) throw new Error(`Run \`noesis server login ${url}\` once to use this server.`);
  const { port, close, followPresence } = await connectToServer({ url, token }).catch((cause: unknown) => {
    if (!hasErrorCode(cause, "unauthorized")) throw cause;
    throw new Error(
      `${url} doesn't accept this token. \`noesis server token\` prints the right one there, and \`noesis server login ${url}\` keeps it here.`,
    );
  });
  return { port, close: async () => close(), attached: true, server: { followPresence } };
}
/** What a new server has to be told about the agent, because its home has no configuration. */
async function serverAgentOptions(input: CliInput): Promise<readonly string[]> {
  if (await hasConfig(input.home)) return [];
  if (!hasExplicitAgentSettings(input)) throw noConfigError();
  const { agent } = await resolveNoesisConfig({ home: input.home, cli: input.overrides });
  return ["--provider", agent.provider, "--model", agent.model, "--thinking-level", agent.thinkingLevel];
}
/** How long quitting with --standalone lets a turn finish its step. */
const QUIT_TIMEOUT_MS = 5_000;
/** Finds the runtime this program uses: a server elsewhere, the one of this home, or its own. */
async function openPort(input: CliInput, notes: ClientNotes): Promise<OpenedPort> {
  if (input.server !== undefined)
    return await connectToOtherDevice(
      input.home,
      serverUrl(input.server),
      process.env["NOESIS_SERVER_TOKEN"],
    );
  const standalone = input.standalone || !serversAreSupported;
  // Looked for before any setup, because a server already has its configuration.
  let server = await findServer(input.home);
  if (server && standalone) {
    server.close();
    throw new Error(
      `A Noesis server is running for ${input.home}. Leave out --standalone to use it, or stop it first with \`noesis server stop\`.`,
    );
  }
  if (!server) {
    if (!(await hasConfig(input.home)) && !hasExplicitAgentSettings(input)) {
      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      if (!shouldAutoOnboard({ ...input, configExists: false, interactive, hasExplicitAgentSettings: false }))
        throw noConfigError();
      await runOnboarding(input, notes.startupNote, notes.updateNotice);
    }
    const config = await resolveNoesisConfig({ home: input.home, cli: input.overrides });
    if (standalone) {
      // Triggers belong to a program that stays. One that prints an answer would end them with itself.
      const host = await createApplicationHost(config, { triggers: { fire: input.command === "tui" } });
      let closing: Promise<unknown> | undefined;
      const close = async (): Promise<void> => {
        // A turn that runs goes on the next time this home is opened. `noesis run` has nothing to wait for.
        closing ??= input.command === "tui" ? host.drain({ timeoutMs: QUIT_TIMEOUT_MS }) : Promise.resolve();
        try {
          await closing;
        } finally {
          await host.shutdown();
        }
      };
      return { port: host, close, attached: false };
    }
    server = await startHomeServer(input.home, await serverAgentOptions(input));
  }
  const { port, close, followPresence } = server;
  const start = async (): Promise<void> => {
    // The connection this terminal already has finds the new server by itself.
    (
      (await findServer(input.home)) ?? (await startHomeServer(input.home, await serverAgentOptions(input)))
    ).close();
  };
  return { port, close: async () => close(), attached: true, server: { followPresence, start } };
}
/** What can differ between this terminal and a server that started before it. */
async function serverNotice(
  home: string,
  port: NoesisClientPort,
  provider: string,
  remote: boolean,
): Promise<string | undefined> {
  // A server on another device says its release only in its state, and one that is older has none.
  const version = remote
    ? (await port.readServerState().catch(() => undefined))?.process.version
    : (await serverStatus(home))?.version;
  const difference = version === undefined ? undefined : versionDifference(version, remote);
  if (difference !== undefined || remote) return difference;
  if ((await port.providerAuthStatus(provider)).configured) return undefined;
  const here = await (await createPiModelServices(home)).auth.status(provider);
  return here.source === "environment"
    ? `The running server was started without the ${provider} key of this terminal. Run noesis server restart to use it`
    : undefined;
}
/** The prompt argument, with whatever is piped in next to it. Without an argument, the piped text is the prompt. */
async function readPrompt(given: string | undefined): Promise<Prompt> {
  if (given === undefined && process.stdin.isTTY)
    throw new Error('noesis run needs a prompt: noesis run "PROMPT", or pipe one in.');
  const typed = given ?? (await text(process.stdin));
  if (!typed.trim()) throw new Error("The prompt is empty.");
  const pipedInput = given === undefined ? "" : await readPipedInput();
  return pipedInput.trim() ? { text: typed, pipedInput } : { text: typed };
}
const SILENT_INPUT_MS = 3_000;
/** Reads what comes in next to a prompt argument, without hanging on an input nobody writes to. */
async function readPipedInput(): Promise<string> {
  const { stdin } = process;
  if (stdin.isTTY) return "";
  const kind = fstatSync(stdin.fd);
  if (kind.isFile()) return await text(stdin);
  if (kind.isFIFO()) {
    const notice = setTimeout(() => console.error("Waiting for the piped input to end."), SILENT_INPUT_MS);
    return await text(stdin).finally(() => clearTimeout(notice));
  }
  if (!kind.isSocket()) return "";
  // Programs that start others often give them a socket and never write to it.
  const started = await Promise.race([
    once(stdin, "readable").then(() => true),
    delay(SILENT_INPUT_MS, false),
  ]);
  if (started) return await text(stdin);
  stdin.destroy();
  return "";
}
/** Runs `noesis` and `noesis run`, which are two clients of the same port. */
async function runClient(input: CliInput, notes: ClientNotes): Promise<void> {
  const prompt = input.command === "run" ? await readPrompt(input.prompt) : undefined;
  const remote = input.server !== undefined;
  const { port, close, attached, server } = await openPort(input, notes);
  try {
    const here = remote ? undefined : process.cwd();
    if (input.workspaceTrusted && here !== undefined) await port.trustProject(here);
    const agent = clientAgent(
      await resolveNoesisConfig({ home: input.home, cli: input.overrides }),
      port.handshake.agentDefaults,
      remote,
    );
    const notice = attached
      ? await serverNotice(input.home, port, agent.provider, remote).catch(() => undefined)
      : undefined;
    if (prompt !== undefined) {
      if (notice) console.error(notice);
      process.exitCode = await runPromptInSession(
        port,
        input,
        { ...agent, directory: here },
        prompt,
        attached,
      );
      return;
    }
    const choose: Choose = async (message, choices) =>
      await runSetupSurface(async (surface) => await surface.choose(message, choices, choices[0]?.id ?? ""), {
        subtitle: remote ? port.handshake.home : "session",
        cancelMessage: "Cancelled.",
        requiresTerminal: message,
      });
    let { session } = input;
    let directory = here;
    if (session.mode === "continue" && remote) {
      // There is no directory here to go by, so it is the latest session of them all.
      const [latest] = await port.listTrailSummaries({ limit: 1 });
      if (latest) session = { mode: "resume", trailId: latest.trailId };
    }
    if (session.mode === "resume") {
      const opened = await openSession(
        port,
        session.trailId,
        async () =>
          here ?? (await chooseProject(port, "Where should this session go on?", "Nowhere", choose)),
        process.stdin.isTTY && process.stdout.isTTY ? choose : undefined,
      );
      directory ??= opened.projectRoot;
    } else if (remote)
      directory = await (session.mode === "pick"
        ? chooseProject(port, "Whose sessions?", "Every project", choose)
        : chooseProject(port, "Where should this session work?", "The home workspace", choose));
    await startNoesisTui(
      port,
      createConditionalObject({
        ...agent,
        version: NOESIS_VERSION,
        startupNote: notes.startupNote,
        updateNotice: notice === undefined ? notes.updateNotice : Promise.resolve(notice),
        openUrl: async (url: string) => {
          openAuthUrl(url);
        },
        session,
        attached,
      })
        .addOptional(directory === undefined ? undefined : { directory })
        .addOptional(attached ? undefined : { onShutdown: close })
        .addOptional(server === undefined ? undefined : { server })
        .finish(),
    );
  } finally {
    await close();
  }
}
/** The history of a trigger, or what a check of it found. */
async function printTrigger(port: NoesisClientPort, name: string, input: CliInput): Promise<void> {
  if (input.subcommand === "check") {
    const steps = await port.checkTrigger(name);
    console.log(describeCheck(steps).join("\n"));
    if (steps.some(({ ok }) => !ok)) process.exitCode = 1;
    return;
  }
  const runs = await port.listTriggerRuns(name, input.count);
  if (runs.length === 0 && !(await port.listTriggers()).some((trigger) => trigger.name === name))
    throw new Error(`There is no trigger ${name}, and none of its runs are left.`);
  console.log(
    input.json
      ? JSON.stringify(runs, null, 2)
      : runs.length === 0
        ? `${name} has not run yet.`
        : runs.map((run) => describeTriggerRun(run).join("\n")).join("\n\n"),
  );
}
/** Runs `noesis triggers`, its `runs` and `check`, `noesis pause`, and `noesis resume`. */
async function runTriggers(input: CliInput, notes: ClientNotes): Promise<void> {
  const { port, close } = await openPort(input, notes);
  try {
    if (input.command === "pause") {
      await port.pauseUnattended();
      console.log("Triggers are paused, and what they were doing has stopped. `noesis resume` goes on.");
      return;
    }
    if (input.command === "resume") {
      await port.resumeUnattended();
      console.log("Triggers run again.");
      return;
    }
    if (input.triggerName !== undefined) return await printTrigger(port, input.triggerName, input);
    const state = Promise.withResolvers<UnattendedState>();
    const unfollow = port.followUnattended(state.resolve);
    const { paused, unread } = await state.promise.finally(unfollow);
    const triggers = await port.listTriggers();
    if (paused) console.log(`All triggers are paused. ${paused.reason} \`noesis resume\` goes on.\n`);
    console.log(
      triggers.length === 0
        ? "There are no triggers. Ask Noesis to do something on a schedule or when a webhook arrives."
        : triggers.map((trigger) => describeTrigger(trigger).join("\n")).join("\n\n"),
    );
    // A run that could not even open a session has nothing else to read than what is printed here.
    for (const { sessionId, trigger } of unread) {
      if (sessionId !== undefined || trigger === undefined) continue;
      const shown = (await port.listTriggerRuns(trigger)).find((run) => run.unread && !run.sessionId);
      await port.markTriggerRead(trigger, shown?.runId);
    }
  } finally {
    await close();
  }
}
/** Runs `noesis surfaces` and `noesis surfaces owner`, through the server that runs the surfaces. */
async function runSurfaces(input: CliInput, notes: ClientNotes): Promise<void> {
  const { port, close } = await openPort(input, notes);
  try {
    if (input.surfaceOwner) {
      const { surface, owner } = input.surfaceOwner;
      await port.setSurfaceOwner(surface, owner);
      console.log(
        owner === null
          ? `${surface} has no owner now. Nothing is taken from it or sent there.`
          : `${owner} is the owner of ${surface}. Only what this account writes there is taken as yours.`,
      );
      return;
    }
    const surfaces = await port.listSurfaces();
    console.log(
      surfaces.length === 0
        ? "There are no surfaces. An integration that brings one adds it when it is installed."
        : surfaces
            .map((surface) =>
              describeSurface(surface, input.server === undefined ? homeOptionFor(input.home) : "").join(
                "\n",
              ),
            )
            .join("\n\n"),
    );
  } finally {
    await close();
  }
}
/**
 * Runs `noesis secrets`. Only this computer keeps the secrets, and nothing prints one. A running server
 * holds the key, so what it can do goes through it. Without one this program asks the key's provider.
 */
async function runSecrets(input: CliInput): Promise<void> {
  const { home } = input;
  const secrets = createSecrets(home);
  const key = homeKey(home);
  const running = serversAreSupported ? await serverStatus(home) : undefined;
  if (running && running.version !== NOESIS_VERSION && input.subcommand !== "status")
    throw new Error(
      `The running server is Noesis ${running.version} and this is ${NOESIS_VERSION}. Run \`noesis server restart\` first.`,
    );
  const viaServer = async (request: ServerSecretsRequest): Promise<ServerSecretsReply | undefined> =>
    running ? await requestServerSecrets(serverSocketPath(home), request) : undefined;
  const refuseWhileRunning = (what: string): void => {
    if (running) throw new Error(`Stop the server first with \`noesis server stop\`, so that ${what}.`);
  };
  const ask = async (
    label: string,
    read: (given: string) => Promise<void>,
    cancelled: string,
  ): Promise<void> =>
    process.stdin.isTTY
      ? await runSetupSurface(async (surface) => await read(await surface.secret(label)), {
          subtitle: "secret",
          cancelMessage: cancelled,
          requiresTerminal: "This asks for it. Pipe it in to give it without a terminal.",
        })
      : await read(await text(process.stdin));

  if (input.subcommand === "status") {
    const { sentence, problem } =
      (await viaServer({ op: "status" }))?.protection ?? protectionOf(await key.status());
    console.log(problem === undefined ? sentence : `${sentence}\nIt cannot be read now. ${problem}`);
    if (problem !== undefined) process.exitCode = 1;
    return;
  }
  if (input.subcommand === "key-export") {
    const exported = (await viaServer({ op: "export" }))?.key ?? (await key.exportKey());
    console.error(
      `This is the key of ${home}. Keep it somewhere safe, such as a password manager: with it, a copy of the home can be read on another machine. \`noesis secrets key import\` takes it there.`,
    );
    console.log(exported);
    return;
  }
  if (input.subcommand === "key-import") {
    refuseWhileRunning("no server holds the old key while it changes");
    await ask(
      "The key, as `noesis secrets key export` printed it",
      async (given) => {
        await key.importKey(given);
      },
      "Cancelled; the key was not changed.",
    );
    console.log(`Imported the key. ${(await key.status()).sentence}`);
    return;
  }
  if (input.subcommand === "unseal") {
    refuseWhileRunning("it does not seal the files again while they are written");
    const lines = await unsealCredentialFiles(home);
    console.log(
      [
        ...(lines.length === 0 ? ["No credential file of this home was sealed."] : lines),
        "An older Noesis can read them now. This version seals them again when it next writes one, and at the next server start.",
      ].join("\n"),
    );
    return;
  }
  if (input.subcommand === "list") {
    const listed =
      (await viaServer({ op: "list" }))?.secrets ??
      (await secrets.names()).map((name) =>
        createConditionalObject({ name })
          .addOptional(isOverridden(name) ? { overriddenBy: secretVariable(name) } : undefined)
          .finish(),
      );
    console.log(
      listed.length === 0
        ? `No secrets are kept in ${join(home, SECRETS_FILE)}. \`noesis secrets set NAME\` keeps one.`
        : listed
            .map(({ name, overriddenBy }) =>
              overriddenBy === undefined ? name : `${name}  (${overriddenBy} of the environment replaces it)`,
            )
            .join("\n"),
    );
    return;
  }
  const name = SecretNameSchema.safeParse(input.secretName);
  if (!name.success)
    throw new Error(`The name of a secret ${name.error.issues[0]?.message ?? "is not valid"}.`);
  if (input.subcommand === "remove") {
    if (!(await viaServer({ op: "remove", name: name.data }))) await secrets.remove(name.data);
    console.log(`Forgot the secret ${name.data}.`);
    return;
  }
  const save = async (given: string): Promise<void> => {
    const secret = given.trim();
    if (!secret) throw new Error("The secret is empty.");
    if (!(await viaServer({ op: "set", name: name.data, value: secret })))
      await secrets.save(name.data, secret);
  };
  await ask(`Secret ${name.data}`, save, "Cancelled; no secret was kept.");
  const variable = secretVariable(name.data);
  console.log(
    `Kept the secret ${name.data}. It counts from its next use, unless the server was started with ${variable}.`,
  );
}
/** Prints what the last completed reflection said, in full. */
async function printLastReflection(port: NoesisClientPort): Promise<void> {
  const runs = await port.listTriggerRuns(REFLECTION_TRIGGER);
  const last = runs.find(({ state }) => state === "completed");
  const [newest] = runs;
  if (newest && newest !== last) console.error(`The newest one: ${describeTriggerRun(newest).join(" ")}\n`);
  console.log(
    last
      ? [...describeTriggerRun(last), ...(last.text === undefined ? ["  It changed nothing."] : [])].join(
          "\n",
        )
      : "No reflection has completed yet. `noesis reflect` starts one.",
  );
}
const DRY_RUN_POLL_MS = 1_000;
/** Runs `noesis reflect`. Only a dry run is waited for, because its result is what it prints. */
async function runReflect(input: CliInput, notes: ClientNotes): Promise<void> {
  const { port, close, attached } = await openPort(input, notes);
  try {
    if (input.last) return await printLastReflection(port);
    if (!input.dryRun && !attached)
      throw new Error("A pass needs a server to run in. Start noesis and use /reflect there.");
    const started = await port.reflect(
      input.dryRun ? { dryRun: input.since === undefined ? {} : { since: input.since } } : {},
    );
    if (started.status === "nothing_new") {
      console.log("There is nothing new to reflect on.");
      return;
    }
    const { sessionId, turns } = started;
    console.error(
      `Reflecting on ${String(turns)} ${turns === 1 ? "turn" : "turns"}. Watch it with \`noesis --resume ${sessionId}\`.`,
    );
    if (!input.dryRun) return;
    // An agent of the pass may have ended just now, and its result starts another turn. So it counts
    // as over when it is twice in a row.
    let over = 0;
    let comparison: string | undefined;
    while (over < 2) {
      await delay(DRY_RUN_POLL_MS);
      comparison = await port.compareReflection(sessionId);
      over = comparison === undefined ? 0 : over + 1;
    }
    console.log(comparison);
  } finally {
    await close();
  }
}
/** The exit code a shell gives a program that lost the reader of its output. */
const BROKEN_PIPE_EXIT_CODE = 141;
const INTERRUPTING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
async function runPromptInSession(
  port: NoesisClientPort,
  { session }: CliInput,
  { directory, ...agent }: ReturnType<typeof clientAgent> & { readonly directory: string | undefined },
  prompt: Prompt,
  othersCanAttach: boolean,
): Promise<number> {
  const project = directory === undefined ? {} : { directory };
  const find = async (): Promise<string> => {
    if (session.mode === "resume") return (await port.resumeTrail(session.trailId)).trailId;
    if (session.mode !== "continue")
      return (await port.startTrail({ title: "Noesis session", ...agent, ...project })).trailId;
    const [latest] = await port.listTrailSummaries({ ...project, limit: 1 });
    if (!latest) throw new Error("There is no session to continue here.");
    return (await port.resumeTrail(latest.trailId)).trailId;
  };
  const trailId = await find();
  const interrupt = new AbortController();
  // The first signal stops the turn. A second one ends this program at once, as if unhandled.
  const stop = (): void => interrupt.abort();
  // Nobody reads the output any more, such as after `| head`. This ends like a signal, but silently.
  let outputClosed = false;
  const closeOutput = (): void => {
    outputClosed = true;
    stop();
  };
  for (const stream of [process.stdout, process.stderr]) stream.on("error", closeOutput);
  for (const signal of INTERRUPTING_SIGNALS) process.once(signal, stop);
  let answered = false;
  try {
    const exitCode = await runPrompt(
      port,
      trailId,
      prompt,
      {
        write: (part) => {
          answered = true;
          if (!outputClosed) process.stdout.write(part);
        },
        writeError: (line) => {
          if (!outputClosed) console.error(line);
        },
      },
      interrupt.signal,
      { othersCanAttach },
    );
    return outputClosed ? BROKEN_PIPE_EXIT_CODE : exitCode;
  } finally {
    if (answered && !outputClosed) process.stdout.write("\n");
    for (const signal of INTERRUPTING_SIGNALS) process.off(signal, stop);
  }
}
async function runServer(input: CliInput): Promise<void> {
  const { home } = input;
  if (input.subcommand === "token") {
    const tokens = createServerTokens(home);
    console.log(await (input.newToken ? tokens.renew() : tokens.own()));
    if (input.newToken && (await serverStatus(home))?.url !== undefined)
      console.error("The running server takes it when it starts again: `noesis server restart`.");
    return;
  }
  if (input.subcommand === "login") {
    const url = serverUrl(input.server ?? "");
    await runSetupSurface(
      async (surface) => {
        const token = (
          await surface.secret(`Token for ${url} (\`noesis server token\` prints it there)`)
        ).trim();
        await (await connectToOtherDevice(home, url, token)).close();
        await createServerTokens(home).save(url, token);
      },
      {
        subtitle: "sign in to a server",
        cancelMessage: "Cancelled; no token was kept.",
        requiresTerminal: "This asks for the token, so it needs an interactive terminal.",
      },
    );
    console.log(`Signed in. Run \`noesis --server ${url}\`.`);
    return;
  }
  await runServerCommand(input, {
    agentOptions: async () => await serverAgentOptions(input),
    hasConfig: async () => await hasConfig(home),
    connectRemote: async () =>
      await connectToOtherDevice(home, serverUrl(input.server ?? ""), process.env["NOESIS_SERVER_TOKEN"]),
  });
}
async function hasConfig(home: string): Promise<boolean> {
  const loaded = await readNoesisConfig(home);
  if (!loaded.ok) throw loaded.error;
  return loaded.value.raw !== undefined;
}
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [first] = argv;
  // Before anything else is read, because a subject such as `webhooks` is no command.
  if (first === "help" || argv.includes("--help")) {
    if (first === "help") parseArgs(argv);
    const words = argv.filter((argument) => !argument.startsWith("--"));
    console.log(helpFor(first === "help" ? words[1] : first?.startsWith("--") ? undefined : first));
    return;
  }
  const input = parseArgs(argv);
  const startupNote = pickStartupNote();
  if (input.args.includes("--version")) {
    console.log(NOESIS_VERSION);
    return;
  }
  if (input.command === "update") {
    const server = await serverToUpdate(input.home);
    await updateNoesis(
      createConditionalObject({ now: input.now })
        .addOptional(server && { server })
        .finish(),
    );
    return;
  }
  if (input.command === "config") {
    await runConfig(input);
    return;
  }
  if (input.command === "auth") {
    const services = await createPiModelServices(input.home);
    await runAuth(input, services.auth);
    return;
  }
  if (input.command === "skills") {
    await runSkills(input);
    return;
  }
  if (input.command === "integrations") {
    await runIntegrations(input);
    return;
  }
  if (input.command === "learning") {
    const { reflection } = await resolveNoesisConfig({ home: input.home, cli: {} });
    const workspace = await createWorkspaceStore(input.home);
    try {
      const status = await readReflectionStatus(workspace, input.home, reflection.mode, new Date());
      console.log(
        formatLearningReport(
          await computeLearningReport(
            workspace,
            input.sinceDays === undefined ? {} : { sinceDays: input.sinceDays },
          ),
          status,
        ),
      );
    } finally {
      workspace.close();
    }
    return;
  }
  if (input.command === "server") {
    if (input.subcommand === undefined) console.log(helpFor("server"));
    else await runServer(input);
    return;
  }
  const updateNotice =
    (input.command === "tui" || input.command === "onboard") && process.stdout.isTTY
      ? checkForUpdate()
      : Promise.resolve(undefined);
  if (input.command === "tui" || input.command === "run") {
    await runClient(input, { startupNote, updateNotice });
    return;
  }
  if (input.command === "secrets") {
    await runSecrets(input);
    return;
  }
  if (["triggers", "pause", "resume"].includes(input.command)) {
    await runTriggers(input, { startupNote, updateNotice });
    return;
  }
  if (input.command === "surfaces") {
    await runSurfaces(input, { startupNote, updateNotice });
    return;
  }
  if (input.command === "reflect") {
    await runReflect(input, { startupNote, updateNotice });
    return;
  }
  const configExists = await hasConfig(input.home);
  if (input.command === "onboard") {
    if (configExists)
      throw new Error(
        `${input.home}/config.json already exists. Use \`noesis config set\` and \`noesis auth login\` to change setup.`,
      );
    await runOnboarding(input, startupNote, updateNotice);
    return;
  }
  if (input.command === "serve" && !configExists && !hasExplicitAgentSettings(input)) throw noConfigError();
  const config = await resolveNoesisConfig({
    home: input.home,
    cli: input.overrides,
  });
  if (input.command === "serve") {
    const { listen, allowAnyAddress, webhooks } = input;
    await serve(
      config,
      createConditionalObject({ allowAnyAddress })
        .addOptional(listen === undefined ? undefined : { listen })
        .addOptional(webhooks === undefined ? undefined : { webhooks })
        .finish(),
    );
    return;
  }
  const services = await createPiModelServices(input.home);
  preparePiModelSelection(services.catalog, config.agent);
  // A server may have this home, so these open only the database and never a second runtime.
  const workspace = await createWorkspaceStore(input.home);
  try {
    if (input.command === "rebuild") {
      const documents = await workspace.search.rebuildDocuments();
      console.log(`Rebuilt ${documents.length} SQLite search documents`);
      return;
    }
    const recent = await workspace.operational.sessions.listRecent({ limit: Number.MAX_SAFE_INTEGER });
    const trails = await Promise.all(
      recent.map(
        async ({ session }) =>
          (await readTrailState(workspace, session.sessionId, config.agent.thinkingLevel)).trail,
      ),
    );
    const capabilityBindings = await workspace.capabilities.listBindings();
    console.log(JSON.stringify({ trails, capabilityBindings }, null, 2));
  } finally {
    workspace.close();
  }
}
await main().catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
});
