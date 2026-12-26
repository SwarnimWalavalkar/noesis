import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  type CommandOutcome,
  type CommandRunner,
  createHomeKey,
  createSecureCredentialStore,
  KEY_VARIABLE,
  openCredentialFile,
  withFileLock,
} from "../src/index.ts";

const SecretsSchema = z.record(z.string().min(1), z.string().min(1));
const keyOf = (fill: number): string => Buffer.alloc(32, fill).toString("base64");
const fixedKey = (home: string, fill: number) =>
  createHomeKey(home, { environment: () => ({ [KEY_VARIABLE]: keyOf(fill) }) });
const newHome = async (): Promise<string> => await mkdtemp(join(tmpdir(), "noesis-credentials-"));

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly input: string | undefined;
}
const outcome = (code: number, stdout = "", stderr = ""): CommandOutcome => ({
  code,
  stdout,
  stderr,
  missing: false,
  timedOut: false,
});

/** Stands in for `security` and `systemd-creds`, and keeps what they were given in memory. */
function fakeSystem(answer?: (call: Call) => CommandOutcome | undefined) {
  const calls: Call[] = [];
  const kept = new Map<string, string>();
  const run: CommandRunner = async (command, args, input) => {
    const call = { command, args, input };
    calls.push(call);
    const given = answer?.(call);
    if (given) return given;
    if (command === "/usr/bin/security" && args[0] === "-i") {
      const words = (input ?? "").trim().split(" ");
      kept.set(words[words.indexOf("-a") + 1] ?? "", words.at(-1) ?? "");
      return outcome(0);
    }
    if (command === "/usr/bin/security") {
      const value = kept.get(args[args.indexOf("-a") + 1] ?? "");
      return value === undefined
        ? outcome(44, "", "The specified item could not be found.")
        : outcome(0, `${value}\n`);
    }
    if (args[1] === "encrypt") {
      // Like systemd-creds, it writes the file with the umask.
      await writeFile(args[4] ?? "", "encrypted", { mode: 0o644 });
      kept.set(args[4] ?? "", input ?? "");
      return outcome(0);
    }
    const value = kept.get(args[3] ?? "");
    return value === undefined ? outcome(1, "", "No such file") : outcome(0, value);
  };
  return { calls, run };
}

describe("sealed credential files", () => {
  test("seals a plain file in place, reads both forms, and leaves a file that fails its check alone", async () => {
    const home = await newHome();
    const path = join(home, "secrets.json");
    await writeFile(path, `${JSON.stringify({ deploy: "plain-text-secret-value" })}\n`, { mode: 0o600 });
    const store = createSecureCredentialStore(path, SecretsSchema, fixedKey(home, 1));

    expect(await store.read("deploy")).toBe("plain-text-secret-value");
    expect(await store.seal()).toBe("sealed");
    const sealed = await readFile(path, "utf8");
    expect(sealed).not.toContain("plain-text-secret-value");
    expect(JSON.parse(sealed)).toMatchObject({ noesis: "sealed", v: 1 });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await store.read("deploy")).toBe("plain-text-secret-value");
    expect(await store.seal()).toBe("already-sealed");
    // Every write takes a fresh nonce.
    await store.write("deploy", "plain-text-secret-value");
    expect(await readFile(path, "utf8")).not.toBe(sealed);

    const odd = join(home, "server-token.json");
    const unexpected = `${JSON.stringify({ token: 42 })}\n`;
    await writeFile(odd, unexpected, { mode: 0o600 });
    await expect(createSecureCredentialStore(odd, SecretsSchema, fixedKey(home, 1)).seal()).rejects.toThrow(
      "left as it is",
    );
    expect(await readFile(odd, "utf8")).toBe(unexpected);

    expect(await store.unseal()).toBe(true);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ deploy: "plain-text-secret-value" });
  });

  test("refuses a file sealed with another key and never writes over it", async () => {
    // The file comes from another home, which has another key.
    const from = await newHome();
    const home = await newHome();
    const path = join(home, "auth.json");
    await createSecureCredentialStore(join(from, "auth.json"), SecretsSchema, fixedKey(from, 1)).write(
      "openrouter",
      "key-one",
    );
    const before = await readFile(join(from, "auth.json"), "utf8");
    await writeFile(path, before, { mode: 0o600 });
    const other = createSecureCredentialStore(path, SecretsSchema, fixedKey(home, 2));

    await expect(other.read("openrouter")).rejects.toThrow("sealed with another key");
    await expect(other.write("openrouter", "key-two")).rejects.toThrow("Import the right key");
    await expect(openCredentialFile(path, fixedKey(home, 2))).rejects.toThrow("Noesis does not change it");
    expect(await readFile(path, "utf8")).toBe(before);
    // A sealed file is bound to its own name.
    const renamed = join(home, "secrets.json");
    await writeFile(renamed, before, { mode: 0o600 });
    await expect(
      createSecureCredentialStore(renamed, SecretsSchema, fixedKey(home, 1)).read("openrouter"),
    ).rejects.toThrow("damaged");
  });
});

