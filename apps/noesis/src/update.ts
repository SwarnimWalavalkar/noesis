import { execFile, spawn } from "node:child_process";
import manifest from "../../../package.json" with { type: "json" };

export const NOESIS_VERSION = manifest.version;

function versionParts(value: string): readonly string[] | undefined {
  if (value.length > 256) return undefined;
  const match =
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u.exec(
      value,
    );
  if (!match || match[4]?.split(".").some((part) => /^0[0-9]+$/u.test(part))) return undefined;
  return [...match.slice(1, 4), ...(match[4]?.split(".") ?? [])];
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const next = versionParts(candidate);
  const previous = versionParts(current);
  if (!next || !previous) return false;
  for (let index = 0; index < Math.max(next.length, previous.length); index += 1) {
    const left = next[index];
    const right = previous[index];
    if (left === right) continue;
    if (left === undefined) return index === 3;
    if (right === undefined) return index !== 3;
    const leftNumeric = /^[0-9]+$/u.test(left);
    const rightNumeric = /^[0-9]+$/u.test(right);
    if (leftNumeric && rightNumeric) return BigInt(left) > BigInt(right);
    if (leftNumeric !== rightNumeric) return !leftNumeric;
    return left > right;
  }
  return false;
}

export function updateChannel(version: string): "latest" | "beta" {
  return version.includes("-") ? "beta" : "latest";
}

/** Best-effort, process-local information only; startup never waits for the registry. */
export async function checkForUpdate(
  options: {
    readonly currentVersion?: string;
    readonly fetch?: typeof fetch;
    readonly enabled?: boolean;
    readonly timeoutMs?: number;
  } = {},
): Promise<string | undefined> {
  if (!(options.enabled ?? process.env["NOESIS_NO_UPDATE_CHECK"] !== "1")) return undefined;
  const current = options.currentVersion ?? NOESIS_VERSION;
  try {
    const response = await (options.fetch ?? fetch)(
      `https://registry.npmjs.org/noesisai/${updateChannel(current)}`,
      { signal: AbortSignal.timeout(options.timeoutMs ?? 3_000), headers: { accept: "application/json" } },
    );
    if (!response.ok) return undefined;
    const data: unknown = await response.json();
    if (typeof data !== "object" || data === null || !("version" in data) || typeof data.version !== "string")
      return undefined;
    if (!isNewerVersion(data.version, current)) return undefined;
    return `Update available: ${current} → ${data.version}. Run noesis update`;
  } catch {
    return undefined;
  }
}

/** The running server of the home, as an update has to handle it. */
export interface ServerToUpdate {
  /** What works in it now, each in a few words. */
  readonly work: readonly string[];
  /** Resolves once its process has ended. */
  readonly stop: () => Promise<void>;
  /** The arguments of `noesis` that start it again as it ran. */
  readonly start: readonly string[];
}

/**
 * Installs the newest release. A server that runs is stopped first and started again afterwards by the
 * installed program, so that no process ever runs old code over new files. Work that would be cut off
 * cannot go on in another version, so it stops the update unless `now` says otherwise.
 */
export async function updateNoesis(
  options: {
    readonly currentVersion?: string;
    readonly server?: ServerToUpdate;
    readonly now?: boolean;
    readonly run?: (args: readonly string[]) => Promise<void>;
    /** Runs the program that is installed now, and resolves to what it printed. */
    readonly installed?: (args: readonly string[]) => Promise<string>;
    readonly writeLine?: (message: string) => void;
  } = {},
): Promise<void> {
  const current = options.currentVersion ?? NOESIS_VERSION;
  const channel = updateChannel(current);
  const { server, installed = runInstalled, writeLine = console.log } = options;
  if (server && server.work.length > 0 && !options.now)
    throw new Error(
      [
        `The Noesis server is working: ${server.work.join(", ")}.`,
        "An update stops it, and work that was cut off cannot go on in another version, so it would end as aborted.",
        "Nothing was changed. Run `noesis update` again when the work is done, or `noesis update --now` to stop it at its next step and update.",
      ].join("\n"),
    );
  if (server) {
    writeLine(
      server.work.length > 0
        ? "Stopping the Noesis server. Its work gets up to 30 seconds to finish a step…"
        : "Stopping the Noesis server…",
    );
    await server.stop();
  }
  writeLine(`Updating Noesis (${channel})…`);
  try {
    await (options.run ?? runNpm)(["install", "--global", `noesisai@${channel}`]);
  } catch (error) {
    if (server)
      writeLine(
        (await installed(server.start).then(
          () => true,
          () => false,
        ))
          ? "The update failed, so the server was started again as it was."
          : "The update failed, and the server did not start again. `noesis server start` starts it.",
      );
    throw error;
  }
  // From here on the files of this program are replaced, so everything new is left to the installed one.
  const version = (await installed(["--version"]).catch(() => "")).trim();
  const result =
    version === "" || version === current
      ? `Noesis ${current} is installed.`
      : `Updated Noesis ${current} → ${version}.`;
  if (!server) return writeLine(`${result} No server was running.`);
  try {
    await installed(server.start);
  } catch (error) {
    throw new Error(
      `${result} Its server was stopped for that and did not start again. \`noesis server start\` starts it.`,
      { cause: error },
    );
  }
  writeLine(`${result} The server was stopped for that and runs the installed version now.`);
}

/** The program this one was started as. After an update that path holds the new release. */
async function runInstalled(args: readonly string[]): Promise<string> {
  const [, program] = process.argv;
  if (!program) throw new Error("Noesis can't tell which program it was started as.");
  return await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [...process.execArgv, program, ...args],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (stderr.trim()) console.error(stderr.trim());
        if (error) reject(new Error(`\`noesis ${args.join(" ")}\` failed.`));
        else resolve(stdout);
      },
    );
  });
}

async function runNpm(args: readonly string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // Windows npm is a command shim; all arguments here are fixed application literals.
    const child = spawn(process.platform === "win32" ? "npm.cmd" : "npm", args, {
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.once("error", (error) => reject(new Error(`Could not run npm: ${error.message}`)));
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `Noesis update failed (${signal ?? `npm exit ${String(code)}`}). Check the npm output above and retry noesis update.`,
          ),
        );
    });
  });
}
