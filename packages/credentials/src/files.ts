import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

export function isCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}

function assertOwned(path: string, metadata: Stats): void {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && metadata.uid !== uid)
    throw new Error(`${path}: refusing credentials owned by uid ${String(metadata.uid)}`);
}

/** The folder of a credential file: a real 0700 directory of this user. */
export async function secureDirectory(path: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(directory);
  if (metadata.isSymbolicLink())
    throw new Error(`${directory}: refusing to use a symbolic link as the credential directory`);
  if (!metadata.isDirectory()) throw new Error(`${directory}: the credential directory is not a directory`);
  assertOwned(directory, metadata);
  if ((metadata.mode & 0o777) === 0o700) return;
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (opened.dev !== metadata.dev || opened.ino !== metadata.ino)
      throw new Error(`${directory}: the credential directory changed while it was checked`);
    await handle.chmod(0o700);
  } finally {
    await handle.close();
  }
}

/** The text of an owner-only file, or undefined when there is none. It is made 0600 if it was not. */
export async function readOwnerFile(path: string): Promise<string | undefined> {
  await secureDirectory(path);
  // The checks are made on the file that was opened, so a write that renames another file over it
  // in between changes nothing. O_NONBLOCK keeps a FIFO in its place from stalling the read.
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    if (isCode(error, "ELOOP"))
      throw new Error(`${path}: refusing to read or replace a symbolic link as credentials`);
    throw error;
  }
  try {
    const opened = await handle.stat();
    // A hard link would let another name reach the credentials. No link at all means that a write
    // renamed a newer file over this one after it was opened, and this one is still whole.
    if (!opened.isFile() || opened.nlink > 1) throw new Error(`${path}: unsafe credential file`);
    assertOwned(path, opened);
    if ((opened.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** Replaces an owner-only file at once: a 0600 temporary file, synced, then renamed over it. */
export async function writeOwnerFile(path: string, text: string): Promise<void> {
  await secureDirectory(path);
  const temporary = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    const existing = await lstat(path).catch((cause: unknown) => {
      if (isCode(cause, "ENOENT")) return undefined;
      throw cause;
    });
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1))
      throw new Error(`${path}: refusing to replace unsafe credential file`);
    await rename(temporary, path);
    const directory = await open(
      dirname(path),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