describe("a key that exists is never replaced", () => {
  test("a home that lost its key record takes up the key file again, and a stale variable is refused", async () => {
    const home = await newHome();
    const environment = () => ({ NOESIS_SECRETS_PROVIDER: "file" });
    const path = join(home, "secrets.json");
    await createSecureCredentialStore(path, SecretsSchema, createHomeKey(home, { environment })).write(
      "first",
      "kept",
    );
    const key = await readFile(join(home, "secrets.key"), "utf8");
    await rm(join(home, "secrets-key.json"));

    // A write to a file that is not there yet asks for a key that may be made.
    const later = createHomeKey(home, { environment });
    await createSecureCredentialStore(join(home, "mcp-secrets.json"), SecretsSchema, later).write("a", "b");
    expect(await readFile(join(home, "secrets.key"), "utf8")).toBe(key);
    expect(await createSecureCredentialStore(path, SecretsSchema, later).read("first")).toBe("kept");

    const stale = fixedKey(home, 9);
    await expect(
      createSecureCredentialStore(join(home, "auth.json"), SecretsSchema, stale).write("a", "b"),
    ).rejects.toThrow("holds another key");
    await expect(stat(join(home, "auth.json"))).rejects.toThrow();
  });

  test("a sealed file that lost a part is damaged, not plain credentials to seal over", async () => {
    const home = await newHome();
    const path = join(home, "secrets.json");
    const store = createSecureCredentialStore(path, z.record(z.string(), z.unknown()), fixedKey(home, 1));
    await store.write("first", "kept");
    const broken = JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), nonce: undefined });
    await writeFile(path, broken);
    await expect(store.seal()).rejects.toThrow("damaged");
    await expect(store.write("second", "value")).rejects.toThrow("damaged");
    expect(await readFile(path, "utf8")).toBe(broken);
  });
});

