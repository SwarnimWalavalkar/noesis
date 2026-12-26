import type { LearningAuditSnapshot, LearningPrimitive } from "@noesis/protocol";
import { createConditionalObject } from "@noesis/domain";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createPiAgentRuntime } from "@noesis/runtime-pi";
import { describe, expect, test, vi } from "vitest";
import {
  CONTROLLED_PI_MODEL,
  CONTROLLED_PI_PROVIDER,
  createControlledPiModels,
} from "../../runtime-pi/test/support/controlled-pi-models.ts";
import { createLearningAuditOverlay, startNoesisTui } from "../src/index.ts";
import { ANSI } from "../src/theme.ts";
import { createInMemoryTestRuntime } from "./support/in-memory-runtime.ts";
import { createTestTerminal } from "./support/test-terminal.ts";
const ENTER = "\r";
const TAB = "\t";
const DOWN = "\u001b[B";
const ESCAPE = "\u001b";
const NOW = new Date("2026-08-14T12:00:00.000Z");
function record(
  input: Partial<LearningPrimitive> & Pick<LearningPrimitive, "id" | "kind" | "group" | "title">,
): LearningPrimitive {
  return Object.freeze({
    status: "recorded",
    tone: "neutral",
    summary: "Inspectable learning evidence",
    evidence: Object.freeze([]),
    evidencePreviews: Object.freeze([]),
    consideredEvidenceCount: 0,
    consideredEvidencePreviews: Object.freeze([]),
    relations: Object.freeze([]),
    detailSections: Object.freeze([]),
    rawJson: '{"schemaVersion":1}',
    ...input,
  });
}
const snapshot: LearningAuditSnapshot = Object.freeze({
  projectId: "project-1",
  sessionId: "session-1",
  generatedAt: "2026-08-14T00:00:00.000Z",
  reflection: Object.freeze({
    mode: "scheduled",
    newTurns: 3,
    nextRun: "2026-08-14T04:00:00.000Z",
    lastPass: Object.freeze({
      finishedAt: "2026-08-13T04:00:00.000Z",
      turns: 12,
      sessionId: "session-reflect",
      report: "Merged two Capabilities.",
    }),
  }),
  primitives: Object.freeze([
    record({
      id: "capability:adaptation-path",
      kind: "capability",
      group: "capabilities",
      status: "active · relevant",
      tone: "active",
      title: "Use the existing adaptation path instead of editing protected files.",
      summary: "The correction establishes a reusable constraint.",
      occurredAt: "2026-08-14T00:00:02.000Z",
      sessionId: "session-1",
      capabilityId: "adaptation-path",
      capabilityRevisionId: "revision-1",
      capabilityBundleDigest: "a".repeat(64),
      capabilityBindingRevision: 1,
      capabilityFacets: Object.freeze(["instruction"]),
      capabilityState: "active",
      capabilityActivationMode: "relevant",
      capabilityScope: "global",
      evidence: Object.freeze([
        "messages:message-1",
        "messages:message-2",
        "messages:message-3",
        "messages:message-4",
        "messages:message-5",
      ]),
      evidencePreviews: Object.freeze([
        Object.freeze({
          identity: "messages:message-1",
          label: "USER",
          excerpt: "Please propose the capability through adapt.",
          occurredAt: "2026-08-14T00:00:00.000Z",
          redacted: false,
        }),
        Object.freeze({
          identity: "messages:message-2",
          label: "ASSISTANT",
          excerpt: "The existing adaptation path already covers this request.",
          occurredAt: "2026-08-14T00:00:00.250Z",
          redacted: false,
        }),
        Object.freeze({
          identity: "messages:message-3",
          label: "USER",
          excerpt: "Keep the change on the existing adaptation path.",
          occurredAt: "2026-08-14T00:00:00.500Z",
          redacted: false,
        }),
      ]),
      consideredEvidenceCount: 25,
      consideredEvidencePreviews: Object.freeze([
        Object.freeze({
          identity: "messages:message-considered",
          label: "TOOL",
          excerpt: "files.list completed with the project tree.",
          occurredAt: "2026-08-14T00:00:01.000Z",
          redacted: false,
        }),
        Object.freeze({
          identity: "messages:message-considered-2",
          label: "ASSISTANT",
          excerpt: "Listed the project files before proposing the change.",
          occurredAt: "2026-08-14T00:00:01.500Z",
          redacted: false,
        }),
        Object.freeze({
          identity: "tool_calls:call-considered-3",
          label: "TOOL",
          excerpt: "search.query returned the existing adaptation skill.",
          occurredAt: "2026-08-14T00:00:01.750Z",
          redacted: false,
        }),
      ]),
      detailSections: Object.freeze([
        Object.freeze({
          title: "WHAT CHANGED",
          entries: Object.freeze([
            Object.freeze({ label: "effects", value: "instruction" }),
            Object.freeze({
              label: "instruction",
              value: "capabilities/adaptation-path/instructions.md\nUse adapt for self-extension requests.",
            }),
            Object.freeze({ label: "materials", value: "1 instruction" }),
          ]),
        }),
        Object.freeze({
          title: "BEHAVIOR",
          entries: Object.freeze([
            Object.freeze({ label: "scope", value: "Global" }),
            Object.freeze({ label: "selection", value: "Selected when semantically relevant" }),
            Object.freeze({ label: "state", value: "Active" }),
          ]),
        }),
        Object.freeze({
          title: "WHY",
          entries: Object.freeze([
            Object.freeze({ label: "reason", value: "The correction establishes a reusable constraint." }),
            Object.freeze({ label: "expected effect", value: "Protected files remain unchanged." }),
          ]),
        }),
        Object.freeze({
          title: "PROVENANCE",
          entries: Object.freeze([
            Object.freeze({ label: "origin", value: "Ambient reflection after a settled foreground turn" }),
          ]),
        }),
      ]),
      relations: Object.freeze([
        {
          label: "authored by reflection",
          targetId: "reflection:reflection-1",
          targetTitle: "Use the existing adaptation path instead of editing protected files.",
        },
      ]),
    }),
    record({
      id: "reflection:reflection-1",
      kind: "reflection",
      group: "reflection",
      status: "adjusted\nINJECTED STATUS ROW",
      tone: "positive",
      title: "Use the existing adaptation path instead of editing protected files.",
      summary: "The correction establishes a reusable constraint.",
      sessionId: "session-1",
      occurredAt: "2026-08-14T00:00:02.000Z",
      evidence: Object.freeze([
        "messages:message-1",
        "messages:message-2",
        "messages:message-3",
        "messages:message-4",
        "messages:message-5",
      ]),
      evidencePreviews: Object.freeze([
        Object.freeze({
          identity: "messages:message-1",
          label: "USER",
          excerpt: "Please propose the capability through adapt.",
          occurredAt: "2026-08-14T00:00:00.000Z",
          redacted: false,
        }),
        Object.freeze({
          identity: "messages:message-2",
          label: "ASSISTANT",
          excerpt: "The existing adaptation path already covers this request.",
          occurredAt: "2026-08-14T00:00:00.250Z",
          redacted: false,
        }),
        Object.freeze({
          identity: "messages:message-3",
          label: "USER",
          excerpt: "Keep the change on the existing adaptation path.",
          occurredAt: "2026-08-14T00:00:00.500Z",
          redacted: false,
        }),
      ]),
      consideredEvidenceCount: 25,
      consideredEvidencePreviews: Object.freeze([
        Object.freeze({
          identity: "messages:message-considered",
          label: "TOOL",
          excerpt: "files.list completed with the project tree.",
          occurredAt: "2026-08-14T00:00:01.000Z",
          redacted: false,
        }),
        Object.freeze({
          identity: "messages:message-considered-2",
          label: "ASSISTANT",
          excerpt: "Listed the project files before proposing the change.",
          occurredAt: "2026-08-14T00:00:01.500Z",
          redacted: false,
        }),
        Object.freeze({
          identity: "tool_calls:call-considered-3",
          label: "TOOL",
          excerpt: "search.query returned the existing adaptation skill.",
          occurredAt: "2026-08-14T00:00:01.750Z",
          redacted: false,
        }),
      ]),
      detailSections: Object.freeze([
        Object.freeze({
          title: "Decision",
          entries: Object.freeze([
            Object.freeze({
              label: "Outcome",
              value: "Applied project strategy",
            }),
            Object.freeze({
              label: "Why",
              value: "The correction establishes a reusable constraint.",
            }),
          ]),
        }),
        Object.freeze({
          title: "What changed",
          entries: Object.freeze([
            Object.freeze({
              label: "Before",
              value: "No project strategy was active.",
            }),
            Object.freeze({
              label: "Now",
              value: "Use adapt for self-extension requests.",
            }),
            Object.freeze({
              label: "Success looks like",
              value: "Protected files remain unchanged.",
            }),
          ]),
        }),
      ]),
      relations: Object.freeze([
        {
          label: "revision",
          targetId: "capability_revision:revision-1",
          targetTitle: "Use narrower\nresearch first",
        },
      ]),
    }),
    record({
      id: "reflection:failed-1",
      kind: "reflection",
      group: "reflection",
      status: "failed",
      tone: "negative",
      title: "Reflection failed",
      summary: "The reflector stopped before a decision.",
      sessionId: "session-1",
      occurredAt: "2026-08-14T00:00:03.000Z",
    }),
    record({
      id: "reflection:reflection-routine",
      kind: "reflection",
      group: "reflection",
      status: "no_change",
      title: "No lasting change",
      summary: "The reflector found no durable lesson with a credible future use.",
      sessionId: "session-1",
      occurredAt: "2026-08-14T00:00:01.500Z",
      consideredEvidenceCount: 4,
    }),
    record({
      id: "capability_revision:revision-1",
      kind: "capability_revision",
      group: "history",
      status: "observing",
      title: "Use narrower research first",
      summary: "A project revision",
      sessionId: "session-2",
      occurredAt: "2026-08-14T00:00:01.000Z",
      rawJson: '{"hypothesis":"Use narrower research first"}',
    }),
    record({
      id: "capability_gate:gate-1",
      kind: "capability_gate",
      group: "activation",
      status: "completed · baseline",
      tone: "positive",
      title: "baseline trial",
      summary: "Use narrower research first",
      sessionId: "session-1",
      occurredAt: "2026-08-14T00:00:00.500Z",
    }),
    record({
      id: "capability_gate:gate-2",
      kind: "capability_gate",
      group: "activation",
      status: "passed",
      title: "Evaluation\u001b]8;;https://hostile.test\u0007injected\u001b]8;;\u0007",
    }),
  ]),
});
const unexpectedManagement = async (): Promise<never> => {
  throw new Error("Unexpected Capability change");
};
function createHarness(focusRecordId?: string) {
  let closes = 0;
  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  const component = createLearningAuditOverlay(
    createConditionalObject({
      runtime: { inspectLearningAudit: async () => snapshot, manageCapability: unexpectedManagement },
      sessionId: "session-1",
      colorEnabled: false,
      height: () => 33,
      requestRender: () => undefined,
      close: () => {
        closes += 1;
      },
      now: () => NOW,
    } as const)
      .addOptional(focusRecordId ? { focusRecordId } : undefined)
      .finish(),
  );
  return {
    component,
    get closes() {
      return closes;
    },
    output: (width = 110) => component.render(width).join("\n"),
  };
}
describe("learning audit overlay", () => {
  test("active-only entry filters paused Capabilities while all activity remains accessible", async () => {
    const component = createLearningAuditOverlay({
      runtime: {
        manageCapability: unexpectedManagement,
        inspectLearningAudit: async () => ({
          ...snapshot,
          primitives: [
            record({
              id: "active",
              kind: "capability",
              group: "capabilities",
              title: "Active example",
              capabilityState: "active",
            }),
            record({
              id: "paused",
              kind: "capability",
              group: "capabilities",
              title: "Paused example",
              capabilityState: "paused",
            }),
          ],
        }),
      },
      sessionId: "session-1",
      colorEnabled: false,
      height: () => 32,
      requestRender: () => undefined,
      close: () => undefined,
      activeOnly: true,
    });
    await vi.waitFor(() => expect(component.render(100).join("\n")).toContain("Active example"));
    expect(component.render(100).join("\n")).not.toContain("Paused example");
    expect(component.render(100).join("\n")).toContain("active only");
    component.handleInput?.("a");
    expect(component.render(100).join("\n")).toContain("Paused example");
    component.dispose();
  });
  test("opens from /learning as a focused Pi TUI overlay", async () => {
    const controlled = createControlledPiModels();
    const agent = createPiAgentRuntime(process.cwd(), controlled.models);
    const runtime = Object.freeze({
      ...createInMemoryTestRuntime(agent),
      inspectLearningAudit: async () => snapshot,
    });
    const terminal = createTestTerminal();
    const running = startNoesisTui(
      runtime,
      { provider: CONTROLLED_PI_PROVIDER, model: CONTROLLED_PI_MODEL },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    terminal.type("  /learning\r");
    await vi.waitFor(() => expect(terminal.output).toContain("Controlled completion for:   /learning"));
    expect(terminal.output).not.toContain("LEARNING · audit ledger");
    terminal.type("/learning\r");
    await vi.waitFor(() => expect(terminal.output).toContain("LEARNING · capabilities"));
    expect(terminal.output).toContain("Use the existing adaptation path");
    expect(terminal.output).toContain("1 routine");
    terminal.send(ESCAPE);
    terminal.type("after audit\r");
    await vi.waitFor(() => expect(terminal.output).toContain("after audit"));
    terminal.type("/quit\n");
    await running;
  });
  test("shows Capabilities by default and keeps reflection history auditable", async () => {
    const harness = createHarness();
    await vi.waitFor(() => expect(harness.output()).toContain("LEARNING · capabilities"));
    expect(harness.output()).toContain(
      "Use the existing adaptation path instead of editing protected files.",
    );
    expect(harness.output()).toContain("[Instruction]");
    expect(harness.output()).not.toContain("No lasting change");
    expect(harness.output()).not.toContain("baseline trial");
    expect(harness.output()).toContain("1 routine hidden");
    expect(harness.output()).not.toContain("◇ reflection");
    expect(harness.output()).not.toContain("◌ history");
    expect(harness.output()).not.toContain("Reflection failed");
    expect(harness.output()).not.toContain("Use narrower research first");
    expect(harness.output()).toContain("12h ago");
    expect(harness.output()).toContain("r refresh");
    expect(harness.output()).not.toContain("\u001b]");
    harness.component.handleInput?.("a");
    expect(harness.output()).toContain("No lasting change");
    expect(harness.output()).toContain("baseline trial");
    expect(harness.output()).not.toContain("Reflection failed");
    expect(harness.output()).toContain("1 failed · x shows");
    harness.component.handleInput?.("x");
    expect(harness.output()).toContain("Reflection failed");
    expect(harness.output()).toContain("× failed");
    harness.component.handleInput?.("a");
    harness.component.handleInput?.("s");
    expect(harness.output()).toContain("current session · 1 visible");
    expect(harness.output()).not.toContain("Use narrower research first");
    harness.component.handleInput?.("s");
    harness.component.handleInput?.("f");
    expect(harness.output()).toContain("Nothing in this view.");
    expect(harness.output()).not.toContain("Use the existing adaptation path");
  });
  test("explains a Capability with cited evidence and keeps identities in raw authority", async () => {
    const harness = createHarness();
    await vi.waitFor(() => expect(harness.output()).toContain("Use the existing adaptation path"));
    harness.component.handleInput?.(ENTER);
    expect(harness.output()).toContain("WHAT CHANGED");
    expect(harness.output()).toContain("Use adapt for self-extension requests.");
    expect(harness.output()).toContain("USER");
    expect(harness.output()).toContain("Please propose the capability through adapt.");
    expect(harness.output()).toContain("2026-08-14 00:00:02 UTC");
    expect(harness.output()).not.toContain("\nINJECTED STATUS ROW");
    expect(harness.output()).toContain("EVIDENCE CITED · 5");
    expect(harness.output()).toContain("tab to choose");
    expect(harness.output()).toContain("tab next");
    expect(harness.output()).not.toContain("i expands");
    expect(harness.output()).not.toContain("i inputs");
    expect(harness.output()).not.toContain("Keep the change on the existing adaptation path.");
    expect(harness.output()).not.toContain("search.query returned the existing adaptation skill.");
    expect(harness.output()).not.toContain("more exact references in raw");
    harness.component.handleInput?.(ENTER);
    expect(harness.output()).toContain("WHAT CHANGED");
    expect(harness.output()).toContain("Use the existing adaptation path");
    harness.component.handleInput?.(TAB);
    expect(harness.output()).toContain("enter expands");
    expect(harness.output()).toContain("Please propose the capability through adapt.");
    expect(harness.output()).toContain("The existing adaptation path already covers this request.");
    expect(harness.output()).not.toContain("Keep the change on the existing adaptation path.");
    harness.component.handleInput?.(ENTER);
    expect(harness.output()).toContain("Keep the change on the existing adaptation path.");
    expect(harness.output()).toContain("+ 2 more exact references in raw");
    expect(harness.output()).toContain("enter hides");
    harness.component.handleInput?.(TAB);
    expect(harness.output()).toContain("enter expands");
    expect(harness.output()).toContain("25 inputs were reviewed; 5 were cited.");
    expect(harness.output()).toContain("files.list completed with the project tree.");
    expect(harness.output()).toContain("Listed the project files before proposing the change.");
    expect(harness.output()).not.toContain("search.query returned the existing adaptation skill.");
    harness.component.handleInput?.(ENTER);
    expect(harness.output()).toContain("search.query returned the existing adaptation skill.");
    expect(harness.output()).toContain("+ 22 more exact references in raw");
    expect(harness.output()).toContain("enter hides");
    expect(harness.output()).not.toContain("messages:message-considered");
    expect(harness.output()).not.toContain("messages:message-1");
    harness.component.handleInput?.(TAB);
    expect(harness.output()).toContain("enter opens");
    harness.component.handleInput?.(TAB);
    expect(harness.output()).toContain("LEARNING · capability");
    expect(harness.output()).toContain("enter hides");
    expect(harness.output()).not.toContain("Tab decision");
    harness.component.handleInput?.(TAB);
    harness.component.handleInput?.(TAB);
    expect(harness.output()).toContain("enter opens");
    harness.component.handleInput?.(ENTER);
    expect(harness.output()).toContain("LEARNING · reflection");
    harness.component.handleInput?.(" ");
    expect(harness.output()).toContain('"schemaVersion"');
    harness.component.handleInput?.(ESCAPE);
    expect(harness.output()).toContain("Use the existing adaptation path");
  });
  test("supports keyboard navigation and closes cleanly", async () => {
    const harness = createHarness();
    await vi.waitFor(() => expect(harness.output()).toContain("Use the existing adaptation path"));
    harness.component.handleInput?.(DOWN);
    harness.component.handleInput?.(ENTER);
    expect(harness.output()).toContain("WHAT CHANGED");
    expect(harness.output()).toContain("Instruction capability");
    harness.component.handleInput?.(ESCAPE);
    harness.component.handleInput?.(ESCAPE);
    expect(harness.closes).toBe(1);
  });
  test("closes the overlay frame on every row", async () => {
    const harness = createHarness();
    await vi.waitFor(() => expect(harness.output(160)).toContain("LEARNING · capabilities"));
    const rows = harness.component.render(160);
    const plain = (line: string): string =>
      Object.values(ANSI).reduce((text, code) => text.replaceAll(code, ""), line);
    expect(plain(rows[0] ?? "")).toMatch(/^╭─+╮$/u);
    expect(plain(rows.at(-1) ?? "")).toMatch(/^╰─+╯$/u);
    for (const row of rows) {
      expect(visibleWidth(row)).toBe(160);
      expect(plain(row).startsWith("╭") || plain(row).startsWith("│") || plain(row).startsWith("╰")).toBe(
        true,
      );
      expect(plain(row).endsWith("╮") || plain(row).endsWith("│") || plain(row).endsWith("╯")).toBe(true);
    }
    for (const width of [1, 2, 3, 4, 8, 19]) {
      for (const row of harness.component.render(width)) expect(visibleWidth(row)).toBe(width);
    }
  });
  test("renders responsive master-detail panes at wide terminal widths", async () => {
    const harness = createHarness();
    await vi.waitFor(() => expect(harness.output(160)).toContain("▸ CAPABILITIES"));
    const wide = harness.output(160);
    expect(wide).toContain("CAPABILITY");
    expect(wide).toContain("Use the existing adaptation path");
    expect(wide).toContain("WHAT CHANGED");
    expect(wide).toContain("enter opens");
    expect(wide).not.toContain("INPUTS CONSIDERED");
    expect(wide).toContain("│");
    const narrow = harness.output(90);
    expect(narrow).toContain("Use the existing adaptation path");
    expect(narrow).not.toContain("▸ CAPABILITY");
    expect(narrow).not.toContain("WHAT CHANGED");
    harness.component.handleInput?.(ENTER);
    harness.component.handleInput?.(TAB);
    const focused = harness.output(160);
    expect(focused).toContain("LEARNING · capability");
    expect(focused).toContain("EVIDENCE CITED");
    expect(focused).toContain("Please propose the capability through adapt.");
  });
  test("focuses related records with tab and up/down instead of left/right", async () => {
    const harness = createHarness();
    await vi.waitFor(() => expect(harness.output(160)).toContain("Use the existing adaptation path"));
    harness.component.handleInput?.(ENTER);
    expect(harness.output(160)).toContain("LEARNING · capability");
    expect(harness.output(160)).toContain("tab next");
    harness.component.handleInput?.(TAB);
    expect(harness.output(160)).toContain("enter expands");
    harness.component.handleInput?.(TAB);
    expect(harness.output(160)).toContain("enter expands");
    harness.component.handleInput?.(TAB);
    expect(harness.output(160)).toContain("enter opens");
    expect(harness.output(160)).toContain("enter open");
    harness.component.handleInput?.(TAB);
    expect(harness.output(160)).toContain("LEARNING · capability");
    expect(harness.output(160)).toContain("enter expands");
    expect(harness.output(160)).not.toContain("Tab decision");
    harness.component.handleInput?.(TAB);
    harness.component.handleInput?.(TAB);
    expect(harness.output(160)).toContain("enter opens");
    harness.component.handleInput?.(ENTER);
    expect(harness.output(160)).toContain("LEARNING · reflection");
  });
  test("opens /learning onto a remembered decision", async () => {
    const harness = createHarness("capability_revision:revision-1");
    await vi.waitFor(() => expect(harness.output(160)).toContain("LEARNING · capability revision"));
    expect(harness.output(160)).toContain("Use narrower research first");
    expect(harness.output(160)).toContain("▸ REVISION");
  });
  test("finishes loading when a remembered record is outside the bounded snapshot", async () => {
    const harness = createHarness("capability_revision:outside-bounded-snapshot");
    await vi.waitFor(() => expect(harness.output(160)).toContain("LEARNING · capabilities"));
    expect(harness.output(160)).not.toContain("Refreshing the learning ledger");
    expect(harness.output(160)).toContain("Use the existing adaptation path");
  });
  test("expands quiet failed reflections when opening onto one", async () => {
    const harness = createHarness("reflection:failed-1");
    await vi.waitFor(() => expect(harness.output(160)).toContain("Reflection failed"));
    expect(harness.output(160)).toContain("× failed");
  });
  test("opens on everything when nothing was learned yet, and shows the last report whole", async () => {
    const quiet: LearningAuditSnapshot = Object.freeze({
      ...snapshot,
      primitives: Object.freeze([
        record({
          id: "reflection:quiet",
          kind: "reflection",
          group: "reflection",
          status: "no_change",
          title: "No lasting change",
          sessionId: "session-1",
        }),
      ]),
    });
    const component = createLearningAuditOverlay({
      runtime: {
        inspectLearningAudit: async () => quiet,
        manageCapability: unexpectedManagement,
        listTriggerRuns: async () => [
          {
            runId: 1,
            at: "2026-03-02T04:00:00.000Z",
            startedBy: "schedule",
            state: "completed",
            text: "Changed: nothing.\nLeft alone: one slow build, seen only once.",
          },
        ],
      },
      sessionId: "session-1",
      colorEnabled: false,
      height: () => 32,
      requestRender: () => undefined,
      close: () => undefined,
      now: () => NOW,
    });
    await vi.waitFor(() => expect(component.render(110).join("\n")).toContain("No lasting change"));
    component.handleInput?.("a");
    expect(component.render(110).join("\n")).toContain("Most reflections change nothing.");
    component.handleInput?.("l");
    await vi.waitFor(() =>
      expect(component.render(110).join("\n")).toContain("Left alone: one slow build, seen only once."),
    );
  });
  test("manages the live Capability binding from the detail pane", async () => {
    const capability = record({
      id: "capability:concise-research",
      kind: "capability",
      group: "capabilities",
      status: "active · relevant",
      tone: "active",
      title: "Concise research",
      capabilityId: "concise-research",
      capabilityRevisionId: "revision-2",
      capabilityBundleDigest: "a".repeat(64),
      capabilityBindingRevision: 3,
      capabilityState: "active",
      capabilityActivationMode: "relevant",
      capabilityScope: "global",
    });
    const managed: unknown[] = [];
    const component = createLearningAuditOverlay({
      runtime: {
        inspectLearningAudit: async () =>
          Object.freeze({ ...snapshot, primitives: Object.freeze([capability]) }),
        manageCapability: async (intent) => {
          managed.push(intent);
          // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
          return Object.freeze({
            status: "binding_changed" as const,
            capabilityId: capability.capabilityId ?? "concise-research",
            message: "Capability updated",
          });
        },
      },
      sessionId: "session-1",
      colorEnabled: false,
      height: () => 32,
      requestRender: () => undefined,
      close: () => undefined,
      focusRecordId: capability.id,
      now: () => NOW,
    });
    await vi.waitFor(() => expect(component.render(160).join("\n")).toContain("p pause/resume"));
    component.handleInput?.("m");
    await vi.waitFor(() => expect(managed).toHaveLength(1));
    await vi.waitFor(() => expect(component.render(160).join("\n")).not.toContain("Updating capability"));
    component.handleInput?.("p");
    await vi.waitFor(() => expect(managed).toHaveLength(2));
    await vi.waitFor(() => expect(component.render(160).join("\n")).not.toContain("Updating capability"));
    component.handleInput?.("g");
    await vi.waitFor(() => expect(managed).toHaveLength(3));
    expect(managed).toEqual([
      {
        type: "set-activation-mode",
        capabilityId: "concise-research",
        mode: "always",
        expectedBindingRevision: 3,
      },
      {
        type: "pause",
        capabilityId: "concise-research",
        expectedBindingRevision: 3,
      },
      {
        type: "set-scope",
        sessionId: "session-1",
        capabilityId: "concise-research",
        scope: "project",
        expectedBindingRevision: 3,
      },
    ]);
  });
  test("changes a pending Capability gate with natural-language input", async () => {
    const gate = record({
      id: "capability-gate:gate-1",
      kind: "capability_gate",
      group: "activation",
      status: "pending",
      tone: "pending",
      title: "Recovery behavior needs approval",
      gateRequestId: "gate-1",
    });
    const managed: unknown[] = [];
    const component = createLearningAuditOverlay({
      runtime: {
        inspectLearningAudit: async () => Object.freeze({ ...snapshot, primitives: Object.freeze([gate]) }),
        manageCapability: async (intent) => {
          managed.push(intent);
          // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
          return Object.freeze({
            status: "pending" as const,
            capabilityId: "recovery-behavior",
            message: "Capability update pending",
          });
        },
      },
      sessionId: "session-1",
      colorEnabled: false,
      height: () => 32,
      requestRender: () => undefined,
      close: () => undefined,
      focusRecordId: gate.id,
      now: () => NOW,
    });
    await vi.waitFor(() => expect(component.render(120).join("\n")).toContain("c change"));
    component.handleInput?.("c");
    expect(component.render(120).join("\n")).toContain("How should this Capability change?");
    component.handleInput?.("Keep recovery manual and explain the fallback.");
    component.handleInput?.(ENTER);
    await vi.waitFor(() =>
      expect(managed).toEqual([
        {
          type: "change",
          gateRequestId: "gate-1",
          instruction: "Keep recovery manual and explain the fallback.",
        },
      ]),
    );
  });
});
