import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createConditionalObject } from "@noesis/domain";
import { z } from "zod";
import { withFileLock } from "./file-lock.ts";
import { readOwnerFile, writeOwnerFile } from "./files.ts";
import { type HeldKey, holdKey, KEY_BYTES, readContent } from "./sealed.ts";

/** The files of a home that hold credentials. Each one goes through a store of this package. */
export const CREDENTIAL_FILES = Object.freeze([
  "auth.json",
  "mcp-auth.json",
  "mcp-secrets.json",
  "secrets.json",
  "server-token.json",
  "server-tokens.json",
]);
/** Says which provider keeps the key, and the key's id. It holds nothing secret. */
export const KEY_RECORD_FILE = "secrets-key.json";
/** The key itself, for the `file` provider only. */
export const KEY_FILE = "secrets.key";
export const KEY_VARIABLE = "NOESIS_SECRETS_KEY";
/** Chooses the provider when the key is made, instead of the one this system has. */
export const PROVIDER_VARIABLE = "NOESIS_SECRETS_PROVIDER";
export const KEYCHAIN_SERVICE = "ai.noesis.secrets";
const SECURITY = "/usr/bin/security";
const SYSTEMD_CREDS = "systemd-creds";
/** A locked keychain waits for its password instead of failing, so the wait has to end. */
const COMMAND_TIMEOUT_MS = 15_000;
/** Reads that come right after a failure fail the same way instead of asking again at once. */
const RETRY_AFTER_MS = 5_000;

export const KEY_PROVIDERS = ["env", "keychain", "systemd", "file"] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

/** BOUNDARY: `secrets-key.json`. */
const KeyRecordSchema = z.strictObject({
  provider: z.enum(KEY_PROVIDERS),
  keyId: z.string().regex(/^[0-9a-f]{16}$/u),
  /** The keychain account, the systemd credential, or the key file. */
  location: z.string().min(1).optional(),
  /** Why the system's own store was not used when the key was made. */
  fallback: z.string().min(1).optional(),
  createdAt: z.string(),
});
export type KeyRecord = z.infer<typeof KeyRecordSchema>;

/** Undefined for text that is no key record. */
function parseRecord(text: string): KeyRecord | undefined {
  try {
    return KeyRecordSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

export interface CommandOutcome {
  /** Undefined when the program is not there or did not end in time. */
  readonly code: number | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly missing: boolean;
  readonly timedOut: boolean;
}
/** Runs one program with `input` on its standard input. Neither its input nor its output is logged. */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  input: string | undefined,
  timeoutMs: number,
) => Promise<CommandOutcome>;

export const runCommand: CommandRunner = async (command, args, input, timeoutMs) =>
  await new Promise((resolveOutcome) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdin.on("error", () => undefined);
    const finish = (code: number | undefined, missing: boolean): void => {
      clearTimeout(timer);
      resolveOutcome({
        code: timedOut ? undefined : code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        missing,
        timedOut,
      });
    };
    child.once("error", (error) => finish(undefined, "code" in error && error.code === "ENOENT"));
    child.once("close", (code) => finish(code ?? undefined, false));
    child.stdin.end(input);
  });

const firstLine = (text: string): string => text.trim().split("\n")[0]?.trim() ?? "";
const problem = (message: string): Error =>
  Object.assign(new Error(message), { code: "secrets-key-unavailable" as const });

/** Whether an error came from a key that could not be had. */
export const isKeyProblem = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "secrets-key-unavailable";

