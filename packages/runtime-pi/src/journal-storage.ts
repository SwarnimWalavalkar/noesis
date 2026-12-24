import {
  list,
  prepareStorageCommit,
  resolveListReadOptions,
  validateCommittedWrites,
  value,
  type CommitResult,
  type CommittedWrite,
  type Entry,
  type EntryScan,
  type EntryStructure,
  type ListElement,
  type ListReadOptions,
  type SessionStats,
  type Storage,
  type StorageBranchScan,
  type StoredValue,
  type UsageRow,
  type UsageScan,
  type Value,
  type ValueList,
  type Write,
} from "@earendil-works/pi-agent-core/harness/session";
import type { Context } from "@earendil-works/pi-agent-core";
import type { AgentRunJournal } from "@noesis/agent-types";
import { createConditionalObject, type JsonValue } from "@noesis/domain";
import { z } from "zod";

/** Streamed pieces of an answer. A request that was cut off is asked again, so they are not kept. */
const STREAMED_NAMESPACE = "pi.pending.assistant_frame";

const sequence = z.number().int().positive();
const committedWritesSchema = z.array(
  z.discriminatedUnion("kind", [
    z.looseObject({
      kind: z.literal("entry"),
      seq: sequence,
      id: z.string(),
      parentId: z.string().nullable(),
      type: z.enum(["message", "compaction", "branch_summary", "custom"]),
      timestamp: z.number(),
    }),
    z.looseObject({ kind: z.literal("usage"), seq: sequence, id: z.string(), usage: z.looseObject({}) }),
    z.looseObject({
      kind: z.literal("value"),
      op: z.enum(["set", "delete"]),
      seq: sequence,
      namespace: z.string(),
      key: z.string(),
    }),
    z.looseObject({
      kind: z.literal("list"),
      op: z.enum(["append", "delete"]),
      seq: sequence,
      namespace: z.string(),
      key: z.string(),
    }),
  ]),
);

/**
 * Only this file writes them, and the run's header names the same Pi version. The schema checks what this
 * storage itself relies on. Pi checks its own state when it restores the lane.
 */
const readCommittedWrites = (stored: JsonValue): readonly CommittedWrite[] =>
  z
    .custom<readonly CommittedWrite[]>((writes) => committedWritesSchema.safeParse(writes).success)
    .parse(stored);

function writtenJson(writes: readonly CommittedWrite[]): JsonValue {
  // SAFETY: Pi's storage contract is JSON. Dropping undefined properties is what every JSON storage does.
  return JSON.parse(JSON.stringify(writes)) as JsonValue;
}

function physicalKey(address: { readonly namespace: string; readonly key: string }): string {
  return `${address.namespace}\u0000${address.key}`;
}

function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0) ?? 0);
  const rightPoints = Array.from(right, (character) => character.codePointAt(0) ?? 0);
  for (const [index, point] of leftPoints.entries()) {
    const other = rightPoints[index];
    if (other === undefined) return 1;
    if (point !== other) return point - other;
  }
  return leftPoints.length - rightPoints.length;
}

type Usage = UsageRow["usage"];
const noUsage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function addUsage(left: Usage, right: Usage): Usage {
  const sum: Usage = {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    totalTokens: left.totalTokens + right.totalTokens,
    cost: {
      input: left.cost.input + right.cost.input,
      output: left.cost.output + right.cost.output,
      cacheRead: left.cost.cacheRead + right.cost.cacheRead,
      cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
      total: left.cost.total + right.cost.total,
    },
  };
  if (left.cacheWrite1h !== undefined || right.cacheWrite1h !== undefined)
    sum.cacheWrite1h = (left.cacheWrite1h ?? 0) + (right.cacheWrite1h ?? 0);
  if (left.reasoning !== undefined || right.reasoning !== undefined)
    sum.reasoning = (left.reasoning ?? 0) + (right.reasoning ?? 0);
  return sum;
}

