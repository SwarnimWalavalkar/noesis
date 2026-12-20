#!/usr/bin/env node
import { createConditionalObject } from "@noesis/domain";
import { createWorkspaceStore } from "@noesis/workspace";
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
  type ResolvedNoesisConfig,
  resolveNoesisConfig,
  updateNoesisConfig,
} from "@noesis/config";
import { connectToServer } from "@noesis/client";
import { hasErrorCode, type NoesisClientPort, type UnattendedState } from "@noesis/protocol";
import {
  createPiModelServices,
  createPiSkillLibrary,
  listPiModelRoutes,
  NOESIS_PROVIDER_IDS,
  preparePiModelSelection,
  type PiAuthOperations,
} from "@noesis/runtime-pi";
import {
  describeTrigger,
  OnboardingInterruptedError,
  type OnboardingSurface,
  pickStartupNote,
  runNoesisOnboardingTui,
  startNoesisTui,
  type TuiServer,
} from "@noesis/tui";
import { createBrowserUrlOpener } from "./browser-auth.ts";
import { runFirstLaunchOnboarding, shouldAutoOnboard } from "./onboarding.ts";
import { createSurfaceAuthCallbacks, promptsFromSurface } from "./prompt-surface.ts";
import { type Choose, chooseProject, clientAgent, openSession } from "./client-session.ts";
import { createApplicationHost } from "./host.ts";
import { runPrompt, type Prompt } from "./run-prompt.ts";
import { readTrailState } from "./runtime-composition.ts";
import { findServer, serve, serversAreSupported, serverStatus, startServer, stopServer } from "./serve.ts";
import { resolveListenAddress, serverUrl } from "./server-address.ts";
import { createServerTokens } from "./server-tokens.ts";
import { prepareNoesisBuiltInSkills } from "./noesis-skill.ts";
import { readReflectionStatus } from "./reflection.ts";
import { WebhookSecretNameSchema } from "./trigger-files.ts";
import { createWebhookSecrets, webhookSecretVariable } from "./webhook-secrets.ts";
import { checkForUpdate, NOESIS_VERSION, updateNoesis } from "./update.ts";
import { type CliInput, parseArgs } from "./cli-args.ts";
import { computeLearningReport, formatLearningReport } from "./learning-report.ts";
const CLI_HELP = `Noesis

Usage:
  noesis [tui] [--home PATH] [--trust-workspace] [agent options]
  noesis [tui] --continue [--home PATH] [agent options]
  noesis [tui] --resume [SESSION_ID] [--home PATH] [agent options]
  noesis run ["PROMPT"] [--continue | --session SESSION_ID] [--home PATH] [agent options]
  noesis serve [--listen HOST:PORT [--allow-any-address]] [--webhooks HOST:PORT] [--home PATH] [agent options]
  noesis server status|stop [--home PATH]
  noesis server token [--new] [--home PATH]
  noesis server login URL [--home PATH]
  noesis triggers|pause|resume [--server URL] [--home PATH]
  noesis triggers secret NAME [--remove] [--home PATH]
  noesis reflect [--dry-run [--since DATE]] [--server URL] [--home PATH]
  noesis onboard [--home PATH]
  noesis inspect|rebuild [--home PATH] [agent options]
  noesis config init [--home PATH]
  noesis config show|set [--home PATH] [agent options]
  noesis config set --listen HOST:PORT|off [--home PATH]
  noesis config set --webhooks HOST:PORT|off [--home PATH]
  noesis auth status|login|logout [PROVIDER] [--home PATH]
  noesis skills list [--workspace] [--trust-workspace] [--home PATH]
  noesis skills install|remove SOURCE [--workspace] [--trust-workspace] [--home PATH]
  noesis skills update [SOURCE] [--workspace] [--trust-workspace] [--home PATH]
  noesis learning report [--days N] [--home PATH]
  noesis update
  noesis help
  noesis --version

Updates:
  noesis update               Install the newest release on your current npm channel globally
  NOESIS_NO_UPDATE_CHECK=1     Disable the background startup update check

Session startup:
  noesis                       Start a new independent session
  noesis --continue            Resume the most recently active session of this directory
  noesis --resume              Choose a prior session of this directory interactively
  noesis --resume SESSION_ID   Resume that exact prior session

One prompt without the terminal interface:
  noesis run "PROMPT"          Print the answer to one prompt in this directory, then exit
  git diff | noesis run        Read the prompt from standard input
  git diff | noesis run "PROMPT"   Send the input after the prompt
  It exits with 0 when the turn completed, 1 when it failed and 130 when it was interrupted.

Server:
  noesis and noesis run start a server in the background when none runs for this home, and use it.
  It serves every project, and its sessions keep running when a terminal closes.
  noesis server status         Show whether it runs
  noesis server stop           Stop it. The next noesis starts a new one
  noesis serve                 Run it in this terminal instead
  --standalone                 Run everything in this process, without a server

Triggers:
  noesis triggers              List what runs on a schedule or when a webhook arrives, when it runs
                               next and how it last went. Each one is a file in the home's triggers
                               directory
  noesis pause                 Stop everything triggers started, and start nothing more
  noesis resume                Let triggers run again
  Triggers run while the server does.

Webhooks:
  noesis config set --webhooks 127.0.0.1:PORT   Take webhooks there, from the next server start on.
                               \`off\` forgets it. \`tailscale funnel PORT\` makes it reachable from the
                               internet, and senders use https://YOUR-MACHINE/hooks/TRIGGER
  noesis serve --webhooks HOST:PORT   The same for one server in this terminal
  noesis triggers secret NAME  Ask for the secret that a trigger file names, or read it from standard
                               input, and keep it. --remove forgets it. The environment variable
                               NOESIS_WEBHOOK_SECRET_NAME of the server replaces it

Reflection:
  noesis reflect               Look for lessons in the turns since the last reflection, now. It also
                               runs once a day, as its file triggers/reflect.md in the home says
  noesis reflect --dry-run     Carry out none of its decisions. Print them next to what reflection after
                               each turn recorded for the same turns. --since DATE chooses the turns

Other devices:
  noesis config set --listen HOST:PORT   Also serve your other devices, from the next server start on.
                                    Use this computer's Tailscale address, which
                                    \`tailscale ip -4\` prints. \`off\` forgets it
  noesis serve --listen HOST:PORT   The same for one server in this terminal
  noesis server token               Print the token those devices need. --new replaces it
  noesis server login URL           On the other device, once: ask for that token and keep it
  --server URL                      On the other device: use that server, with noesis or noesis run.
                                    NOESIS_SERVER_TOKEN replaces the kept token

Agent options:
  --provider ID              openai-codex, anthropic, openrouter, opencode, or opencode-go
                             Pair with --model when changing providers
  --model ID                 Model (Codex default: gpt-5.6-sol)
  --thinking-level LEVEL     Reasoning level (default: high)

Home:
  Defaults to ~/.noesis.
  --home PATH overrides NOESIS_HOME.

Workspace trust:
  --trust-workspace  Load the skills and MCP servers this directory selects. The server trusts the
                     directory until it stops.

The latest session is ordered by last activity, then full trail ID ascending on ties.
A session still marked running is not recovered or resumed automatically.
Unknown options, conflicting startup arguments, and trailing operands are rejected.`;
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
  const library = createPiSkillLibrary({
    cwd: process.cwd(),
    agentDirectory: join(input.home, "agent"),
    workspaceTrusted: input.workspaceTrusted,
    builtInSkills: await prepareNoesisBuiltInSkills(input.home),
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
  throw new Error("Unknown skills command. Use skills list, install, update, or remove.");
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
/** Starts the server of this home with what this terminal was given. */
async function startHomeServer(
  input: CliInput,
  config: ResolvedNoesisConfig,
): Promise<Awaited<ReturnType<typeof startServer>>> {
  const { provider, model, thinkingLevel } = config.agent;
  return await startServer(
    input.home,
    (await hasConfig(input.home))
      ? []
      : ["--provider", provider, "--model", model, "--thinking-level", thinkingLevel],
  );
}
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
      return { port: host, close: host.shutdown, attached: false };
    }
    server = await startHomeServer(input, config);
  }
  const { port, close, followPresence } = server;
  const start = async (): Promise<void> => {
    const config = await resolveNoesisConfig({ home: input.home, cli: input.overrides });
    // The connection this terminal already has finds the new server by itself.
    ((await findServer(input.home)) ?? (await startHomeServer(input, config))).close();
  };
  return { port, close: async () => close(), attached: true, server: { followPresence, start } };
}
/** What can differ between this terminal and a server that started before it. */
async function serverNotice(
  home: string,
  port: NoesisClientPort,
  provider: string,
): Promise<string | undefined> {
  const status = await serverStatus(home);
  if (status && status.version !== NOESIS_VERSION)
    return `The running server is Noesis ${status.version} and this is ${NOESIS_VERSION}. Run noesis server stop, then noesis, to use it`;
  if ((await port.providerAuthStatus(provider)).configured) return undefined;
  const here = await (await createPiModelServices(home)).auth.status(provider);
  return here.source === "environment"
    ? `The running server was started without the ${provider} key of this terminal. Run noesis server stop, then noesis, to use it`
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
    const notice =
      attached && !remote
        ? await serverNotice(input.home, port, agent.provider).catch(() => undefined)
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
/** Runs `noesis triggers`, `noesis pause`, and `noesis resume`. */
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
    for (const { sessionId, trigger } of unread)
      if (sessionId === undefined && trigger !== undefined) await port.markTriggerRead(trigger);
  } finally {
    await close();
  }
}
/** Runs `noesis triggers secret`. Only this computer keeps the secret, and nothing prints it. */
async function runTriggerSecret(input: CliInput): Promise<void> {
  const name = WebhookSecretNameSchema.safeParse(input.secretName);
  if (!name.success)
    throw new Error(`The name of a secret ${name.error.issues[0]?.message ?? "is not valid"}.`);
  const secrets = createWebhookSecrets(input.home);
  if (input.remove) {
    await secrets.remove(name.data);
    console.log(`Forgot the secret ${name.data}.`);
    return;
  }
  const save = async (given: string): Promise<void> => {
    const secret = given.trim();
    if (!secret) throw new Error("The secret is empty.");
    await secrets.save(name.data, secret);
  };
  if (process.stdin.isTTY)
    await runSetupSurface(async (surface) => await save(await surface.secret(`Secret ${name.data}`)), {
      subtitle: "webhook secret",
      cancelMessage: "Cancelled; no secret was kept.",
      requiresTerminal: "This asks for the secret. Pipe it in to set it without a terminal.",
    });
  else await save(await text(process.stdin));
  const variable = webhookSecretVariable(name.data);
  console.log(
    `Kept the secret ${name.data}. It counts from the next delivery on, unless the server was started with ${variable}.`,
  );
}
const DRY_RUN_POLL_MS = 1_000;
/** Runs `noesis reflect`. Only a dry run is waited for, because its result is what it prints. */
async function runReflect(input: CliInput, notes: ClientNotes): Promise<void> {
  const { port, close, attached } = await openPort(input, notes);
  try {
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
async function runServerCommand(input: CliInput): Promise<void> {
  const { home } = input;
  if (input.subcommand === "stop") {
    console.log(
      (await stopServer(home)) ? "Stopped the Noesis server." : `No Noesis server runs for ${home}.`,
    );
    return;
  }
  if (input.subcommand === "token") {
    const tokens = createServerTokens(home);
    console.log(await (input.newToken ? tokens.renew() : tokens.own()));
    if (input.newToken && (await serverStatus(home))?.url !== undefined)
      console.error("The running server takes it when it starts again: `noesis server stop`.");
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
  const status = await serverStatus(home);
  if (!status) {
    console.log(`No Noesis server runs for ${home}.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    [
      `Noesis ${status.version} is serving ${home}`,
      `Process: ${String(status.pid)}, since ${status.startedAt}`,
      ...(status.url === undefined ? [] : [`Other devices: ${status.url}`]),
      ...(status.webhooksUrl === undefined ? [] : [`Webhooks: ${status.webhooksUrl}/hooks/NAME`]),
    ].join("\n"),
  );
}
async function hasConfig(home: string): Promise<boolean> {
  const loaded = await readNoesisConfig(home);
  if (!loaded.ok) throw loaded.error;
  return loaded.value.raw !== undefined;
}
async function main(): Promise<void> {
  const input = parseArgs(process.argv.slice(2));
  const startupNote = pickStartupNote();
  if (input.args.includes("--help") || input.command === "help") {
    console.log(CLI_HELP);
    return;
  }
  if (input.args.includes("--version")) {
    console.log(NOESIS_VERSION);
    return;
  }
  if (input.command === "update") {
    await updateNoesis();
    const server = await serverStatus(input.home).catch(() => undefined);
    if (server) console.log("The running server keeps its old version until `noesis server stop`.");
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
    await runServerCommand(input);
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
  if (input.command === "triggers" && input.subcommand === "secret") {
    await runTriggerSecret(input);
    return;
  }
  if (["triggers", "pause", "resume"].includes(input.command)) {
    await runTriggers(input, { startupNote, updateNotice });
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
