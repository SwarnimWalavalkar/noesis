import { basename, dirname } from "node:path";
import type { z } from "zod";
import { withFileLock } from "./file-lock.ts";
import { readOwnerFile, secureDirectory, writeOwnerFile } from "./files.ts";
import { type HomeKey, homeKey } from "./home-key.ts";
import { readContent, seal, unseal } from "./sealed.ts";

/** What sealing a file at the first start found. */
export type SealOutcome = "absent" | "already-sealed" | "sealed";

export interface SecureCredentialStore<Credential> {
  readonly path: string;
  readonly read: (key: string) => Promise<Credential | undefined>;
  /** The keys it holds, and nothing of what is kept under them. */
  readonly keys: () => Promise<readonly string[]>;
  readonly write: (key: string, credential: Credential) => Promise<void>;
  readonly update: (key: string, update: (current: Credential | undefined) => Credential) => Promise<void>;
  /** Writes what `change` returns, and nothing when it returns undefined. Resolves to what is kept then. */
  readonly modify: (
    key: string,
    change: (current: Credential | undefined) => Promise<Credential | undefined>,
  ) => Promise<Credential | undefined>;
  readonly delete: (key: string) => Promise<void>;
  readonly deleteIf: (key: string, predicate: (current: Credential | undefined) => boolean) => Promise<void>;
  /** Seals a plain file in place. One that its schema turns down is left as it is, and this throws. */
  readonly seal: () => Promise<SealOutcome>;
  /** Writes the file back as plain JSON, for an older Noesis. */
  readonly unseal: () => Promise<boolean>;
}

const damaged = (path: string): Error =>
  new Error(
    `${path}: this credential file is damaged. Repair it, or delete it and enter its credentials again.`,
  );

/** The JSON text of a credential file, opened when it is sealed. Undefined when there is none. */
async function openText(path: string, key: HomeKey): Promise<string | undefined> {
  const text = await readOwnerFile(path);
  if (text === undefined) return undefined;
  const content = readContent(text);
  if (content.form === "damaged") throw damaged(path);
  if (content.form === "plain") return text;
  const opened = unseal(content.envelope, basename(path), await key.get(false));
  if (opened.ok) return opened.text;
  if (opened.reason === "damaged") throw damaged(path);
  throw new Error(
    `${path} was sealed with another key (${opened.sealedWith}) than the one of this home (${(await key.get(false)).id}). Import the right key with \`noesis secrets key import\`, or delete the file and enter its credentials again. Noesis does not change it.`,
  );
}

/**
 * The JSON text a credential file holds, opened with the key of its home, for code that needs its
 * values but not their meaning. Undefined when the file does not exist.
 */
export async function openCredentialFile(
  path: string,
  key = homeKey(dirname(path)),
): Promise<string | undefined> {
  await secureDirectory(path);
  return await openText(path, key);
}

/**
 * One owner-only file of credentials in a home, sealed with the home's key. Writers take turns, also
 * across processes. Readers do not wait for them: every write replaces the whole file with a rename,
 * so a reader sees the file before or after it. It reads a plain file too, and every write seals it.
 */
export function createSecureCredentialStore<Credential>(
  path: string,
  schema: z.ZodType<Record<string, Credential>>,
  key: HomeKey = homeKey(dirname(path)),
): SecureCredentialStore<Credential> {
  const fileName = basename(path);
  let queue: Promise<void> = Promise.resolve();
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const prior = queue;
    let release: (() => void) | undefined;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      await prior.catch(() => undefined);
      try {
        await secureDirectory(path);
        return await withFileLock(path, operation);
      } finally {
        release?.();
      }
    })();
  };
  const parse = (text: string): Record<string, Credential> => {
    try {
      return schema.parse(JSON.parse(text));
    } catch {
      // The error itself may quote a credential, so it goes no further.
      throw damaged(path);
    }
  };
  const readAll = async (): Promise<Record<string, Credential>> => {
    const text = await openText(path, key);
    return text === undefined ? {} : parse(text);
  };
  const readNow = async (): Promise<Record<string, Credential>> => {
    await secureDirectory(path);
    return await readAll();
  };
  const persist = async (credentials: Readonly<Record<string, Credential>>): Promise<void> => {
    schema.parse(credentials);
    await writeOwnerFile(
      path,
      seal(`${JSON.stringify(credentials, null, 2)}\n`, fileName, await key.get(true)),
    );
  };
  const without = (current: Record<string, Credential>, name: string) =>
    Object.fromEntries(Object.entries(current).filter(([kept]) => kept !== name));

  const store: SecureCredentialStore<Credential> = {
    path,
    read: async (name: string) => (await readNow())[name],
    keys: async () => Object.keys(await readNow()).sort(),
    write: async (name: string, credential: Credential) =>
      await enqueue(async () => await persist({ ...(await readAll()), [name]: credential })),
    update: async (name, change) =>
      await enqueue(async () => {
        const current = await readAll();
        await persist({ ...current, [name]: change(current[name]) });
      }),
    modify: async (name, change) =>
      await enqueue(async () => {
        const current = await readAll();
        const next = await change(current[name]);
        if (next === undefined) return current[name];
        await persist({ ...current, [name]: next });
        return next;
      }),
    delete: async (name: string) =>
      await enqueue(async () => {
        const current = await readAll();
        if (Object.hasOwn(current, name)) await persist(without(current, name));
      }),
    deleteIf: async (name, predicate) =>
      await enqueue(async () => {
        const current = await readAll();
        if (Object.hasOwn(current, name) && predicate(current[name])) await persist(without(current, name));
      }),
    seal: async () =>
      await enqueue(async (): Promise<SealOutcome> => {
        const text = await readOwnerFile(path);
        if (text === undefined) return "absent";
        const content = readContent(text);
        if (content.form === "sealed") {
          await readAll();
          return "already-sealed";
        }
        if (content.form === "damaged") throw damaged(path);
        const parsed = schema.safeParse(content.json);
        if (!parsed.success)
          throw new Error(
            `${path} is not what this file should hold, so it was left as it is and not sealed.`,
          );
        await persist(parsed.data);
        return "sealed";
      }),
    unseal: async () =>
      await enqueue(async () => {
        const text = await openText(path, key);
        if (text === undefined) return false;
        parse(text);
        await writeOwnerFile(path, text);
        return true;
      }),
  };
  return Object.freeze(store);
}
