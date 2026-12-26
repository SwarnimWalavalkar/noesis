import { createStorageConformance } from "@earendil-works/pi-agent-core/harness/session/testing";
import { TODO_CONTEXT } from "@earendil-works/pi-agent-core";
import type { AgentRunJournal } from "@noesis/agent-types";
import type { JsonValue } from "@noesis/domain";
import { createWorkspaceStore } from "../../workspace/src/index.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createJournalStorage } from "../src/journal-storage.ts";

describe("journal storage", () => {
  test("passes Pi's storage conformance suite over the SQLite journal, and reads back what it wrote", async () => {
    const root = await mkdtemp(join(tmpdir(), "noesis-journal-"));
    const store = await createWorkspaceStore(root);
    let runs = 0;
    try {
      const cases = createStorageConformance(async () => {
        runs += 1;
        const runId = `run-${String(runs)}`;
        const { runJournals } = store.operational;
        const writtenAt = "2026-01-01T00:00:00.000Z";
        const journal: AgentRunJournal = {
          open: (header, writes) => runJournals.open({ runId, header, writes, writtenAt }),
          append: (writes) => runJournals.append({ runId, writes, writtenAt }),
          discard: () => runJournals.delete(runId),
        };
        const storage = createJournalStorage({ journal });
        storage.begin({});
        return {
          storage,
          [Symbol.asyncDispose]: async () => {
            const context = TODO_CONTEXT;
            const entries = await storage.scanEntries({}, context).catch(() => undefined);
            const usage = await storage.scanUsage({}, context).catch(() => undefined);
            await storage.close(context);
            const stored: readonly JsonValue[] = (await runJournals.read(runId))?.entries ?? [];
            const again = createJournalStorage({ journal, entries: stored });
            if (entries) expect(await again.scanEntries({}, context)).toEqual(entries);
            if (usage) expect(await again.scanUsage({}, context)).toEqual(usage);
          },
        };
      });
      expect(cases.length).toBeGreaterThan(0);
      for (const item of cases) {
        try {
          await item.run();
        } catch (cause) {
          throw new Error(`${item.group}: ${item.name}`, { cause });
        }
      }
    } finally {
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
