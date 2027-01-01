import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ConfigOverrides } from "@noesis/config";
import { createConditionalObject } from "@noesis/domain";

export interface CliInput {
  readonly args: readonly string[];
  readonly command: string;
  readonly subcommand?: string;
  readonly authProvider?: string;
  readonly skillSource?: string;
  /** `integrations set NAME KEY VALUE` and what the others take. Without a value, the default counts again. */
  readonly integration?: { readonly target?: string; readonly key?: string; readonly value?: string };
  readonly skillScope?: "personal" | "workspace";
  readonly workspaceTrusted: boolean;
  readonly home: string;
  /**
   * `serve --listen HOST:PORT` also serves clients on other devices. `config set --listen` keeps the
   * address for every server of the home, and `off` there forgets it.
   */
  readonly listen?: string;
  readonly allowAnyAddress: boolean;
  /** `serve --webhooks HOST:PORT` takes webhooks there. `config set --webhooks` keeps it, or `off`. */
  readonly webhooks?: string;
  /** The secret of `secrets set NAME` and `secrets remove NAME`. */
  readonly secretName?: string;
  /** The trigger of `triggers runs NAME` and `triggers check NAME`. */
  readonly triggerName?: string;
  /** `surfaces owner NAME ID` says which account there is the user, and `--clear` in its place that none is. */
  readonly surfaceOwner?: { readonly surface: string; readonly owner: string | null };
  /** `-n`: how many lines of the log, or runs of a trigger. */
  readonly count?: number;
  /** `server logs -f` goes on with the log. */
  readonly follow: boolean;
  /**
   * `server stop --now` and `server restart --now` do not let running turns finish their step first.
   * `update --now` updates although the server is working.
   */
  readonly now: boolean;
  /** Prints data in place of text. */
  readonly json: boolean;
  /** `reflect --last` prints what the last pass reported. */
  readonly last: boolean;
  /** `server token --new` replaces the token. */
  readonly newToken: boolean;
  /** `--server URL`, or the server `server login` is for. */
  readonly server?: string;
  /** Runs everything in this process, without a server. */
  readonly standalone: boolean;
  /** The prompt of `run`. Without it, `run` reads standard input. */
  readonly prompt?: string;
  /** `learning report --days N` limits the report to the last N days. */
  readonly sinceDays?: number;
  /** `reflect --dry-run` shows what a pass would do, over the turns since this time if one is given. */
  readonly dryRun: boolean;
  readonly since?: string;
  readonly overrides: ConfigOverrides;
  readonly session:
    | {
        readonly mode: "new";
      }
    | {
        readonly mode: "pick";
      }
    | {
        readonly mode: "continue";
      }
    | {
        readonly mode: "resume";
        readonly trailId: string;
      };
}
type SessionStartup = CliInput["session"];
const COMMANDS = new Set([
  "tui",
  "run",
  "serve",
  "server",
  "triggers",
  "surfaces",
  "secrets",
  "reflect",
  "pause",
  "resume",
  "onboard",
  "inspect",
  "rebuild",
  "config",
  "auth",
  "skills",
  "integrations",
  "learning",
  "update",
  "help",
]);
const CONFIG_COMMANDS = new Set(["show", "init", "set"]);
const AUTH_COMMANDS = new Set(["status", "login", "logout"]);
/** Those that only the computer of the server itself can run. */
const LOCAL_SERVER_COMMANDS = new Set([
  "start",
  "stop",
  "restart",
  "logs",
  "install",
  "uninstall",
  "invite",
  "token",
]);
const SERVER_COMMANDS = new Set([...LOCAL_SERVER_COMMANDS, "status", "login"]);
/** Short options, and the long ones they stand for where those are valid. */
const SHORT_OPTIONS = new Map([
  ["-f", "--follow"],
  ["-n", "--count"],
]);
const SKILL_COMMANDS = new Set(["list", "install", "enable", "disable", "update", "remove"]);
const INTEGRATION_COMMANDS = new Set(["list", "install", "update", "remove", "enable", "disable", "set"]);
const SECRET_COMMANDS = new Set(["set", "list", "remove", "status", "unseal", "key"]);
// SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
const AGENT_OPTIONS = ["--provider", "--model", "--thinking-level"] as const;
// SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
const VALUE_OPTIONS = [
  "--home",
  "--days",
  "--since",
  "--listen",
  "--webhooks",
  "--server",
  "--session",
  "--count",
  ...AGENT_OPTIONS,
] as const;
// SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
const FLAG_OPTIONS = [
  "--help",
  "--version",
  "--workspace",
  "--trust-workspace",
  "--standalone",
  "--allow-any-address",
  "--new",
  "--dry-run",
  "--last",
  "--follow",
  "--json",
  "--now",
  "--clear",
] as const;
function parseSessionStartup(
  args: readonly string[],
  command: string,
): {
  readonly session: SessionStartup;
  readonly consumed: ReadonlySet<number>;
} {
  if (args.some((argument) => argument.startsWith("--resume=")))
    throw new Error("Use --resume <session-id>, with a space before the session ID");
  if (args.some((argument) => argument.startsWith("--continue=")))
    throw new Error("--continue does not accept a value");
  const resumeIndexes = args.flatMap((argument, index) => (argument === "--resume" ? [index] : []));
  const continueIndexes = args.flatMap((argument, index) => (argument === "--continue" ? [index] : []));
  if (resumeIndexes.length > 1) throw new Error("--resume may be specified only once");
  if (continueIndexes.length > 1) throw new Error("--continue may be specified only once");
  if (resumeIndexes.length > 0 && continueIndexes.length > 0)
    throw new Error("--continue and --resume are mutually exclusive");
  if (resumeIndexes.length > 0 && command !== "tui")
    throw new Error("--resume is available only with the tui command");
  if (continueIndexes.length > 0 && command !== "tui" && command !== "run")
    throw new Error("--continue is available only with the tui and run commands");
  const consumed = new Set<number>();
  const continueIndex = continueIndexes[0];
  if (continueIndex !== undefined) {
    const value = args[continueIndex + 1];
    if (command === "tui" && value !== undefined && !value.startsWith("--"))
      throw new Error("--continue does not accept a value or trailing operand");
    consumed.add(continueIndex);
    return { session: { mode: "continue" }, consumed };
  }
  const resumeIndex = resumeIndexes[0];
  const resumeValue = resumeIndex === undefined ? undefined : args[resumeIndex + 1];
  const resumeId = resumeValue && !resumeValue.startsWith("--") ? resumeValue.trim() : undefined;
  if (resumeValue !== undefined && !resumeValue.startsWith("--") && !resumeId)
    throw new Error("--resume session ID must not be empty");
  if (resumeIndex !== undefined) {
    consumed.add(resumeIndex);
    if (resumeId) consumed.add(resumeIndex + 1);
  }
  return {
    session:
      resumeIndex === undefined
        ? { mode: "new" }
        : resumeId
          ? { mode: "resume", trailId: resumeId }
          : { mode: "pick" },
    consumed,
  };
}
/** A day without a time begins at this computer's midnight. */
function parseSince(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const time = new Date(/^\d{4}-\d{2}-\d{2}$/u.test(value) ? `${value}T00:00:00` : value);
  if (Number.isNaN(time.getTime()))
    throw new Error("--since must be an ISO date such as 2026-01-31 or 2026-01-31T09:00:00Z");
  return time.toISOString();
}
export function parseArgs(argv: readonly string[]): CliInput {
  const given = argv[0] === "--" ? argv.slice(1) : argv;
  const args =
    given[0] === "server" || given[0] === "triggers"
      ? given.map((argument) => SHORT_OPTIONS.get(argument) ?? argument)
      : given;
  const command = args[0] === undefined || args[0].startsWith("--") ? "tui" : args[0];
  if (!COMMANDS.has(command))
    throw new Error(
      `Unknown command ${command}. Use tui, run, serve, server, triggers, surfaces, secrets, reflect, pause, resume, onboard, inspect, rebuild, config, auth, skills, integrations, learning, update, or help.`,
    );
  const commandIndex = command === "tui" && args[0]?.startsWith("--") ? -1 : 0;
  const consumed = new Set<number>();
  if (commandIndex === 0) consumed.add(0);
  const optionValues = new Map<string, string>();
  for (const name of VALUE_OPTIONS) {
    const indexes = args.flatMap((argument, index) => (argument === name ? [index] : []));
    if (indexes.length > 1) throw new Error(`${name} may be specified only once`);
    const index = indexes[0];
    if (index === undefined) continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
    consumed.add(index);
    consumed.add(index + 1);
    optionValues.set(name, value);
  }
  const startup = parseSessionStartup(args, command);
  for (const index of startup.consumed) consumed.add(index);
  const flags = new Set<string>();
  for (const name of FLAG_OPTIONS) {
    const indexes = args.flatMap((argument, index) => (argument === name ? [index] : []));
    if (indexes.length > 1) throw new Error(`${name} may be specified only once`);
    if (indexes[0] === undefined) continue;
    consumed.add(indexes[0]);
    flags.add(name);
  }
  const operands = args.filter((argument, index) => !consumed.has(index) && !argument.startsWith("--"));
  const unknownOption = args.find((argument, index) => !consumed.has(index) && argument.startsWith("--"));
  if (unknownOption) throw new Error(`Unknown ${command} option ${unknownOption}`);
  let subcommand: string | undefined;
  let authProvider: string | undefined;
  let skillSource: string | undefined;
  let integration: CliInput["integration"];
  let prompt: string | undefined;
  let secretName: string | undefined;
  let triggerName: string | undefined;
  let surfaceOwner: CliInput["surfaceOwner"];
  let server = optionValues.get("--server");
  if (command === "config") {
    subcommand = operands[0] ?? "show";
    if (!CONFIG_COMMANDS.has(subcommand))
      throw new Error("Unknown config command. Use config show, config init, or config set.");
    if (operands[1]) throw new Error(`Unexpected config argument ${operands[1]}`);
  } else if (command === "auth") {
    subcommand = operands[0] ?? "status";
    if (!AUTH_COMMANDS.has(subcommand))
      throw new Error("Unknown auth command. Use auth login, auth status, or auth logout.");
    authProvider = operands[1];
    if (operands[2]) throw new Error(`Unexpected auth argument ${operands[2]}`);
  } else if (command === "skills") {
    subcommand = operands[0] ?? "list";
    if (!SKILL_COMMANDS.has(subcommand))
      throw new Error(
        "Unknown skills command. Use skills list, install, enable, disable, update, or remove.",
      );
    skillSource = operands[1];
    if ((subcommand === "install" || subcommand === "remove") && !skillSource)
      throw new Error(`skills ${subcommand} requires a package, Git, URL, or local path source`);
    if ((subcommand === "enable" || subcommand === "disable") && !skillSource)
      throw new Error(`skills ${subcommand} requires the name of a skill`);
    if (operands[2]) throw new Error(`Unexpected skills argument ${operands[2]}`);
  } else if (command === "integrations") {
    const [action = "list", target, key, value, extra] = operands;
    subcommand = action;
    if (!INTEGRATION_COMMANDS.has(action))
      throw new Error(
        "Unknown integrations command. Use integrations list, install SOURCE, update SOURCE, remove NAME, enable NAME, disable NAME, or set NAME KEY [VALUE].",
      );
    if (action !== "list" && !target)
      throw new Error(
        `integrations ${action} requires ${action === "install" || action === "update" ? "the name of one that comes with Noesis, a folder, a Git URL, or npm:PACKAGE" : "the name of an integration"}`,
      );
    if (action === "set" && !key) throw new Error("integrations set requires the name of a setting");
    const unexpected = action === "set" ? extra : action === "list" ? target : key;
    if (unexpected) throw new Error(`Unexpected integrations argument ${unexpected}`);
    integration = createConditionalObject({})
      .addOptional(target === undefined ? undefined : { target })
      .addOptional(key === undefined ? undefined : { key })
      .addOptional(value === undefined ? undefined : { value })
      .finish();
  } else if (command === "learning") {
    subcommand = operands[0] ?? "report";
    if (subcommand !== "report") throw new Error("Unknown learning command. Use learning report.");
    if (operands[1]) throw new Error(`Unexpected learning argument ${operands[1]}`);
  } else if (command === "server") {
    // Without one, it prints what there is.
    subcommand = operands[0];
    if (subcommand !== undefined && !SERVER_COMMANDS.has(subcommand))
      throw new Error(
        "Unknown server command. Use server start, stop, restart, status, logs, install, uninstall, invite, token, or login.",
      );
    if (server !== undefined && subcommand !== undefined && LOCAL_SERVER_COMMANDS.has(subcommand))
      throw new Error(
        `server ${subcommand} works only for the server of this computer. Run it on the computer that --server names.`,
      );
    if (subcommand === "login") {
      server = operands[1];
      if (!server) throw new Error("server login requires the server's address, such as http://HOST:PORT");
    } else if (operands[1]) throw new Error(`Unexpected server argument ${operands[1]}`);
    if (operands[2]) throw new Error("server login takes only an address. It asks for the token.");
  } else if (command === "secrets") {
    const [action = "list", name] = operands;
    subcommand = action;
    if (!SECRET_COMMANDS.has(action))
      throw new Error(
        "Unknown secrets command. Use secrets list, set NAME, remove NAME, status, key export, key import, or unseal.",
      );
    if (action === "key") {
      if (name !== "export" && name !== "import")
        throw new Error("Use secrets key export or secrets key import.");
      if (operands[2])
        throw new Error(
          `secrets key ${name} takes no argument. Import reads the key from standard input or asks for it.`,
        );
      subcommand = `key-${name}`;
    } else if (action === "list" || action === "status" || action === "unseal") {
      if (name !== undefined) throw new Error(`Unexpected secrets argument ${name}`);
    } else {
      secretName = name;
      if (secretName === undefined) throw new Error(`secrets ${action} requires the name of a secret`);
      if (operands[2])
        throw new Error(
          `secrets ${action} takes only a name.${action === "set" ? " It asks for the secret." : ""}`,
        );
    }
  } else if (command === "triggers" && operands[0] !== undefined) {
    const [action, name] = operands;
    subcommand = action;
    if (action === "runs" || action === "check") {
      triggerName = name;
      if (triggerName === undefined) throw new Error(`triggers ${action} requires the name of a trigger`);
      if (operands[2]) throw new Error(`Unexpected triggers argument ${operands[2]}`);
    } else throw new Error("Unknown triggers command. Use triggers, triggers runs, or triggers check.");
  } else if (command === "surfaces" && operands[0] !== undefined) {
    const [action, surface, owner, extra] = operands;
    subcommand = action;
    if (action !== "owner") throw new Error("Unknown surfaces command. Use surfaces, or surfaces owner.");
    if (surface === undefined) throw new Error("surfaces owner requires the name of a surface");
    if (extra !== undefined) throw new Error(`Unexpected surfaces argument ${extra}`);
    if ((owner === undefined) !== flags.has("--clear"))
      throw new Error("surfaces owner takes the name of a surface and then either your ID there or --clear.");
    surfaceOwner = { surface, owner: owner ?? null };
  } else if (command === "run") {
    prompt = operands[0];
    if (operands[1]) throw new Error("run takes one prompt. Put quotes around it.");
  } else {
    // `help` takes one subject, which main() reads.
    const unexpected = operands[command === "help" ? 1 : 0];
    if (unexpected) throw new Error(`Unexpected ${command} argument ${unexpected}`);
  }
  const allowedOptions = new Set<string>(["--help"]);
  if (command !== "help") allowedOptions.add("--home");
  if (["tui", "run", "serve", "inspect", "rebuild"].includes(command))
    for (const name of AGENT_OPTIONS) allowedOptions.add(name);
  if (command === "config" && (subcommand === "show" || subcommand === "set"))
    for (const name of AGENT_OPTIONS) allowedOptions.add(name);
  if (command === "config" && subcommand === "set")
    for (const name of ["--listen", "--webhooks"]) allowedOptions.add(name);
  if (command === "triggers" && subcommand === "runs")
    for (const name of ["--count", "--json"]) allowedOptions.add(name);
  if (command === "server" && subcommand === "token") allowedOptions.add("--new");
  if (command === "surfaces" && subcommand === "owner") allowedOptions.add("--clear");
  if (command === "update" || (command === "server" && (subcommand === "stop" || subcommand === "restart")))
    allowedOptions.add("--now");
  if (command === "server" && subcommand === "status")
    for (const name of ["--json", "--server"]) allowedOptions.add(name);
  if (command === "server" && subcommand === "logs")
    for (const name of ["--count", "--follow"]) allowedOptions.add(name);
  if (command === "tui" || command === "run")
    for (const name of ["--continue", "--trust-workspace", "--server", "--standalone"])
      allowedOptions.add(name);
  if (["triggers", "surfaces", "reflect", "pause", "resume"].includes(command))
    allowedOptions.add("--server");
  if (command === "reflect") for (const name of ["--dry-run", "--since", "--last"]) allowedOptions.add(name);
  if (command === "tui") allowedOptions.add("--resume");
  if (command === "run") allowedOptions.add("--session");
  if (command === "serve" || (command === "server" && (subcommand === "start" || subcommand === "restart")))
    for (const name of ["--listen", "--allow-any-address", "--webhooks"]) allowedOptions.add(name);
  if (command === "learning") allowedOptions.add("--days");
  if (command === "skills" || command === "integrations") {
    allowedOptions.add("--workspace");
    allowedOptions.add("--trust-workspace");
  }
  if (
    flags.has("--workspace") &&
    command === "integrations" &&
    ["install", "update", "remove"].includes(subcommand ?? "")
  )
    throw new Error(
      `integrations ${subcommand ?? ""} is only for global ones. Those of a project are folders in its .noesis/integrations.`,
    );
  if (flags.has("--workspace") && !allowedOptions.has("--workspace"))
    throw new Error("--workspace is valid only for skills and integrations commands");
  if (flags.has("--trust-workspace") && !allowedOptions.has("--trust-workspace"))
    throw new Error("--trust-workspace is valid only for the tui, run, skills, or integrations command");
  const startupOption =
    startup.session.mode === "new" ? [] : startup.session.mode === "continue" ? ["--continue"] : ["--resume"];
  const otherFlags = [...flags].filter((name) => name !== "--help" && name !== "--version");
  for (const name of [...optionValues.keys(), ...startupOption, ...otherFlags]) {
    if (!allowedOptions.has(name)) {
      // Named as it was typed.
      const short = [...SHORT_OPTIONS].find(([, long]) => long === name)?.[0];
      const scope = subcommand ? `${command} ${subcommand}` : command;
      throw new Error(`${short ?? name} is not valid for ${scope}`);
    }
  }
  if (server !== undefined && command !== "server") {
    if (flags.has("--standalone")) throw new Error("--server and --standalone are mutually exclusive");
    if (flags.has("--trust-workspace"))
      throw new Error("--trust-workspace works only on the computer that runs Noesis, not with --server");
  }
  if (optionValues.has("--session") && startup.session.mode === "continue")
    throw new Error("--session and --continue are mutually exclusive");
  const sessionId = optionValues.get("--session");
  const session: SessionStartup =
    sessionId === undefined ? startup.session : { mode: "resume", trailId: sessionId };
  const listen = optionValues.get("--listen");
  const webhooks = optionValues.get("--webhooks");
  const home = resolve(
    optionValues.get("--home") ?? process.env["NOESIS_HOME"] ?? join(homedir(), ".noesis"),
  );
  const daysValue = optionValues.get("--days");
  const sinceDays = daysValue === undefined ? undefined : Number(daysValue);
  if (sinceDays !== undefined && (!Number.isInteger(sinceDays) || sinceDays < 1))
    throw new Error("--days must be a whole number of days, at least 1");
  const since = parseSince(optionValues.get("--since"));
  if (since !== undefined && !flags.has("--dry-run"))
    throw new Error("--since needs --dry-run. A real pass goes on where the last one ended.");
  if (flags.has("--last") && flags.has("--dry-run"))
    throw new Error("--last and --dry-run are mutually exclusive");
  const countValue = optionValues.get("--count");
  const count = countValue === undefined ? undefined : Number(countValue);
  if (count !== undefined && (!Number.isInteger(count) || count < 1))
    throw new Error("-n must be a whole number, at least 1");
  const provider = optionValues.get("--provider");
  const model = optionValues.get("--model");
  const thinkingLevel = optionValues.get("--thinking-level");
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  return createConditionalObject({
    args,
    command,
  } as const)
    .addOptional(subcommand ? { subcommand } : undefined)
    .addOptional(authProvider ? { authProvider } : undefined)
    .addOptional(skillSource ? { skillSource } : undefined)
    .addOptional(integration ? { integration } : undefined)
    .addOptional(sinceDays === undefined ? undefined : { sinceDays })
    .addOptional(since === undefined ? undefined : { since })
    .addOptional(count === undefined ? undefined : { count })
    .addOptional(triggerName === undefined ? undefined : { triggerName })
    .addOptional(surfaceOwner === undefined ? undefined : { surfaceOwner })
    .addOptional(
      command === "skills" || command === "integrations"
        ? {
            skillScope: flags.has("--workspace") ? ("workspace" as const) : ("personal" as const),
          }
        : undefined,
    )
    .addOptional(listen === undefined ? undefined : { listen })
    .addOptional(webhooks === undefined ? undefined : { webhooks })
    .addOptional(secretName === undefined ? undefined : { secretName })
    .addOptional(server === undefined ? undefined : { server })
    .addOptional(prompt === undefined ? undefined : { prompt })
    .add({
      workspaceTrusted: flags.has("--trust-workspace"),
      allowAnyAddress: flags.has("--allow-any-address"),
      standalone: flags.has("--standalone"),
      newToken: flags.has("--new"),
      dryRun: flags.has("--dry-run"),
      last: flags.has("--last"),
      follow: flags.has("--follow"),
      now: flags.has("--now"),
      json: flags.has("--json"),
      home,
      session,
      overrides: createConditionalObject({} as const)
        .addOptional(provider !== undefined ? { provider } : undefined)
        .addOptional(model !== undefined ? { model } : undefined)
        .addOptional(thinkingLevel !== undefined ? { thinkingLevel } : undefined)
        .finish(),
    } as const)
    .finish();
}