export interface JournalStorage extends Storage {
  /**
   * From the next commit on, everything is durable before it is visible. That commit opens the
   * journal with all earlier ones, so a journal always holds a run that was accepted.
   */
  readonly begin: (header: JsonValue) => void;
}

/**
 * Pi's storage for one run. Pi reads from memory. With a journal every commit is written there first,
 * and a later process reads the same state back from its entries. It knows nothing about foreground
 * turns, so any run with a journal can use it.
 */
export function createJournalStorage(options: {
  readonly journal?: AgentRunJournal;
  /** The entries of a run that goes on. Its journal is already open. */
  readonly entries?: readonly JsonValue[];
  readonly now?: () => number;
}): JournalStorage {
  const { journal } = options;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const usage = new Map<string, UsageRow>();
  const values = new Map<string, StoredValue<unknown>>();
  const lists = new Map<string, readonly ListElement<unknown>[]>();
  let stats: SessionStats = { messageCount: 0, usage: noUsage };
  let nextSeq = 1;
  let header: JsonValue | undefined;
  let unwritten: readonly CommittedWrite[] = [];
  let journalOpen = false;
  let queue: Promise<unknown> = Promise.resolve();
  let closed: Promise<void> | undefined;

  const validate = (writes: readonly CommittedWrite[]): void =>
    validateCommittedWrites(writes, nextSeq, {
      hasEntryOrUsageId: (id) => entries.has(id) || usage.has(id),
      hasEntryId: (id) => entries.has(id),
    });
  const apply = (writes: readonly CommittedWrite[]): void => {
    for (const write of writes) {
      if (write.kind === "entry") {
        const { kind: _kind, ...entry } = write;
        // SAFETY: Removing the discriminant turns a committed entry write back into its entry.
        entries.set(entry.id, entry as Entry);
        if (entry.type === "message") stats = { ...stats, messageCount: stats.messageCount + 1 };
      } else if (write.kind === "usage") {
        const { kind: _kind, ...row } = write;
        usage.set(row.id, row);
        stats = { ...stats, usage: addUsage(stats.usage, row.usage) };
      } else if (write.kind === "value") {
        if (write.op === "delete") values.delete(physicalKey(write));
        else
          values.set(physicalKey(write), {
            address: value(write.namespace, write.key),
            value: write.value,
            seq: write.seq,
          });
      } else if (write.op === "delete") lists.delete(physicalKey(write));
      else {
        const key = physicalKey(write);
        lists.set(key, [...(lists.get(key) ?? []), { seq: write.seq, value: write.value }]);
      }
      nextSeq = write.seq + 1;
    }
  };
  const persist = async (writes: readonly CommittedWrite[]): Promise<void> => {
    if (!journal) return;
    const kept = writes.filter(
      (write) => !(write.kind === "list" && write.op === "append" && write.namespace === STREAMED_NAMESPACE),
    );
    if (journalOpen) {
      if (kept.length > 0) await journal.append(writtenJson(kept));
      return;
    }
    if (header === undefined) {
      unwritten = [...unwritten, ...kept];
      return;
    }
    await journal.open(header, writtenJson([...unwritten, ...kept]));
    journalOpen = true;
    unwritten = [];
  };
  for (const stored of options.entries ?? []) {
    const writes = readCommittedWrites(stored);
    validate(writes);
    apply(writes);
    journalOpen = true;
  }

  const read = async <T>(answer: () => T): Promise<T> => {
    if (closed) throw new Error("Journal storage is closed");
    return answer();
  };
  const scanBranch = (query: StorageBranchScan): Entry[] => {
    const start = entries.get(query.start);
    if (!start) throw new Error(`Unknown branch start: ${query.start}`);
    const path = [start];
    for (let parentId = start.parentId; parentId !== null;) {
      const parent = entries.get(parentId);
      if (!parent) throw new Error("Corrupt branch: missing parent");
      path.push(parent);
      parentId = parent.parentId;
    }
    if (query.order === "oldestFirst") path.reverse();
    const stop = path.findIndex((entry) => entry.id === query.stopAtId || entry.type === query.stopAtType);
    const { cursor } = query;
    const found = (stop < 0 ? path : path.slice(0, stop + 1)).filter(
      (entry) =>
        (query.type === undefined || entry.type === query.type) &&
        (query.customType === undefined || entry.customType === query.customType) &&
        (cursor === undefined ||
          (query.order === "oldestFirst" ? entry.seq > cursor.seq : entry.seq < cursor.seq)),
    );
    return query.limit === undefined ? found : found.slice(0, Math.max(0, query.limit));
  };
  const scanRows = <T extends { readonly seq: number }>(
    rows: Iterable<T>,
    query: UsageScan,
    matches: (row: T) => boolean = () => true,
  ): T[] => {
    const found = [...rows].filter(
      (row) =>
        matches(row) &&
        (query.fromSeq === undefined || row.seq >= query.fromSeq) &&
        (query.toSeq === undefined || row.seq <= query.toSeq),
    );
    if (query.order === "desc") found.reverse();
    return query.limit === undefined ? found : found.slice(0, Math.max(0, Math.trunc(query.limit)));
  };

  return Object.freeze({
    begin: (next: JsonValue) => {
      header = next;
    },
    commit: async (writes: Write[], _context: Context): Promise<CommitResult> => {
      if (closed) throw new Error("Journal storage is closed");
      const committed = queue.then(async () => {
        const prepared = prepareStorageCommit(writes, nextSeq, now());
        validate(prepared.writes);
        await persist(prepared.writes);
        apply(prepared.writes);
        return { ...prepared.result, stats };
      });
      queue = committed.catch(() => undefined);
      return committed;
    },
    getEntries: (ids: string[]) =>
      read(
        () =>
          new Map(
            ids.flatMap((id) => {
              const entry = entries.get(id);
              return entry ? [[id, entry] as const] : [];
            }),
          ),
      ),
    // SAFETY: An address carries the type of the value that was stored under it.
    getValue: <T>(address: Value<T>) =>
      read(() => values.get(physicalKey(address)) as StoredValue<T> | undefined),
    scanValues: <T>(prefix: Value<T>) =>
      read(
        () =>
          // SAFETY: See getValue.
          [...values.values()]
            .filter(
              ({ address }) => address.namespace === prefix.namespace && address.key.startsWith(prefix.key),
            )
            .sort((left, right) =>
              compareCodePoints(left.address.key, right.address.key),
            ) as StoredValue<T>[],
      ),
    readList: <T>(address: ValueList<T>, readOptions: ListReadOptions | undefined) =>
      read(() => {
        const { cursor, limit, order } = resolveListReadOptions(readOptions);
        const stored = lists.get(physicalKey(list(address.namespace, address.key))) ?? [];
        const found = stored.filter(
          ({ seq }) => cursor === undefined || (order === "asc" ? seq > cursor.seq : seq < cursor.seq),
        );
        // SAFETY: See getValue.
        return (order === "asc" ? found : found.toReversed()).slice(0, limit) as ListElement<T>[];
      }),
    scanBranch: (query: StorageBranchScan) => read(() => scanBranch(query)),
    scanBranchStructure: (query: StorageBranchScan) =>
      read(() =>
        scanBranch(query).map(({ id, parentId, seq, timestamp, type, customType }): EntryStructure =>
          createConditionalObject({ id, parentId, seq, timestamp, type })
            .addOptional(customType === undefined ? undefined : { customType })
            .finish(),
        ),
      ),
    scanEntries: (query: EntryScan) =>
      read(() =>
        scanRows(
          entries.values(),
          query,
          (entry) =>
            (query.type === undefined || entry.type === query.type) &&
            (query.customType === undefined || entry.customType === query.customType),
        ),
      ),
    scanUsage: (query: UsageScan) => read(() => scanRows(usage.values(), query)),
    getStats: () => read(() => stats),
    close: () => {
      closed ??= queue.then(() => undefined);
      return closed;
    },
  });
}
