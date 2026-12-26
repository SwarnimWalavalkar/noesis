import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import {
  createSessionPickerItems,
  createStatusFields,
  createTuiLayout,
  elideText,
  executionForInteractionPhase,
  formatContextUsage,
  helpHint,
  initialTuiState,
  reduceTui,
  renderBottomChrome,
  renderHeader,
  renderNoesisState,
  renderStatusLine,
  renderQueuedInputs,
  renderAgentStrip,
  safeTerminalText,
  sessionPickerVisibleCount,
  shouldUseColor,
} from "../src/index.ts";
import { withLocalNotes } from "../src/timeline-adapter.ts";

const stripAnsiCodes = (text: string): string =>
  text.replaceAll(new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, "gu"), "");

describe("Noesis TUI reducer", () => {
  test("local feedback does not split streaming assistant or reasoning text", () => {
    let state = reduceTui(initialTuiState("fake"), { type: "prompt-submitted", text: "inspect" });
    state = reduceTui(state, { type: "reasoning-delta", text: "Thinking" });
    state = reduceTui(state, { type: "system-message", text: "Usage: /skill <name>" });
    state = reduceTui(state, { type: "reasoning-delta", text: " carefully" });
    state = reduceTui(state, { type: "reasoning-reconciled", text: "Thinking carefully." });
    state = reduceTui(state, { type: "stream-delta", text: "Partial" });
    state = reduceTui(state, { type: "system-message", text: "Usage: /run <id>" });
    state = reduceTui(state, { type: "stream-delta", text: " answer" });
    expect(state.timeline.filter((entry) => entry.kind === "message" && entry.role === "assistant")).toEqual([
      { kind: "message", role: "assistant", text: "Partial answer" },
    ]);
    state = reduceTui(state, { type: "stream-reconciled", text: "Complete answer" });
    expect(state.timeline).toEqual([
      { kind: "message", role: "user", text: "inspect" },
      { kind: "reasoning", text: "Thinking carefully." },
      { kind: "message", role: "system", text: "Usage: /skill <name>" },
      { kind: "message", role: "assistant", text: "Complete answer" },
      { kind: "message", role: "system", text: "Usage: /run <id>" },
    ]);
  });

  test("hydration retains local feedback without duplicating durable system messages", () => {
    let state = initialTuiState("fake");
    state = { ...state, trailId: "session" };
    const hydrate = {
      type: "transcript-hydrated",
      trailId: "session",
      transcript: [
        {
          kind: "message",
          role: "system",
          messageId: "durable",
          text: "durable notice",
          createdAt: "2026-08-01T00:00:00Z",
        },
      ],
    } as const;
    state = reduceTui(state, hydrate);
    state = reduceTui(state, { type: "system-message", text: "local usage" });
    state = reduceTui(state, hydrate);
    state = reduceTui(state, hydrate);
    expect(state.timeline).toHaveLength(2);
    expect(state.timeline.at(-1)).toEqual({ kind: "message", role: "system", text: "local usage" });
    expect(reduceTui(state, { ...hydrate, trailId: "another-session" })).toBe(state);
  });

  test("derives execution state from interaction lifecycle without hiding active work", () => {
    expect(executionForInteractionPhase("aborting", "running")).toBe("thinking");
    expect(executionForInteractionPhase("tool", "running")).toBeUndefined();
    expect(executionForInteractionPhase("error", "idle")).toBeUndefined();
    expect(executionForInteractionPhase("compacting", "idle")).toBeUndefined();
    expect(executionForInteractionPhase("closing", "idle")).toBeUndefined();
    expect(executionForInteractionPhase("streaming", "interrupting")).toBe("aborting");
  });

  test("reconciles an immediate prompt echo with its admitted turn without duplicating it", () => {
    let state = reduceTui(initialTuiState("fake"), {
      type: "prompt-submitted",
      text: "show this immediately",
      localSubmissionId: "local-1",
    });

    expect(state.timeline).toEqual([
      {
        kind: "message",
        role: "user",
        text: "show this immediately",
        localSubmissionId: "local-1",
      },
    ]);

    state = reduceTui(state, {
      type: "prompt-admitted",
      localSubmissionId: "local-1",
      turnId: "turn-1",
    });
    expect(state.timeline).toEqual([
      { kind: "message", role: "user", text: "show this immediately", turnId: "turn-1" },
    ]);

    const rejected = reduceTui(
      reduceTui(state, {
        type: "prompt-submitted",
        text: "will fail admission",
        localSubmissionId: "local-2",
      }),
      { type: "prompt-rejected", localSubmissionId: "local-2" },
    );
    expect(rejected.timeline).toEqual(state.timeline);
  });

  test("uses the built-in Codex model and reasoning defaults", () => {
    expect(initialTuiState("pi")).toMatchObject({
      provider: "openai-codex",
      model: "gpt-5.6-sol",
      reasoningLevel: "high",
    });
  });

  test("renders streamed reasoning as a visually distinct transcript block", () => {
    let state = reduceTui(initialTuiState("pi"), {
      type: "prompt-submitted",
      text: "Check the evidence",
    });
    state = reduceTui(state, { type: "reasoning-delta", text: "Inspecting sources" });
    state = reduceTui(state, { type: "stream-delta", text: "The evidence is consistent." });
    state = reduceTui(state, {
      type: "reasoning-reconciled",
      text: "Inspecting sources carefully.",
    });

    expect(state.timeline).toMatchObject([
      { kind: "message", role: "user", text: "Check the evidence" },
      { kind: "reasoning", text: "Inspecting sources carefully." },
      { kind: "message", role: "assistant", text: "The evidence is consistent." },
    ]);
    const rendered = renderNoesisState(state, 100, 30).join("\n");
    expect(rendered).toContain("∴ THINKING");
    expect(rendered).toContain("┊ Inspecting sources carefully.");
    expect(rendered).toContain("NOESIS");
  });

  test("animates working status without changing its width and stops when idle", () => {
    const thinking = reduceTui(initialTuiState("pi"), {
      type: "execution-changed",
      execution: "thinking",
    });
    const advanced = reduceTui(thinking, { type: "animation-tick" });
    const first = createStatusFields(thinking, createTuiLayout(120, 30))[0] ?? "";
    const second = createStatusFields(advanced, createTuiLayout(120, 30))[0] ?? "";
    expect(first).not.toBe(second);
    expect(visibleWidth(first)).toBe(visibleWidth(second));

    const idle = reduceTui(advanced, { type: "execution-changed", execution: "idle" });
    expect(reduceTui(idle, { type: "animation-tick" })).toBe(idle);
    expect(idle.animationFrame).toBe(0);

    const completed = reduceTui(advanced, {
      type: "turn-completed",
      context: {
        schemaVersion: 1,
        snapshotId: "context-animation",
        createdAt: "2026-08-25T00:00:00.000Z",
        maxTokens: 1_000,
        usedTokens: 10,
        fragments: [],
        capabilityVersions: {},
      },
      capabilityVersions: {},
      turnCount: 1,
    });
    expect(completed.animationFrame).toBe(0);
    expect(reduceTui(advanced, { type: "turn-aborted" }).animationFrame).toBe(0);
    expect(reduceTui(advanced, { type: "compacted" }).animationFrame).toBe(0);
    expect(reduceTui(advanced, { type: "failed", error: "failed" }).animationFrame).toBe(0);
  });

  test("strips terminal control sequences from a session title shown in the picker", () => {
    const [item] = createSessionPickerItems([
      {
        trailId: "trail_33333333-3333-3333-3333-333333333333",
        title: "\u001b[31mred\u0007 title",
        status: "idle",
        provider: "fake",
        model: "model-1",
        runtime: "fake",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
        turnCount: 0,
        messageCount: 0,
        preview: "",
      },
    ]);
    expect(item?.description).toBe("[31mred title");
  });

  test("session picker lists a titled session by its title and others by their latest message", () => {
    const summary = {
      title: "Plan the garden beds",
      status: "idle",
      provider: "fake",
      model: "model-1",
      runtime: "fake",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      turnCount: 1,
      messageCount: 2,
      preview: "Here is a layout for the beds.",
    } as const;
    const [titled, untitled] = createSessionPickerItems([
      { ...summary, trailId: "trail_44444444-4444-4444-4444-444444444444", titled: true },
      {
        ...summary,
        trailId: "trail_55555555-5555-5555-5555-555555555555",
        updatedAt: "2026-01-01T00:00:30.000Z",
      },
    ]);
    expect(titled?.description).toBe("Plan the garden beds");
    expect(untitled?.description).toBe("Here is a layout for the beds.");
  });

  test("builds deterministic picker rows in most-recently-active order", () => {
    const items = createSessionPickerItems([
      {
        trailId: "trail_11111111-1111-1111-1111-111111111111",
        title: "older",
        status: "idle",
        provider: "fake",
        model: "model-1",
        runtime: "fake",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
        turnCount: 1,
        messageCount: 2,
        preview: "first user message\nwith spacing",
      },
      {
        trailId: "trail_22222222-2222-2222-2222-222222222222",
        title: "newer",
        status: "failed",
        provider: "openrouter",
        model: "model-2",
        runtime: "pi",
        createdAt: "2026-01-01T00:02:00.000Z",
        updatedAt: "2026-01-01T00:03:00.000Z",
        turnCount: 3,
        messageCount: 6,
        preview: "newest conversation",
      },
      {
        trailId: "trail_00000000-0000-0000-0000-000000000000",
        title: "newer tie",
        status: "idle",
        provider: "fake",
        model: "model-3",
        runtime: "fake",
        createdAt: "2026-01-01T00:02:00.000Z",
        updatedAt: "2026-01-01T00:03:00.000Z",
        turnCount: 0,
        messageCount: 0,
        preview: "stable tie winner",
      },
    ]);

    expect(items.map((item) => item.value)).toEqual([
      "trail_00000000-0000-0000-0000-000000000000",
      "trail_22222222-2222-2222-2222-222222222222",
      "trail_11111111-1111-1111-1111-111111111111",
    ]);
    expect(items[1]?.label).toContain("trail_22222222");
    expect(items[1]?.label).toContain("failed  openrouter/model-2  3t/6m");
    expect(items[2]?.description).toBe("first user message with spacing");
  });

  test("renders polished transcript hierarchy and immutable inspection panes", () => {
    let state = reduceTui(initialTuiState("fake"), {
      type: "trail-selected",
      trail: {
        trailId: "trail-1",
        title: "test",
        status: "idle",
        provider: "fake",
        model: "model-1",
        thinkingLevel: "high",
        runtime: "fake",
        turns: [],
        capabilityVersions: {},
      },
    });
    state = reduceTui(state, { type: "prompt-submitted", text: "hello" });
    state = reduceTui(state, { type: "stream-delta", text: "world" });
    state = reduceTui(state, {
      type: "turn-completed",
      context: {
        schemaVersion: 1,
        snapshotId: "ctx-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        maxTokens: 10,
        usedTokens: 1,
        fragments: [],
        capabilityVersions: { research: 2 },
      },
      capabilityVersions: { research: 2 },
      turnCount: 1,
    });
    const transcript = renderNoesisState(state, 100, 30).join("\n");
    const context = renderNoesisState(
      reduceTui(state, { type: "pane-selected", pane: "context" }),
      100,
      30,
    ).join("\n");
    const capabilities = renderNoesisState(
      reduceTui(state, { type: "pane-selected", pane: "capabilities" }),
      100,
      30,
    ).join("\n");

    expect(transcript).toContain("NOESIS\n│ world");
    expect(renderBottomChrome(state, 100, 30).join("\n")).toContain("● IDLE");
    expect(renderBottomChrome(state, 100, 30).join("\n")).toContain("ctx —");
    expect(context).toContain("NOESIS");
    expect(capabilities).toContain("capability> research@2");
  });

  test("keeps a delivered steer inline between streamed assistant segments", () => {
    let state = initialTuiState("fake");
    state = reduceTui(state, { type: "prompt-submitted", text: "initial" });
    state = reduceTui(state, { type: "stream-delta", text: "before steer" });
    state = reduceTui(state, { type: "steer-delivered", text: "change direction" });
    state = reduceTui(state, { type: "stream-delta", text: "after steer" });

    expect(state.timeline).toEqual([
      { kind: "message", role: "user", text: "initial" },
      { kind: "message", role: "assistant", text: "before steer" },
      { kind: "message", role: "user", text: "change direction" },
      { kind: "message", role: "assistant", text: "after steer" },
    ]);
  });

  test("chooses deterministic responsive header modes and bounds inspection panes", () => {
    expect(createTuiLayout(120, 35)).toMatchObject({
      widthClass: "wide",
      headerMode: "ascii",
    });
    expect(createTuiLayout(90, 28)).toMatchObject({
      widthClass: "normal",
      headerMode: "compact",
    });
    expect(createTuiLayout(70, 22)).toMatchObject({
      widthClass: "narrow",
      headerMode: "compact",
    });
    expect(createTuiLayout(50, 8)).toMatchObject({
      widthClass: "narrow",
      headerMode: "none",
    });
    expect(createTuiLayout(90, 28).paneRows).toBeGreaterThan(createTuiLayout(50, 8).paneRows);
    expect(sessionPickerVisibleCount(30)).toBe(10);
    expect(sessionPickerVisibleCount(7)).toBe(4);
    expect(sessionPickerVisibleCount(3)).toBe(1);
  });

  test("renders the whole conversation instead of cropping it to the viewport", () => {
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    const crowded = {
      ...initialTuiState("fake"),
      timeline: Array.from({ length: 20 }, (_, index) => ({
        kind: "message" as const,
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: `message ${index}`,
      })),
    };
    const rendered = renderNoesisState(crowded, 50, 9);

    // Output taller than the terminal reaches native terminal scrollback, so nothing is dropped
    // and no "earlier conversation" placeholder stands in for unreachable history.
    expect(rendered.length).toBeGreaterThan(9);
    expect(rendered.join("\n")).toContain("message 0");
    expect(rendered.join("\n")).toContain("message 19");
    expect(rendered.join("\n")).not.toContain("earlier conversation");
  });

  test("shows the banner only while it fits and never pins it to the viewport", () => {
    expect(renderHeader(false, 100, 34).join("\n")).toContain("What should we work on today?");
    expect(renderHeader(false, 100, 34, false, "What should we build?").join("\n")).toContain(
      "What should we build?",
    );
    expect(renderHeader(false, 90, 28).join("\n")).toContain("NOESIS");
    expect(renderHeader(false, 30, 8)).toEqual([]);
    // The banner is not part of the conversation view, so a long transcript scrolls past it.
    expect(renderNoesisState(initialTuiState("fake"), 100, 34).join("\n")).not.toContain("NOESIS");
  });

  test("elides Unicode and ANSI text by visible columns", () => {
    const colored = "\u001b[31mNOESIS界面\u001b[0m";
    const elided = elideText(colored, 8);
    expect(visibleWidth(elided)).toBeLessThanOrEqual(8);
    expect(elided).toContain("…");
    expect(safeTerminalText("provider\u001b[31m error\u0007")).toBe("provider [31m error ");
  });

  test("formats context percentages honestly and clamps overflow", () => {
    expect(formatContextUsage(undefined)).toEqual({ percent: "ctx —" });
    expect(
      formatContextUsage({
        usedTokens: 32_000,
        contextWindow: 114_000,
        accuracy: "reported",
      }),
    ).toEqual({
      percent: "ctx 28%",
      tokens: "32k/114k",
    });
    expect(
      formatContextUsage({
        usedTokens: 1_000,
        contextWindow: 8_000,
        accuracy: "estimated",
      }).percent,
    ).toBe("ctx ~13%");
    expect(
      formatContextUsage({
        usedTokens: 200_000,
        contextWindow: 100_000,
        accuracy: "reported",
      }).percent,
    ).toBe("ctx 100%");
  });

  test("drops low-priority status fields before essential state, model, and context", () => {
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    const state = {
      ...initialTuiState("pi", {
        provider: "openai-codex",
        model: "gpt-5.6-sol",
        reasoningLevel: "xhigh",
      }),
      trailId: "trail_69b186a1-0000-0000-0000-000000000000",
      turnCount: 12,
      contextUsage: {
        usedTokens: 32_000,
        contextWindow: 114_000,
        accuracy: "reported" as const,
      },
      capabilityVersions: { research: 1, writing: 2 },
    };
    const wide = createStatusFields(state, createTuiLayout(120, 35)).join(" | ");
    const normal = createStatusFields(state, createTuiLayout(90, 28)).join(" | ");
    const narrow = createStatusFields(state, createTuiLayout(70, 22)).join(" | ");

    expect(wide).toContain("32k/114k");
    expect(wide).toContain("2 caps");
    expect(wide).not.toContain("69b186a1");
    expect(wide).not.toContain("session");
    expect(normal).toContain("xhigh");
    expect(normal).not.toContain("2 caps");
    expect(normal).not.toContain("69b186a1");
    expect(narrow).toContain("openai-codex/gpt-5.6-sol");
    expect(narrow).toContain("ctx 28%");
    expect(narrow).not.toContain("session");
  });

  test("drops the turn count before shortening the model name, and the spacer on tiny terminals", () => {
    const busy: ReturnType<typeof initialTuiState> = {
      ...initialTuiState("pi", { provider: "openai-codex", model: "gpt-6-luna", reasoningLevel: "medium" }),
      execution: "streaming",
      turnCount: 12,
      contextUsage: { usedTokens: 27_200, contextWindow: 272_000, accuracy: "reported" },
      interaction: {
        phase: "running",
        queuePaused: true,
        queuedInputs: [
          { queueId: "q1", text: "one", createdAt: "x" },
          { queueId: "q2", text: "two", createdAt: "x" },
        ],
      },
    };
    const line = stripAnsiCodes(renderStatusLine(busy, 80, 28));
    // The model keeps more than its provider prefix, and the queue state stays whole.
    expect(line).toMatch(/openai-codex\/g/u);
    expect(line).toContain("q 2 paused");
    expect(line).not.toContain("12 turns");
    const conversation = reduceTui(initialTuiState("fake"), { type: "system-message", text: "hello" });
    expect(renderNoesisState(conversation, 80, 30).at(-1)).toBe("");
    expect(renderNoesisState(conversation, 80, 6).at(-1)).not.toBe("");
  });

  test("renders the newest queued inputs with delivery state and interaction shortcuts", () => {
    const state = reduceTui(initialTuiState("fake"), {
      type: "interaction-changed",
      interaction: {
        phase: "running",
        queuePaused: false,
        active: {
          intentId: "intent-active",
          turnId: "turn-active",
          text: "active",
          startedAt: "2026-07-31T10:00:00.000Z",
        },
        queuedInputs: [
          { queueId: "q1", text: "first\nmessage", createdAt: "2026-07-31T10:00:00.000Z" },
          { queueId: "q2", text: "second", createdAt: "2026-07-31T10:00:01.000Z" },
          { queueId: "q3", text: "third", createdAt: "2026-07-31T10:00:02.000Z" },
          {
            queueId: "q4",
            text: "newest",
            createdAt: "2026-07-31T10:00:03.000Z",
            status: "dispatching",
          },
        ],
      },
    });

    const queue = renderQueuedInputs(state, 60).join("\n");
    expect(queue).toContain("QUEUED · 4");
    expect(queue).toContain("steering at next safe boundary");
    expect(queue).toContain("… 1 earlier");
    expect(queue).not.toContain("first message");
    expect(queue).toContain("4⇢ newest");
    expect(createStatusFields(state, createTuiLayout(120, 35))).toContain("q 4");
    expect(helpHint(state)).toContain("enter queue");
    expect(helpHint(state)).toContain("/steer redirect");
    expect(helpHint(state)).toContain("esc interrupt");
  });

  test("shows a resumed queue as paused until explicitly resumed", () => {
    const state = reduceTui(initialTuiState("fake"), {
      type: "interaction-changed",
      interaction: {
        phase: "idle",
        queuePaused: true,
        queuedInputs: [{ queueId: "q1", text: "continue later", createdAt: "2026-07-31T10:00:00.000Z" }],
      },
    });

    expect(renderQueuedInputs(state, 60).join("\n")).toContain("QUEUED · 1 · paused");
    expect(createStatusFields(state, createTuiLayout(90, 28))).toContain("q 1 paused");
    expect(helpHint(state)).toContain("/queue resume");
    expect(helpHint(state)).not.toContain("/steer promote newest");
  });

  test("shows command-owned queued work as waiting for compaction", () => {
    const queued = reduceTui(initialTuiState("fake"), {
      type: "interaction-changed",
      interaction: {
        phase: "idle",
        queuePaused: true,
        queuedInputs: [{ queueId: "q1", text: "after compact", createdAt: "2026-07-31T10:00:00.000Z" }],
      },
    });
    const state = reduceTui(queued, { type: "execution-changed", execution: "compacting" });

    expect(helpHint(state)).toBe("enter queue · waiting for compaction · alt+↑ edit newest");
    expect(helpHint(state)).not.toContain("/queue resume");
  });

  test("maps lifecycle actions to supported execution states", () => {
    let state = reduceTui(initialTuiState("fake"), {
      type: "prompt-submitted",
      text: "think",
    });
    expect(state.execution).toBe("thinking");
    state = reduceTui(state, { type: "stream-delta", text: "answer" });
    expect(state.execution).toBe("streaming");
    state = reduceTui(state, {
      type: "action-started",
      actionId: "tool-1",
      name: "inspect",
      input: { section: "memory" },
      at: 1000,
    });
    expect(state).toMatchObject({ execution: "tool", activeTool: "inspect" });
    state = reduceTui(state, {
      type: "action-updated",
      actionId: "tool-1",
      update: { status: "reading" },
    });
    state = reduceTui(state, {
      type: "action-ended",
      actionId: "tool-1",
      output: { memories: 2 },
      isError: false,
      at: 2500,
    });
    expect(state.execution).toBe("thinking");
    expect(state.timeline.filter((entry) => entry.kind === "action")).toEqual([
      {
        kind: "action",
        actionId: "tool-1",
        name: "inspect",
        status: "completed",
        input: { section: "memory" },
        update: { status: "reading" },
        output: { memories: 2 },
        startedAt: 1000,
        durationMs: 1500,
      },
    ]);
    state = reduceTui(state, {
      type: "action-expansion-toggled",
      actionId: "tool-1",
    });
    expect(state.expandedActionIds.has("tool-1")).toBe(true);
    state = reduceTui(state, {
      type: "action-started",
      actionId: "execute-1",
      name: "execute",
      input: { source: "return 1;" },
    });
    state = reduceTui(state, {
      type: "action-started",
      actionId: "execute-1:call:0",
      parentActionId: "execute-1",
      name: "shell.run",
      input: { command: "pwd" },
    });
    state = reduceTui(state, {
      type: "action-ended",
      actionId: "execute-1:call:0",
      output: { stdout: "/workspace" },
      isError: false,
    });
    expect(state).toMatchObject({ execution: "tool", activeTool: "execute" });
    expect(state.timeline.filter((entry) => entry.kind === "action").map((entry) => entry.actionId)).toEqual([
      "tool-1",
      "execute-1",
      "execute-1:call:0",
    ]);
    state = reduceTui(state, {
      type: "action-ended",
      actionId: "execute-1",
      output: { calls: 1 },
      isError: false,
    });
    expect(state.execution).toBe("thinking");
    expect(state.activeTool).toBeUndefined();
    state = reduceTui(state, { type: "prompt-submitted", text: "next turn" });
    expect(
      state.timeline.filter((entry) => entry.kind === "action").map((entry) => entry.actionId),
    ).toContain("tool-1");
    // Expansion is a deliberate per-row choice, so a later prompt does not silently collapse it.
    expect(state.expandedActionIds.has("tool-1")).toBe(true);
    expect(state.expandedActionIds.has("execute-1")).toBe(false);
    state = reduceTui(state, {
      type: "execution-changed",
      execution: "compacting",
    });
    expect(state.execution).toBe("compacting");
    state = reduceTui(state, {
      type: "execution-changed",
      execution: "aborting",
    });
    expect(state.execution).toBe("aborting");
    state = reduceTui(state, { type: "failed", error: "provider failed" });
    expect(state.execution).toBe("error");
  });

  test("reconciles only the final assistant segment around tool actions", () => {
    let state = reduceTui(initialTuiState("fake"), {
      type: "prompt-submitted",
      text: "inspect",
    });
    state = reduceTui(state, { type: "stream-delta", text: "Checking now." });
    state = reduceTui(state, {
      type: "action-started",
      actionId: "inspect-1",
      name: "inspect",
    });
    state = reduceTui(state, {
      type: "action-ended",
      actionId: "inspect-1",
      isError: false,
    });
    state = reduceTui(state, { type: "stream-delta", text: "Draft answer" });
    state = reduceTui(state, {
      type: "stream-reconciled",
      text: "Final answer",
    });

    expect(state.timeline).toEqual([
      { kind: "message", role: "user", text: "inspect" },
      { kind: "message", role: "assistant", text: "Checking now." },
      {
        kind: "action",
        actionId: "inspect-1",
        name: "inspect",
        status: "completed",
      },
      { kind: "message", role: "assistant", text: "Final answer" },
    ]);

    let withoutPostToolDelta = reduceTui(initialTuiState("fake"), {
      type: "stream-delta",
      text: "Checking now.",
    });
    withoutPostToolDelta = reduceTui(withoutPostToolDelta, {
      type: "action-started",
      actionId: "inspect-2",
      name: "inspect",
    });
    withoutPostToolDelta = reduceTui(withoutPostToolDelta, {
      type: "action-ended",
      actionId: "inspect-2",
      isError: false,
    });
    withoutPostToolDelta = reduceTui(withoutPostToolDelta, {
      type: "stream-reconciled",
      text: "Authoritative final answer",
    });
    expect(withoutPostToolDelta.timeline).toEqual([
      { kind: "message", role: "assistant", text: "Checking now." },
      {
        kind: "action",
        actionId: "inspect-2",
        name: "inspect",
        status: "completed",
      },
      {
        kind: "message",
        role: "assistant",
        text: "Authoritative final answer",
      },
    ]);
  });

  test("puts the whole text in place of a message that was only partly streamed", () => {
    let state = reduceTui(initialTuiState("fake"), { type: "stream-delta", text: "Earlier." });
    state = reduceTui(state, { type: "stream-delta", text: "\n\nhalf" });
    state = reduceTui(state, { type: "reasoning-delta", text: "thinking" });
    state = reduceTui(state, { type: "stream-delta", text: " then end" });
    state = reduceTui(state, {
      type: "stream-completed",
      text: "The first half and then the end",
      streamed: "\n\nhalf then end",
    });
    expect(state.timeline).toEqual([
      { kind: "message", role: "assistant", text: "Earlier.\n\nThe first half and then the end" },
      { kind: "reasoning", text: "thinking" },
    ]);
  });

  test("waits for the authoritative transcript instead of reconstructing trail turns", () => {
    const state = reduceTui(initialTuiState("fake"), {
      type: "trail-selected",
      trail: {
        trailId: "trail-1",
        title: "resumed",
        status: "idle",
        provider: "openai-codex",
        model: "gpt-5.6-sol",
        thinkingLevel: "high",
        runtime: "pi",
        turns: [
          { input: "first", output: "one" },
          { input: "second", output: "two" },
        ],
        capabilityVersions: {},
      },
    });

    expect(state.timeline).toEqual([]);
    expect(state.execution).toBe("idle");
    expect(state.turnCount).toBe(2);
  });

  test("hydrates the authoritative transcript with interleaved inspectable actions", () => {
    let state = reduceTui(initialTuiState("fake"), {
      type: "trail-selected",
      trail: {
        trailId: "trail-1",
        title: "resumed",
        status: "idle",
        provider: "openai-codex",
        model: "gpt-5.6-sol",
        thinkingLevel: "high",
        runtime: "pi",
        turns: [{ input: "legacy", output: "fallback" }],
        capabilityVersions: {},
      },
    });
    state = reduceTui(state, {
      type: "transcript-hydrated",
      trailId: "trail-1",
      transcript: [
        {
          kind: "message",
          messageId: "message-user",
          turnId: "turn-1",
          role: "user",
          text: "inspect the repo",
          createdAt: "2026-07-31T10:00:00.000Z",
        },
        {
          kind: "action",
          actionId: "execute-1",
          turnId: "turn-1",
          executionId: "execution-1",
          name: "execute",
          status: "completed",
          input: { source: "return await tools.files.read({ path: 'README.md' });" },
          output: { calls: 1 },
          startedAt: "2026-07-31T10:00:01.000Z",
          completedAt: "2026-07-31T10:00:03.500Z",
        },
        {
          kind: "action",
          actionId: "call-1",
          turnId: "turn-1",
          parentActionId: "execute-1",
          name: "files.read",
          status: "cancelled",
          input: { path: "README.md" },
          output: { error: "cancelled by user" },
          startedAt: "2026-07-31T10:00:02.000Z",
          completedAt: "2026-07-31T10:00:02.250Z",
        },
        {
          kind: "message",
          messageId: "message-assistant",
          turnId: "turn-1",
          role: "assistant",
          text: "I stopped before finishing.",
          createdAt: "2026-07-31T10:00:04.000Z",
        },
      ],
    });

    expect(state.timeline).toEqual([
      {
        kind: "message",
        messageId: "message-user",
        turnId: "turn-1",
        role: "user",
        text: "inspect the repo",
        createdAt: "2026-07-31T10:00:00.000Z",
      },
      {
        kind: "action",
        actionId: "execute-1",
        turnId: "turn-1",
        executionId: "execution-1",
        name: "execute",
        status: "completed",
        input: { source: "return await tools.files.read({ path: 'README.md' });" },
        output: { calls: 1 },
        startedAt: Date.parse("2026-07-31T10:00:01.000Z"),
        durationMs: 2_500,
      },
      {
        kind: "action",
        actionId: "call-1",
        turnId: "turn-1",
        parentActionId: "execute-1",
        name: "files.read",
        status: "cancelled",
        input: { path: "README.md" },
        output: { error: "cancelled by user" },
        startedAt: Date.parse("2026-07-31T10:00:02.000Z"),
        durationMs: 250,
      },
      {
        kind: "message",
        messageId: "message-assistant",
        turnId: "turn-1",
        role: "assistant",
        text: "I stopped before finishing.",
        createdAt: "2026-07-31T10:00:04.000Z",
      },
    ]);
    expect(renderNoesisState(state, 100, 30).join("\n")).toContain("■ files.read  README.md · cancelled");
  });

  test("ignores transcript hydration from a superseded session", () => {
    const state = reduceTui(
      reduceTui(
        reduceTui(initialTuiState("fake"), {
          type: "trail-selected",
          trail: {
            trailId: "trail-current",
            title: "current",
            status: "idle",
            provider: "fake",
            model: "model",
            thinkingLevel: "high",
            runtime: "fake",
            turns: [{ input: "current", output: "answer" }],
            capabilityVersions: {},
          },
        }),
        {
          type: "transcript-hydrated",
          trailId: "trail-current",
          transcript: [
            {
              kind: "message",
              messageId: "current-user",
              turnId: "turn-current",
              role: "user",
              text: "current",
              createdAt: "2026-07-31T10:00:00.000Z",
            },
          ],
        },
      ),
      {
        type: "transcript-hydrated",
        trailId: "trail-stale",
        transcript: [],
      },
    );

    expect(state.timeline).toEqual([
      {
        kind: "message",
        messageId: "current-user",
        turnId: "turn-current",
        role: "user",
        text: "current",
        createdAt: "2026-07-31T10:00:00.000Z",
      },
    ]);
  });

  test("moves a transcript cursor across actions and leaves it on demand", () => {
    let state = initialTuiState("fake");
    expect(
      reduceTui(state, { type: "action-cursor-moved", direction: "previous" }).actionCursor,
    ).toBeUndefined();
    for (const actionId of ["a1", "a2", "a3"])
      state = reduceTui(state, {
        type: "action-started",
        actionId,
        name: "files.read",
      });

    // Entering navigation lands on the most recent action.
    state = reduceTui(state, {
      type: "action-cursor-moved",
      direction: "previous",
    });
    expect(state.actionCursor).toBe("a3");
    state = reduceTui(state, {
      type: "action-cursor-moved",
      direction: "previous",
    });
    expect(state.actionCursor).toBe("a2");
    state = reduceTui(state, {
      type: "action-cursor-moved",
      direction: "next",
    });
    expect(state.actionCursor).toBe("a3");
    // The cursor clamps rather than wrapping, so it cannot fall off either end.
    state = reduceTui(state, {
      type: "action-cursor-moved",
      direction: "next",
    });
    expect(state.actionCursor).toBe("a3");
    state = reduceTui(state, { type: "action-cursor-cleared" });
    expect(state.actionCursor).toBeUndefined();
  });

  test("drops inspector results that a newer selection has superseded", () => {
    let state = reduceTui(initialTuiState("fake"), {
      type: "action-started",
      actionId: "execute-1",
      name: "execute",
    });
    state = reduceTui(state, {
      type: "inspector-opened",
      actionId: "execute-1",
    });
    expect(state.inspector).toMatchObject({
      actionId: "execute-1",
      status: "loading",
      view: "semantic",
      scroll: 0,
    });

    const stale = reduceTui(state, {
      type: "inspector-loaded",
      actionId: "execute-0",
    });
    expect(stale.inspector?.status).toBe("loading");

    state = reduceTui(state, {
      type: "inspector-loaded",
      actionId: "execute-1",
    });
    expect(state.inspector?.status).toBe("fallback");

    state = reduceTui(state, {
      type: "inspector-scrolled",
      delta: 50,
      maxScroll: 8,
    });
    expect(state.inspector?.scroll).toBe(8);
    state = reduceTui(state, {
      type: "inspector-scrolled",
      delta: -50,
      maxScroll: 8,
    });
    expect(state.inspector?.scroll).toBe(0);
    state = reduceTui(state, {
      type: "inspector-scrolled",
      delta: 7,
      maxScroll: 8,
    });
    state = reduceTui(state, {
      type: "inspector-scrolled",
      delta: 0,
      maxScroll: 3,
    });
    expect(state.inspector?.scroll).toBe(3);

    state = reduceTui(state, { type: "inspector-view-toggled" });
    expect(state.inspector).toMatchObject({ view: "raw", scroll: 0 });
    state = reduceTui(state, { type: "inspector-view-toggled" });
    expect(state.inspector).toMatchObject({ view: "semantic", scroll: 0 });

    state = reduceTui(state, { type: "inspector-closed" });
    expect(state.inspector).toBeUndefined();
  });

  test("keeps a UI-only note where it was shown when the transcript reloads after a turn", () => {
    let state = reduceTui(initialTuiState("fake"), {
      type: "trail-selected",
      trail: {
        trailId: "trail-notes",
        title: "Noesis session",
        status: "idle",
        provider: "openai-codex",
        model: "gpt-6-luna",
        thinkingLevel: "medium",
        runtime: "pi",
        turns: [],
        capabilityVersions: {},
      },
    });
    state = reduceTui(state, { type: "system-message", text: "Route changed." });
    state = reduceTui(state, { type: "prompt-submitted", text: "hey there" });
    state = reduceTui(state, { type: "stream-delta", text: "Hello!" });
    state = reduceTui(state, {
      type: "transcript-hydrated",
      trailId: "trail-notes",
      transcript: [
        {
          kind: "message",
          messageId: "m-1",
          role: "user",
          text: "hey there",
          turnId: "turn-1",
          createdAt: "2026-10-26T00:00:00.000Z",
        },
        {
          kind: "message",
          messageId: "m-2",
          role: "assistant",
          text: "Hello!",
          turnId: "turn-1",
          createdAt: "2026-10-26T00:00:01.000Z",
        },
      ],
    });
    expect(state.timeline.map((entry) => (entry.kind === "message" ? entry.text : entry.kind))).toEqual([
      "Route changed.",
      "hey there",
      "Hello!",
    ]);
  });

  test("keeps notes after their exact predecessor, the nearest surviving entry, or streamed text", () => {
    const message = (messageId: string, role: "user" | "assistant", text: string, turnId: string) =>
      ({ kind: "message", messageId, role, text, turnId, createdAt: "2026-10-26T00:00:00.000Z" }) as const;
    const prompt = message("m-1", "user", "first", "turn-1");
    const steer = message("m-2", "user", "steer", "turn-1");
    const reply = message("m-3", "assistant", "done", "turn-1");
    const next = message("m-4", "user", "second", "turn-2");
    const note = (text: string) => ({ kind: "message", role: "system", text }) as const;
    const texts = (timeline: ReturnType<typeof withLocalNotes>) =>
      timeline.map((entry) => (entry.kind === "message" ? entry.text : entry.kind));
    // A steer shares its prompt's turn; the note follows the steer it was shown after.
    expect(
      texts(withLocalNotes([prompt, steer, reply], [prompt, steer, note("after steer"), reply])),
    ).toEqual(["first", "steer", "after steer", "done"]);
    // One that Noesis recorded comes with the reload, and is shown once.
    expect(
      texts(withLocalNotes([prompt, { ...note("kept"), messageId: "m-5" }, reply], [prompt, note("kept")])),
    ).toEqual(["first", "kept", "done"]);
    // Between two turns, and after the nearest surviving entry when its own predecessor is gone.
    expect(texts(withLocalNotes([prompt, reply, next], [prompt, reply, note("between"), next]))).toEqual([
      "first",
      "done",
      "between",
      "second",
    ]);
    expect(texts(withLocalNotes([prompt, next], [prompt, steer, note("orphan"), next]))).toEqual([
      "first",
      "orphan",
      "second",
    ]);
    // A note shown after streamed text with no identity yet stays after that reply.
    expect(
      texts(
        withLocalNotes(
          [prompt, reply],
          [prompt, { kind: "message", role: "assistant", text: "done" }, note("after reply")],
        ),
      ),
    ).toEqual(["first", "done", "after reply"]);
    // One streamed entry that persisted as two messages still keeps the note after both.
    const partA = message("m-5", "assistant", "A", "turn-1");
    const partB = message("m-6", "assistant", "B", "turn-1");
    expect(
      texts(
        withLocalNotes(
          [prompt, partA, partB],
          [prompt, { kind: "message", role: "assistant", text: "AB" }, note("after both")],
        ),
      ),
    ).toEqual(["first", "A", "B", "after both"]);
    // Output that streamed after the note stays after it once reloaded.
    const thinking = { kind: "reasoning", reasoningId: "r-1", text: "plan", turnId: "turn-1" } as const;
    expect(
      texts(
        withLocalNotes(
          [prompt, thinking, reply],
          [
            prompt,
            { kind: "reasoning", text: "plan" },
            note("help output"),
            { kind: "message", role: "assistant", text: "done" },
          ],
        ),
      ),
    ).toEqual(["first", "reasoning", "help output", "done"]);
  });

  test("tracks an active subagent's live phase without requiring its inspector", () => {
    let state = reduceTui(initialTuiState("fake"), {
      type: "subagents-hydrated",
      subAgents: [
        {
          agentId: "agent-live",
          childSessionId: "session-agent-live",
          projectId: "project-test",
          originSessionId: "session-foreground",
          status: "running",
          route: { provider: "controlled", model: "model" },
          thinkingLevel: "high",
          activeTaskId: "task-live",
          latestTaskId: "task-live",
          latestTaskStatus: "running",
          createdAt: "2026-08-31T00:00:00.000Z",
          updatedAt: "2026-08-31T00:00:01.000Z",
        },
      ],
    });
    state = reduceTui(state, {
      type: "subagent-live-event",
      agentId: "agent-live",
      event: {
        type: "tool-start",
        actionId: "tool-1",
        name: "shell.run",
        input: { command: "rg capability\nmore" },
      },
    });
    expect(state.subAgentPhases).toEqual({ "agent-live": "shell.run rg capability" });
    expect(
      renderAgentStrip({ ...state, agentStrip: { expanded: true, allSessions: false } }, 120, 30).join("\n"),
    ).toContain("shell.run rg capability · controlled/model");

    // An update for a start this listener missed still names the tool instead of "starting…".
    const missed = reduceTui(state, {
      type: "subagent-live-event",
      agentId: "agent-other",
      event: { type: "tool-update", actionId: "tool-2", name: "files.read", update: {} },
    });
    expect(missed.subAgentPhases["agent-other"]).toBe("files.read");
    expect(
      reduceTui(state, {
        type: "subagent-live-event",
        agentId: "agent-live",
        event: { type: "tool-update", actionId: "tool-1", name: "shell.run", update: {} },
      }).subAgentPhases["agent-live"],
    ).toBe("shell.run rg capability");

    state = reduceTui(state, {
      type: "subagents-hydrated",
      subAgents: state.subAgents.map((agent) => ({ ...agent, status: "idle" as const })),
    });
    expect(state.subAgentPhases).toEqual({});
  });

  test("honors NO_COLOR and emits no styling when color is disabled", () => {
    expect(shouldUseColor({ TERM: "xterm-256color" })).toBe(true);
    expect(shouldUseColor({ TERM: "xterm-256color", NO_COLOR: "" })).toBe(false);
    expect(shouldUseColor({ TERM: "dumb" })).toBe(false);
    expect(renderNoesisState(initialTuiState("fake"), 70, 22).join("\n")).not.toContain("\u001b[");
    expect(
      renderNoesisState(
        initialTuiState("fake", {
          provider: "provider-with-a-very-long-name",
          model: "model-with-a-very-long-name",
        }),
        80,
        24,
      ).join("\n"),
    ).not.toContain("\u001b[");
    expect(renderNoesisState(initialTuiState("fake", { colorEnabled: true }), 70, 22).join("\n")).toBe("");
    expect(
      renderNoesisState(
        {
          ...initialTuiState("fake", { colorEnabled: true }),
          timeline: [{ kind: "message", role: "user", text: "hello" }],
        },
        70,
        22,
      ).join("\n"),
    ).toContain("\u001b[");
  });
});
