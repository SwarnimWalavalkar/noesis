import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HOME_IN_USE_EXIT_CODE, STOP_TIMEOUT_MS, prepareServerLog, serverLogPath } from "./serve.ts";

/** The server as macOS or Linux starts it when the user logs in, and again when it dies. */
export interface ServiceDefinition {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly userHome: string;
  /** Node, its own options, and the Noesis program, all as absolute paths. */
  readonly command: readonly string[];
  /** Where the commands are that the agent runs. The system gives a service next to none. */
  readonly path: string;
}

export interface ServiceUnit {
  /** What the system calls it. */
  readonly name: string;
  /** The folder of the system's definitions for this user, and the file in it. */
  readonly directory: string;
  readonly file: string;
  readonly text: string;
}

const xml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** systemd reads `%` and `$` in a value as something to fill in. */
const quoted = (text: string): string =>
  `"${text.replace(/[\\"]/gu, "\\$&").replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;

/**
 * What to write for this home. Undefined where neither system is. A server that was asked to stop ends
 * without an error, so only one that died is started again. The file holds no listener, which the
 * configuration names, and nothing secret.
 */
export function serviceUnit(definition: ServiceDefinition): ServiceUnit | undefined {
  const { home, platform, userHome, command, path } = definition;
  const log = serverLogPath(home);
  const program = [...command, "serve", "--home", home];
  // The home that everyone has gets the plain name.
  const suffix =
    home === join(userHome, ".noesis") ? "" : createHash("sha256").update(home).digest("hex").slice(0, 8);
  if (platform === "darwin") {
    const name = ["ai.noesis.server", suffix].filter(Boolean).join(".");
    const text = (value: string): string => `<string>${xml(value)}</string>`;
    return {
      name,
      directory: join(userHome, "Library", "LaunchAgents"),
      file: `${name}.plist`,
      text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${text(name)}
  <key>ProgramArguments</key>
  <array>
${program.map((argument) => `    ${text(argument)}`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${text(path)}
  </dict>
  <key>WorkingDirectory</key>
  ${text(home)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ExitTimeOut</key>
  <integer>${String(STOP_TIMEOUT_MS / 1000)}</integer>
  <key>StandardOutPath</key>
  ${text(log)}
  <key>StandardErrorPath</key>
  ${text(log)}
</dict>
</plist>
`,
    };
  }
  if (platform === "linux") {
    const name = `${["noesis", suffix].filter(Boolean).join("-")}.service`;
    return {
      name,
      directory: join(userHome, ".config", "systemd", "user"),
      file: name,
      text: `[Unit]
Description=Noesis server for ${home.replaceAll("%", "%%")}

[Service]
ExecStart=${program.map(quoted).join(" ")}
Environment=${quoted(`PATH=${path}`).replaceAll("$$", "$")}
WorkingDirectory=${home.replaceAll("%", "%%")}
Restart=on-failure
RestartSec=10
TimeoutStopSec=${String(STOP_TIMEOUT_MS / 1000)}
RestartPreventExitStatus=${String(HOME_IN_USE_EXIT_CODE)}
StandardOutput=append:${log.replaceAll("%", "%%")}
StandardError=append:${log.replaceAll("%", "%%")}

[Install]
WantedBy=default.target
`,
    };
  }
  return undefined;
}

/** How long the system may take to let go of a server it was told to stop. */
const STOP_CHECK_MS = 10_000;

export interface CommandResult {
  readonly ok: boolean;
  readonly output: string;
}
export type RunCommand = (command: string, args: readonly string[]) => Promise<CommandResult>;

const runCommand: RunCommand = async (command, args) =>
  await new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8" }, (error, stdout, stderr) =>
      resolve({ ok: error === null, output: `${stdout}${stderr}`.trim() || (error?.message ?? "") }),
    );
  });

/** What tests replace, so that they never reach the system's own services. */
export interface ServiceSystem {
  readonly platform?: NodeJS.Platform;
  readonly directory?: string;
  readonly run?: RunCommand;
  readonly userId?: number;
  readonly stopCheckMs?: number;
}