export interface HomeKeyOptions {
  readonly platform?: NodeJS.Platform;
  /** Read when a key is needed, so a change counts from then. */
  readonly environment?: () => Readonly<Record<string, string | undefined>>;
  readonly run?: CommandRunner;
  readonly userHome?: string;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** What protects the credential files of a home, in a sentence for the user. */
export interface KeyStatus {
  readonly provider?: KeyProvider;
  /** Whether a copy of the home's files alone is enough to read them. */
  readonly protectedAtRest: boolean;
  readonly sentence: string;
  /** Why the key cannot be had now, and what to do. */
  readonly problem?: string;
}

export interface HomeKey {
  readonly home: string;
  /** The key. With `create`, a home that has none gets one. A failure is not kept: the next call asks again. */
  readonly get: (create: boolean) => Promise<HeldKey>;
  /** Asks the provider when the key is not held yet. */
  readonly status: () => Promise<KeyStatus>;
  /** What this process knows now, without asking anyone. */
  readonly known: () => KeyStatus;
  /** The key in the form `import` takes. */
  readonly exportKey: () => Promise<string>;
  /** Keeps this key for the home where its provider keeps keys. */
  readonly importKey: (text: string) => Promise<HeldKey>;
}

const advice = {
  restore:
    "If the key was lost, import it with `noesis secrets key import`, or delete the sealed credential files and enter their credentials again.",
};

/** The suffix that keeps homes apart, empty for the home everyone has, as the server's service names do. */
function homeSuffix(home: string, userHome: string): string {
  return home === join(userHome, ".noesis")
    ? ""
    : `-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`;
}

/** BOUNDARY: a key as `noesis secrets key export` prints it or `NOESIS_SECRETS_KEY` gives it. */
function parseKeyText(text: string, from: string): HeldKey {
  const trimmed = text.trim();
  const bytes = /^[A-Za-z0-9+/_-]+={0,2}$/u.test(trimmed) ? Buffer.from(trimmed, "base64") : Buffer.alloc(0);
  if (bytes.length !== KEY_BYTES)
    throw problem(
      `${from} is not a Noesis secrets key, which is ${String(KEY_BYTES)} bytes in base64 as \`noesis secrets key export\` prints it.`,
    );
  return holdKey(bytes);
}
const keyText = (key: HeldKey): string => key.bytes.toString("base64");

export function createHomeKey(givenHome: string, options: HomeKeyOptions = {}): HomeKey {
  const home = resolve(givenHome);
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? (() => process.env);
  const run = options.run ?? runCommand;
  const userHome = options.userHome ?? homedir();
  const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const recordPath = join(home, KEY_RECORD_FILE);
  const suffix = homeSuffix(home, userHome);

  let held: HeldKey | undefined;
  let record: KeyRecord | undefined;
  let failure: { readonly at: number; readonly error: Error } | undefined;
  let pending: Promise<HeldKey> | undefined;

  const readRecord = async (): Promise<KeyRecord | undefined> => {
    const text = await readOwnerFile(recordPath);
    if (text === undefined) return undefined;
    const parsed = parseRecord(text);
    if (!parsed) throw problem(`${recordPath} is damaged. Repair it, or import the key again.`);
    return parsed;
  };
  const writeRecord = async (next: KeyRecord): Promise<void> => {
    await writeOwnerFile(recordPath, `${JSON.stringify(next, null, 2)}\n`);
    record = next;
  };

  const fromEnvironment = (): HeldKey | undefined => {
    const text = environment()[KEY_VARIABLE];
    return text?.trim() ? parseKeyText(text, KEY_VARIABLE) : undefined;
  };

  // Each provider reads a key from where it keeps it, and keeps a new one there.
  const keychain = {
    location: (): string => `noesis-secrets${suffix}`,
    describe: "the macOS login keychain",
    async read(account: string): Promise<HeldKey> {
      const outcome = await run(
        SECURITY,
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
        undefined,
        timeoutMs,
      );
      if (outcome.code === 0) return parseKeyText(outcome.stdout, "The keychain item");
      if (outcome.timedOut)
        throw problem(
          `The macOS keychain did not answer within ${String(timeoutMs / 1_000)} seconds, so it is probably locked and waiting for its password. Log in at this Mac, or unlock it with \`security unlock-keychain\`, then try again.`,
        );
      if (outcome.code === 44)
        throw problem(
          `The macOS login keychain has no Noesis key for this home (service ${KEYCHAIN_SERVICE}, account ${account}). ${advice.restore}`,
        );
      throw problem(
        `The macOS keychain did not give Noesis its key: ${firstLine(outcome.stderr) || "no reason given"}. In an SSH session the login keychain is usually locked: unlock it with \`security unlock-keychain\`, or use Noesis at the Mac.`,
      );
    },
    async keep(account: string, key: HeldKey, replace: boolean): Promise<void> {
      // Through standard input, so that the key is in no process's arguments.
      const command = [
        "add-generic-password",
        ...(replace ? ["-U"] : []),
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        account,
        "-l",
        '"Noesis secrets key"',
        "-w",
        keyText(key),
      ].join(" ");
      const outcome = await run(SECURITY, ["-i"], `${command}\n`, timeoutMs);
      if (outcome.code !== 0)
        throw problem(
          outcome.timedOut
            ? "The macOS keychain did not answer in time, so it is probably locked."
            : `The macOS keychain did not keep the key: ${firstLine(outcome.stderr) || "no reason given"}`,
        );
    },
    /** A home made again in the same place finds the key it had. */
    async existing(account: string): Promise<HeldKey | undefined> {
      const outcome = await run(
        SECURITY,
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
        undefined,
        timeoutMs,
      );
      if (outcome.code === 0) return parseKeyText(outcome.stdout, "The keychain item");
      if (outcome.code === 44) return undefined;
      throw problem(
        outcome.timedOut
          ? "The macOS keychain did not answer in time, so it is probably locked."
          : `The macOS keychain cannot be used: ${firstLine(outcome.stderr) || "no reason given"}`,
      );
    },
  };

  const credentialName = `noesis-secrets${suffix}`;
  const systemd = {
    /** Where the user's own service manager looks for encrypted credentials. */
    location: (): string =>
      join(
        environment()["XDG_CONFIG_HOME"] || join(userHome, ".config"),
        "credstore.encrypted",
        credentialName,
      ),
    describe: "a systemd credential",
    async read(path: string): Promise<HeldKey> {
      const outcome = await run(
        SYSTEMD_CREDS,
        ["--user", "decrypt", `--name=${credentialName}`, path, "-"],
        undefined,
        timeoutMs,
      );
      if (outcome.code === 0) return parseKeyText(outcome.stdout, "The systemd credential");
      if (outcome.missing) throw problem("systemd-creds is not installed on this machine any more.");
      throw problem(
        `systemd-creds could not decrypt the Noesis key in ${path}: ${firstLine(outcome.stderr) || "no reason given"}. It decrypts only for this user on the machine that made it, and needs the system's systemd-creds.socket. ${advice.restore}`,
      );
    },
    async keep(path: string, key: HeldKey): Promise<void> {
      await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
      const outcome = await run(
        SYSTEMD_CREDS,
        ["--user", "encrypt", `--name=${credentialName}`, "-", path],
        keyText(key),
        timeoutMs,
      );
      // systemd-creds leaves the file to the umask. Only this user can decrypt it, and nobody else needs to read it.
      if (outcome.code === 0) return await chmod(path, 0o600);
      if (outcome.missing) throw problem("systemd-creds is not installed.");
      const version = await run(SYSTEMD_CREDS, ["--version"], undefined, timeoutMs);
      const found = /systemd (\d+)/u.exec(version.stdout)?.[1];
      throw problem(
        found !== undefined && Number(found) < 256
          ? `systemd ${found} is older than 256, which is the first that encrypts credentials for a user.`
          : `systemd-creds --user did not encrypt the key: ${firstLine(outcome.stderr) || "no reason given"}`,
      );
    },
  };

  const keyFile = join(home, KEY_FILE);
  const file = {
    location: (): string => keyFile,
    describe: `the file ${keyFile}`,
    async read(path: string): Promise<HeldKey> {
      const text = await readOwnerFile(path);
      if (text === undefined) throw problem(`The key file ${path} is missing. ${advice.restore}`);
      return parseKeyText(text, path);
    },
    async keep(path: string, key: HeldKey): Promise<void> {
      await writeOwnerFile(path, `${keyText(key)}\n`);
    },
  };

  /** The key file is the one of this home, also when the home was moved or copied since. */
  const locationOf = (provider: Exclude<KeyProvider, "env">, recorded: string | undefined): string =>
    provider === "file" ? keyFile : (recorded ?? { keychain, systemd }[provider].location());

  const readFrom = async (from: KeyRecord): Promise<HeldKey> => {
    if (from.provider === "env") {
      throw problem(
        `The key of ${home} comes from ${KEY_VARIABLE}, and this process was started without it. Start it with the variable set, as the server was.`,
      );
    }
    const location = locationOf(from.provider, from.location);
    const key =
      from.provider === "keychain"
        ? await keychain.read(location)
        : from.provider === "systemd"
          ? await systemd.read(location)
          : await file.read(location);
    if (key.id !== from.keyId)
      throw problem(
        `The key in ${{ keychain, systemd, file }[from.provider].describe} is not the key of ${home} (it is ${key.id}, the home's is ${from.keyId}). Import the right key with \`noesis secrets key import\`.`,
      );
    return key;
  };

  /** The provider a new key goes to, unless it fails. */
  const plannedProvider = ():
    | { readonly provider: Exclude<KeyProvider, "env">; readonly explicit: boolean }
    | { readonly invalid: string } => {
    const chosen = environment()[PROVIDER_VARIABLE]?.trim();
    if (chosen)
      return chosen === "keychain" || chosen === "systemd" || chosen === "file"
        ? { provider: chosen, explicit: true }
        : { invalid: `${PROVIDER_VARIABLE} may be keychain, systemd, or file, not ${chosen}.` };
    return {
      provider: platform === "darwin" ? "keychain" : platform === "linux" ? "systemd" : "file",
      explicit: false,
    };
  };

  /** Keeps a key with a provider and records it. Only the system's own choice may fall back to a file. */
  const keepKey = async (key: HeldKey, replace: boolean): Promise<void> => {
    const fromVariable = fromEnvironment();
    if (fromVariable) {
      await writeRecord({ provider: "env", keyId: key.id, createdAt: new Date().toISOString() });
      return;
    }
    const planned = plannedProvider();
    if ("invalid" in planned) throw problem(planned.invalid);
    const at = async (provider: Exclude<KeyProvider, "env">, location: string, fallback?: string) =>
      await writeRecord(
        createConditionalObject({ provider, keyId: key.id, location })
          .addOptional(fallback === undefined ? undefined : { fallback })
          .add({ createdAt: new Date().toISOString() })
          .finish(),
      );
    try {
      if (planned.provider === "keychain") {
        const location = keychain.location();
        await keychain.keep(location, key, replace);
        return await at("keychain", location);
      }
      if (planned.provider === "systemd") {
        const location = systemd.location();
        await systemd.keep(location, key);
        // A credential that cannot be read back is no place for the only copy of the key.
        if ((await systemd.read(location)).id !== key.id)
          throw problem("systemd-creds gave back another key than it was given.");
        return await at("systemd", location);
      }
    } catch (cause) {
      if (planned.explicit || !isKeyProblem(cause) || !(cause instanceof Error)) throw cause;
      await file.keep(keyFile, key);
      return await at("file", keyFile, cause.message);
    }
    await file.keep(keyFile, key);
    await at("file", keyFile);
  };

  /** Makes the key of a home that has none. The lock keeps two processes from making two. */
  const create = async (): Promise<HeldKey> =>
    await withFileLock(recordPath, async () => {
      const existing = await readRecord();
      if (existing) {
        record = existing;
        return fromEnvironment() ?? (await readFrom(existing));
      }
      const fromVariable = fromEnvironment();
      if (fromVariable) {
        await keepKey(fromVariable, false);
        return fromVariable;
      }
      // A key that is already kept for this home is its key, and may be the only copy. It is taken up
      // again and never replaced: a home made again where an earlier one was, or one that lost its record.
      const planned = plannedProvider();
      const adopt = async (provider: Exclude<KeyProvider, "env">, location: string, kept: HeldKey) => {
        await writeRecord({ provider, keyId: kept.id, location, createdAt: new Date().toISOString() });
        return kept;
      };
      const inKeychain =
        "provider" in planned && planned.provider === "keychain"
          ? await keychain.existing(keychain.location()).catch(() => undefined)
          : undefined;
      if (inKeychain) return await adopt("keychain", keychain.location(), inKeychain);
      if ((await readOwnerFile(keyFile)) !== undefined)
        return await adopt("file", keyFile, await file.read(keyFile));
      const credential = systemd.location();
      if (
        "provider" in planned &&
        planned.provider === "systemd" &&
        (await stat(credential).catch(() => undefined))
      )
        return await adopt("systemd", credential, await systemd.read(credential));
      const key = holdKey(randomBytes(KEY_BYTES));
      await keepKey(key, false);
      return key;
    });

  const obtain = async (allowCreate: boolean): Promise<HeldKey> => {
    const fromVariable = fromEnvironment();
    record = await readRecord();
    if (fromVariable) {
      if (record && record.keyId !== fromVariable.id)
        throw problem(
          `${KEY_VARIABLE} holds another key (${fromVariable.id}) than the one of ${home} (${record.keyId}). Set it to the key of this home or unset it. \`noesis secrets key import\` makes another key the home's.`,
        );
      if (!record && allowCreate) await create();
      return fromVariable;
    }
    if (record) return await readFrom(record);
    if (!allowCreate)
      throw problem(
        `${home} has sealed credential files but no key: ${KEY_RECORD_FILE} is missing. Import the key with \`noesis secrets key import\`, or delete the sealed files and enter their credentials again.`,
      );
    return await create();
  };

  const get = async (allowCreate: boolean): Promise<HeldKey> => {
    if (held) return held;
    if (failure && now() - failure.at < RETRY_AFTER_MS) throw failure.error;
    pending ??= obtain(allowCreate).finally(() => {
      pending = undefined;
    });
    try {
      held = await pending;
      failure = undefined;
      return held;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      failure = { at: now(), error };
      throw error;
    }
  };

  const sentenceFor = (from: KeyRecord): string => {
    if (from.provider === "keychain") return "Secrets are encrypted. The key is in the macOS login keychain.";
    if (from.provider === "systemd")
      return `Secrets are encrypted. The key is a systemd credential in ${from.location ?? systemd.location()}, which only this user on this machine can decrypt.`;
    if (from.provider === "env")
      return `Secrets are encrypted. The key comes from ${KEY_VARIABLE} in the environment of the process that reads them.`;
    return [
      `Secrets are kept in files that only you can read, with their key next to them in ${keyFile}.`,
      "They are not protected against anyone who can read your files, and a copy of the home can read them.",
      from.fallback === undefined
        ? `The key file was chosen with ${PROVIDER_VARIABLE}=file.`
        : `No system keychain was available when the key was made: ${from.fallback}`,
    ].join(" ");
  };

  const known = (): KeyStatus => {
    const failed = failure?.error.message;
    if (!record) {
      const planned = plannedProvider();
      const where = environment()[KEY_VARIABLE]?.trim()
        ? `from ${KEY_VARIABLE}`
        : "invalid" in planned
          ? planned.invalid
          : planned.provider === "file"
            ? `in ${keyFile}, a file that is not protected at rest`
            : `in ${planned.provider === "keychain" ? keychain.describe : systemd.describe}${planned.explicit ? "" : `, or in ${keyFile} if this computer cannot keep one`}`;
      return createConditionalObject({
        protectedAtRest: false,
        sentence: `No key has been made for ${home} yet. The first credential that is saved makes it, ${where}.`,
      })
        .addOptional(failed === undefined ? undefined : { problem: failed })
        .finish();
    }
    return createConditionalObject({
      provider: environment()[KEY_VARIABLE]?.trim() ? ("env" as const) : record.provider,
      protectedAtRest: record.provider !== "file",
      sentence: sentenceFor(record),
    })
      .addOptional(held === undefined && failed !== undefined ? { problem: failed } : undefined)
      .finish();
  };

  return Object.freeze({
    home,
    get,
    known,
    async status(): Promise<KeyStatus> {
      await readRecord().then(
        (read) => {
          record = read;
        },
        (error: Error) => {
          failure = { at: now(), error };
        },
      );
      if (record && !held) await get(false).catch(() => undefined);
      return known();
    },
    exportKey: async () => keyText(await get(false)),
    importKey: async (text: string): Promise<HeldKey> => {
      const key = parseKeyText(text, "What was given");
      return await withFileLock(recordPath, async () => {
        // A damaged record is made again from the key that is imported.
        const existing = await readRecord().catch(() => undefined);
        // Every sealed file must open with it, or importing it would leave them unreadable.
        for (const name of CREDENTIAL_FILES) {
          const content = readContent((await readOwnerFile(join(home, name))) ?? "null");
          if (content.form === "sealed" && content.envelope.key !== key.id)
            throw problem(
              `This key does not open ${name}, which was sealed with key ${content.envelope.key}. Nothing was changed.`,
            );
        }
        const fromVariable = fromEnvironment();
        if (fromVariable && fromVariable.id !== key.id)
          throw problem(
            `${KEY_VARIABLE} holds another key, and it is the one this process uses. Set the variable to this key, or unset it, and import again.`,
          );
        if (existing?.provider === "env" && !fromVariable)
          throw problem(
            `This home takes its key from ${KEY_VARIABLE}. Set the variable to this key instead.`,
          );
        if (
          existing &&
          existing.keyId === key.id &&
          (await readFrom(existing).then(
            () => true,
            () => false,
          ))
        ) {
          held = key;
          return key;
        }
        if (existing && existing.provider !== "env") {
          const location = locationOf(existing.provider, existing.location);
          if (existing.provider === "keychain") await keychain.keep(location, key, true);
          else if (existing.provider === "systemd") await systemd.keep(location, key);
          else await file.keep(location, key);
          await writeRecord({ ...existing, keyId: key.id, location });
        } else await keepKey(key, true);
        held = key;
        failure = undefined;
        return key;
      });
    },
  });
}

const homeKeys = new Map<string, HomeKey>();
/** The one key holder of each home in this process. */
export function homeKey(home: string): HomeKey {
  const resolved = resolve(home);
  let key = homeKeys.get(resolved);
  if (!key) {
    key = createHomeKey(resolved);
    homeKeys.set(resolved, key);
  }
  return key;
}

/** The paths the agent's file tools refuse: the credential files, the key file, and the systemd credential. */
export async function protectedCredentialPaths(home: string): Promise<readonly string[]> {
  const resolved = resolve(home);
  const paths = [...CREDENTIAL_FILES, KEY_FILE].map((name) => join(resolved, name));
  const text = await readOwnerFile(join(resolved, KEY_RECORD_FILE)).catch(() => undefined);
  const parsed = text === undefined ? undefined : parseRecord(text);
  if (parsed?.location !== undefined && parsed.provider !== "keychain") paths.push(parsed.location);
  return paths;
}