describe("key providers", () => {
  test("keychain: made through standard input, read with find-generic-password", async () => {
    const home = await newHome();
    const system = fakeSystem();
    const options = { platform: "darwin" as const, environment: () => ({}), run: system.run, userHome: home };
    const key = createHomeKey(home, options);
    const made = await key.get(true);

    const account = system.calls[0]?.args[4] ?? "";
    expect(system.calls.map(({ command, args }) => [command, ...args])).toEqual([
      ["/usr/bin/security", "find-generic-password", "-s", "ai.noesis.secrets", "-a", account, "-w"],
      ["/usr/bin/security", "-i"],
    ]);
    expect(account).toMatch(/^noesis-secrets-[0-9a-f]{8}$/u);
    expect(system.calls[1]?.input).toBe(
      `add-generic-password -s ai.noesis.secrets -a ${account} -l "Noesis secrets key" -w ${made.bytes.toString("base64")}\n`,
    );
    expect(JSON.parse(await readFile(join(home, "secrets-key.json"), "utf8"))).toMatchObject({
      provider: "keychain",
      keyId: made.id,
      location: account,
    });
    expect((await createHomeKey(home, options).status()).sentence).toBe(
      "Secrets are encrypted. The key is in the macOS login keychain.",
    );
    const reread = await createHomeKey(home, options).get(false);
    expect(reread.id).toBe(made.id);
    // A keychain that waits for its password is reported as such, and asked again later.
    const locked = createHomeKey(home, {
      ...options,
      run: async () => ({ code: undefined, stdout: "", stderr: "", missing: false, timedOut: true }),
    });
    await expect(locked.get(false)).rejects.toThrow("probably locked");
  });

  test("systemd: a user credential made with systemd-creds, and the file fallback on an older systemd", async () => {
    const home = await newHome();
    const config = join(home, "config");
    const system = fakeSystem();
    const options = {
      platform: "linux" as const,
      environment: () => ({ XDG_CONFIG_HOME: config }),
      run: system.run,
      userHome: home,
    };
    const made = await createHomeKey(home, options).get(true);
    const credential = join(config, "credstore.encrypted", system.calls[0]?.args[2]?.slice(7) ?? "");
    expect(system.calls.map(({ command, args }) => [command, ...args])).toEqual([
      ["systemd-creds", "--user", "encrypt", `--name=${credential.split("/").at(-1) ?? ""}`, "-", credential],
      ["systemd-creds", "--user", "decrypt", `--name=${credential.split("/").at(-1) ?? ""}`, credential, "-"],
    ]);
    expect(system.calls[0]?.input).toBe(made.bytes.toString("base64"));
    expect((await stat(credential)).mode & 0o777).toBe(0o600);
    const status = await createHomeKey(home, options).status();
    expect(status).toMatchObject({ provider: "systemd", protectedAtRest: true });
    expect(status.sentence).toContain(credential);

    const older = await newHome();
    const old = fakeSystem(({ args }) =>
      args[0] === "--version"
        ? outcome(0, "systemd 252 (252.39-1~deb12u2)\n")
        : args[1] === "encrypt"
          ? outcome(1, "", "systemd-creds: unrecognized option '--user'")
          : undefined,
    );
    const fallback = createHomeKey(older, { ...options, run: old.run, userHome: older });
    await fallback.get(true);
    expect((await stat(join(older, "secrets.key"))).mode & 0o777).toBe(0o600);
    expect(await fallback.status()).toMatchObject({
      provider: "file",
      protectedAtRest: false,
      sentence: expect.stringContaining(
        "They are not protected against anyone who can read your files, and a copy of the home can read them. No system keychain was available when the key was made: systemd 252 is older than 256",
      ),
    });
  });

  test("env: NOESIS_SECRETS_KEY wins and runs no command; file: chosen explicitly", async () => {
    const home = await newHome();
    const system = fakeSystem();
    const env = createHomeKey(home, {
      platform: "darwin",
      run: system.run,
      environment: () => ({ [KEY_VARIABLE]: keyOf(3) }),
    });
    expect((await env.get(true)).bytes).toEqual(Buffer.alloc(32, 3));
    expect(system.calls).toEqual([]);
    expect(await env.status()).toMatchObject({ provider: "env", protectedAtRest: true });
    const without = createHomeKey(home, { platform: "darwin", run: system.run, environment: () => ({}) });
    await expect(without.get(false)).rejects.toThrow("started without it");

    const chosen = await newHome();
    const file = createHomeKey(chosen, {
      platform: "darwin",
      run: system.run,
      environment: () => ({ NOESIS_SECRETS_PROVIDER: "file" }),
    });
    const made = await file.get(true);
    expect(system.calls).toEqual([]);
    expect((await readFile(join(chosen, "secrets.key"), "utf8")).trim()).toBe(made.bytes.toString("base64"));
    expect((await file.status()).sentence).toContain("chosen with NOESIS_SECRETS_PROVIDER=file");
    // The key goes to another home with export and import.
    const copy = await newHome();
    const imported = createHomeKey(copy, {
      platform: "darwin",
      run: system.run,
      environment: () => ({ NOESIS_SECRETS_PROVIDER: "file" }),
    });
    expect((await imported.importKey(await file.exportKey())).id).toBe(made.id);
  });
});

test("a lock whose process ended does not hold anybody up", async () => {
  const path = join(await newHome(), "auth.json");
  const { pid = 0 } = spawnSync(process.execPath, ["--version"]);
  await writeFile(
    `${path}.lock`,
    JSON.stringify({ token: "old", pid, hostname: hostname(), createdAt: Date.now() }),
  );
  await expect(withFileLock(path, async () => "done", { timeout: 1_000 })).resolves.toBe("done");
});