/** Puts the server of one home under the system's care, and takes it out again. */
export function createServerService(home: string, system: ServiceSystem = {}) {
  const { platform = process.platform, run = runCommand, userId = process.getuid?.() ?? 0 } = system;
  const [, program = ""] = process.argv;
  const unit = serviceUnit({
    home,
    platform,
    userHome: homedir(),
    command: [process.execPath, ...process.execArgv, program],
    path: process.env["PATH"] ?? "",
  });
  const path = unit && join(system.directory ?? unit.directory, unit.file);
  const supported = (): { readonly unit: ServiceUnit; readonly path: string } => {
    if (!unit || path === undefined)
      throw new Error(`Noesis can't install its server on ${platform}. It can on macOS and Linux.`);
    return { unit, path };
  };
  const must = async (command: string, ...args: readonly string[]): Promise<void> => {
    const { ok, output } = await run(command, args);
    if (!ok) throw new Error(`\`${[command, ...args].join(" ")}\` failed. ${output}`);
  };
  const domain = `gui/${String(userId)}`;
  const target = `${domain}/${unit?.name ?? ""}`;
  const installedText = async (): Promise<string | undefined> =>
    path === undefined ? undefined : await readFile(path, "utf8").catch(() => undefined);
  /** Whether the system still has the server, started or about to start it. */
  const isKept = async (): Promise<boolean> =>
    platform === "darwin"
      ? (await run("launchctl", ["print", target])).ok
      : (await run("systemctl", ["--user", "is-active", unit?.name ?? ""])).ok;
  const isLoaded = async (): Promise<boolean> =>
    platform === "darwin"
      ? (await run("launchctl", ["print", target])).ok
      : (await run("systemctl", ["--user", "is-enabled", unit?.name ?? ""])).ok;

  return Object.freeze({
    path,
    isInstalled: async (): Promise<boolean> => (await installedText()) !== undefined,
    /** Whether installing it again would change nothing. */
    isCurrent: async (): Promise<boolean> => {
      const { unit: current } = supported();
      return (await installedText()) === current.text && (await isLoaded());
    },
    /** Starts the server too, so no other one may run for the home. */
    async install(): Promise<void> {
      const { unit: current, path: file } = supported();
      await prepareServerLog(home);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, current.text, { mode: 0o644 });
      if (platform === "darwin") {
        // It may be loaded from an older file, or not at all.
        await run("launchctl", ["bootout", target]);
        await must("launchctl", "bootstrap", domain, file);
        return;
      }
      await must("systemctl", "--user", "daemon-reload");
      await must("systemctl", "--user", "enable", "--now", current.name);
    },
    /** Stops the server if the system runs it. Resolves to false when it was not installed. */
    async uninstall(): Promise<boolean> {
      const { unit: current, path: file } = supported();
      if ((await installedText()) === undefined) return false;
      const stop =
        platform === "darwin"
          ? await run("launchctl", ["bootout", target])
          : await run("systemctl", ["--user", "disable", "--now", current.name]);
      // The system may answer before the server is gone. A definition that is removed while the system
      // still keeps the server would leave one that nothing shows as installed.
      for (
        const deadline = Date.now() + (system.stopCheckMs ?? STOP_CHECK_MS);
        !stop.ok && (await isKept());
        await delay(200)
      )
        if (Date.now() > deadline)
          throw new Error(
            `The system did not stop the Noesis server, so it is still installed. ${stop.output}`,
          );
      await rm(file, { force: true });
      if (platform === "linux") await run("systemctl", ["--user", "daemon-reload"]);
      return true;
    },
    async start(): Promise<void> {
      const { unit: current, path: file } = supported();
      if (platform === "linux") return await must("systemctl", "--user", "start", current.name);
      // Loading it starts it.
      if (await isLoaded()) await must("launchctl", "kickstart", target);
      else await must("launchctl", "bootstrap", domain, file);
    },
  });
}
export type ServerService = ReturnType<typeof createServerService>;
