import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { type JsonValue, JsonValueSchema } from "@noesis/domain";
import { z } from "zod";
import type { WorkspacePaths } from "./types.ts";

const LOCK_WAIT_MS = 10_000;
const SQLITE_BUSY = 5;

export type DatabaseRow = Readonly<Record<string, SQLOutputValue>>;

export interface WorkspaceDatabase {
  readonly connection: DatabaseSync;
  readonly transaction: <T>(operation: () => T) => T;
  readonly close: () => void;
}

export async function openWorkspaceDatabase(
  paths: WorkspacePaths,
  now: () => string,
): Promise<WorkspaceDatabase> {
  // Another process may be opening the same home, so every statement waits for its turn.
  const connection = new DatabaseSync(paths.database, { timeout: LOCK_WAIT_MS });
  try {
    await enableWriteAheadLog(connection);
    connection.exec("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;");
    await applyMigrations(connection, now);
  } catch (error) {
    connection.close();
    throw error;
  }

  const transaction = <T>(operation: () => T): T => {
    connection.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      connection.exec("COMMIT");
      return result;
    } catch (error) {
      connection.exec("ROLLBACK");
      throw error;
    }
  };

  return Object.freeze({
    connection,
    transaction,
    close: () => connection.close(),
  });
}

/**
 * SQLite refuses this switch at once, without the usual wait, while another process is making it on
 * a new database. The setting lives in the file, so afterwards this only reads it.
 */
async function enableWriteAheadLog(connection: DatabaseSync): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      connection.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      const busy = error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY;
      if (!busy || Date.now() > deadline) throw error;
      await delay(20);
    }
  }
}

/** The process that has this home, if it still runs. */
export function liveRuntimeOwner(
  connection: DatabaseSync,
): { readonly ownerId: string; readonly pid: number } | undefined {
  const table = connection
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'runtime_owner'")
    .get();
  const row =
    table && connection.prepare("SELECT owner_id, pid FROM runtime_owner WHERE singleton = 1").get();
  if (!row) return undefined;
  const pid = z.number().int().parse(row["pid"]);
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return undefined;
  }
  return { ownerId: requiredString(row, "owner_id"), pid };
}

async function applyMigrations(connection: DatabaseSync, now: () => string): Promise<void> {
  const migrationDirectory = new URL("../migrations/", import.meta.url);
  const files = (await readdir(migrationDirectory)).filter((file) => file.endsWith(".sql")).sort();
  const readApplied = (): ReadonlySet<number> => {
    const existingTable = connection
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    if (existingTable === undefined) return new Set();
    return new Set(
      connection
        .prepare("SELECT version FROM schema_migrations")
        .all()
        .map((row) => z.number().int().parse(row["version"])),
    );
  };
  const applied = readApplied();
  // What a newer release stored may not be what this one would read or write.
  const known = Number.parseInt(files.at(-1) ?? "0", 10);
  if (Math.max(0, ...applied) > known)
    throw new Error("A newer version of Noesis has used this home. Run `noesis update` to open it.");

  // SQLite cannot rebuild a table that other tables reference while foreign keys are enforced, and
  // the setting cannot change inside a transaction. Each migration therefore runs with foreign keys
  // off and commits only if the whole database still passes the foreign key check.
  connection.exec("PRAGMA foreign_keys = OFF");
  try {
    for (const file of files) {
      const match = /^(\d+)_/.exec(file);
      if (!match?.[1]) throw new Error(`Invalid workspace migration filename: ${file}`);
      const version = Number(match[1]);
      if (applied.has(version)) continue;
      const sql = await readFile(new URL(file, migrationDirectory), "utf8");
      connection.exec("BEGIN IMMEDIATE");
      try {
        // Another process may have applied it while this one waited for the lock.
        if (readApplied().has(version)) {
          connection.exec("COMMIT");
          continue;
        }
        // A running server keeps the schema it was written for.
        const owner = liveRuntimeOwner(connection);
        if (owner)
          throw Object.assign(
            new Error(
              `A Noesis server of another version is using this home (pid ${String(owner.pid)}). Run \`noesis server stop\` first.`,
            ),
            { code: "home-in-use" },
          );
        connection.exec(sql);
        const violation = connection.prepare("PRAGMA foreign_key_check").get();
        if (violation !== undefined)
          throw new Error(
            `Foreign key check failed in ${String(violation["table"])} referencing ${String(violation["parent"])}`,
          );
        connection
          .prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
          .run(version, file, now());
        connection.exec("COMMIT");
      } catch (error) {
        connection.exec("ROLLBACK");
        if (error instanceof Error && "code" in error && error.code === "home-in-use") throw error;
        throw new Error(`Workspace migration ${file} failed`, {
          cause: error,
        });
      }
    }
  } finally {
    connection.exec("PRAGMA foreign_keys = ON");
  }
}

export function parseJson(value: SQLOutputValue): JsonValue {
  const text = z.string().parse(value);
  return JsonValueSchema.parse(JSON.parse(text));
}

export function requiredString(row: DatabaseRow | undefined, field: string): string {
  if (row === undefined) throw new Error(`Expected a row containing ${field}`);
  return z.string().parse(row[field]);
}

export function optionalString(row: DatabaseRow | undefined, field: string): string | undefined {
  if (row === undefined) throw new Error(`Expected a row containing ${field}`);
  return z
    .string()
    .nullable()
    .transform((value) => value ?? undefined)
    .parse(row[field]);
}

export function requiredNumber(row: DatabaseRow | undefined, field: string): number {
  if (row === undefined) throw new Error(`Expected a row containing ${field}`);
  return z.number().parse(row[field]);
}
