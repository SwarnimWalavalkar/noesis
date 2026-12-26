import { type Terminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import {
  createNoesisCommandAutocompleteProvider,
  createSafeEditor,
  loadSkillSlashCommands,
  NOESIS_SLASH_COMMANDS,
} from "../src/index.ts";

const inertTerminal: Terminal = {
  columns: 120,
  rows: 35,
  kittyProtocolActive: false,
  start() {},
  stop() {},
  async drainInput() {},
  write() {},
  moveBy() {},
  hideCursor() {},
  showCursor() {},
  clearLine() {},
  clearFromCursor() {},
  clearScreen() {},
  setTitle() {},
  setProgress() {},
};

const suggestionsFor = async (text: string) =>
  createNoesisCommandAutocompleteProvider().getSuggestions([text], 0, text.length, {
    signal: new AbortController().signal,
  });

describe("Noesis slash command autocomplete", () => {
  test("loads optional skill commands without allowing discovery failure to block startup", async () => {
    const skills = Object.freeze([
      Object.freeze({ name: "five-whys", description: "Find the underlying cause" }),
    ]);

    await expect(loadSkillSlashCommands(async () => skills)).resolves.toBe(skills);
    await expect(
      loadSkillSlashCommands(async () => {
        throw new Error("broken skill package");
      }),
    ).resolves.toEqual([]);
    await expect(loadSkillSlashCommands()).resolves.toEqual([]);
  });

  test("offers every command implemented by the TUI", async () => {
    const suggestions = await suggestionsFor("/");

    expect(suggestions?.items.map((item) => item.value)).toEqual(
      NOESIS_SLASH_COMMANDS.map((command) => command.name),
    );
  });

  test("offers saved-session resume without an inline argument", async () => {
    const suggestions = await suggestionsFor("/res");

    expect(suggestions?.items).toContainEqual(
      expect.objectContaining({ value: "resume", description: "Resume a saved session" }),
    );
  });

  test("fuzzy-filters commands and includes argument hints in descriptions", async () => {
    const program = await suggestionsFor("/pr");
    const model = await suggestionsFor("/mod");

    expect(program?.items.map((item) => item.value)).toContain("programs");
    expect(model?.items).toContainEqual(
      expect.objectContaining({
        value: "model",
        description: expect.stringContaining("[model]"),
      }),
    );
  });

  test("completes known providers independently from model IDs", async () => {
    const suggestions = await suggestionsFor("/provider openr");

    expect(suggestions).toEqual(
      expect.objectContaining({
        prefix: "openr",
        items: [
          expect.objectContaining({
            value: "openrouter",
          }),
        ],
      }),
    );
  });

  test("distinguishes OpenCode Zen and OpenCode Go provider completions", async () => {
    const suggestions = await suggestionsFor("/provider opencode");

    expect(suggestions?.items).toEqual([
      expect.objectContaining({ value: "opencode", description: "OpenCode Zen" }),
      expect.objectContaining({ value: "opencode-go", description: "OpenCode Go" }),
    ]);
  });

  test("offers live current-provider models as inline command arguments", async () => {
    let currentProvider = "alpha";
    const provider = createNoesisCommandAutocompleteProvider([], {
      currentRoute: () => ({ provider: currentProvider, model: "alpha-current" }),
      listModelRoutes: async () => [
        {
          provider: "alpha",
          model: "alpha-current",
          name: "Alpha Current",
          thinkingLevels: ["off", "high"],
          default: false,
          allowsCustomModelIds: false,
        },
        {
          provider: "alpha",
          model: "alpha-second",
          name: "Second Alpha",
          thinkingLevels: ["off", "medium"],
          default: true,
          allowsCustomModelIds: false,
        },
        {
          provider: "beta",
          model: "beta-only",
          name: "Beta Only",
          thinkingLevels: ["off"],
          default: true,
          allowsCustomModelIds: false,
        },
      ],
    });
    const alpha = await provider.getSuggestions(["/model second"], 0, 13, {
      signal: new AbortController().signal,
    });

    expect(alpha).toEqual(
      expect.objectContaining({
        prefix: "second",
        items: [expect.objectContaining({ value: "alpha-second", label: "alpha-second" })],
      }),
    );

    currentProvider = "beta";
    const beta = await provider.getSuggestions(["/model "], 0, 7, {
      signal: new AbortController().signal,
    });
    expect(beta?.items.map((item) => item.value)).toEqual(["beta-only"]);
  });

  test("suggests queue control and explicit steering commands", async () => {
    const queue = await suggestionsFor("/queue r");
    const steer = await suggestionsFor("/ste");

    expect(queue?.items).toContainEqual(expect.objectContaining({ value: "resume" }));
    expect(steer?.items).toContainEqual(
      expect.objectContaining({
        value: "steer",
        description: expect.stringContaining("[message]"),
      }),
    );
  });

  test("offers quiet ambient learning inspection", async () => {
    const learning = await suggestionsFor("/lear");

    expect(learning?.items).toContainEqual(
      expect.objectContaining({
        value: "learning",
        description: expect.stringContaining("what Noesis learned"),
      }),
    );
  });

  test("offers installed skills as direct slash commands without shadowing built-ins", async () => {
    const provider = createNoesisCommandAutocompleteProvider([
      {
        name: "five-whys",
        aliases: ["refine"],
        description: "Find the cause beneath a recurring problem",
      },
      {
        name: "private-review",
        description: "Run a manually selected review",
        disableModelInvocation: true,
      },
      {
        name: "help",
        description: "Must not replace Noesis help",
      },
    ]);
    const suggestions = await provider.getSuggestions(["/five"], 0, 5, {
      signal: new AbortController().signal,
    });
    const privateSuggestions = await provider.getSuggestions(["/private"], 0, 8, {
      signal: new AbortController().signal,
    });
    const allSuggestions = await provider.getSuggestions(["/"], 0, 1, {
      signal: new AbortController().signal,
    });
    const aliasSuggestions = await provider.getSuggestions(["/ref"], 0, 4, {
      signal: new AbortController().signal,
    });

    expect(suggestions?.items).toContainEqual(
      expect.objectContaining({
        value: "five-whys",
        description: expect.stringContaining("[instructions]"),
      }),
    );
    expect(privateSuggestions?.items).toContainEqual(
      expect.objectContaining({
        value: "private-review",
        description: expect.stringContaining("explicit only"),
      }),
    );
    expect(aliasSuggestions?.items).toContainEqual(
      expect.objectContaining({
        value: "refine",
        description: expect.stringContaining("Alias for five-whys"),
      }),
    );
    expect(allSuggestions?.items.filter((item) => item.value === "help")).toHaveLength(1);
    expect(allSuggestions?.items).toContainEqual(
      expect.objectContaining({
        value: "skill:help",
        description: expect.stringContaining("Must not replace Noesis help"),
      }),
    );
  });

  test("deduplicates discovered skill names before applying built-in collision prefixes", async () => {
    const provider = createNoesisCommandAutocompleteProvider([
      { name: "five-whys", description: "First discovered package" },
      { name: "five-whys", description: "Duplicate package" },
      { name: "help", description: "First help skill" },
      { name: "help", description: "Duplicate help skill" },
    ]);
    const suggestions = await provider.getSuggestions(["/"], 0, 1, {
      signal: new AbortController().signal,
    });

    expect(suggestions?.items.filter((item) => item.value === "five-whys")).toHaveLength(1);
    expect(suggestions?.items.filter((item) => item.value === "help")).toHaveLength(1);
    expect(suggestions?.items.filter((item) => item.value === "skill:help")).toHaveLength(1);
    expect(suggestions?.items).toContainEqual(
      expect.objectContaining({
        value: "five-whys",
        description: expect.stringContaining("First discovered package"),
      }),
    );
    expect(suggestions?.items).toContainEqual(
      expect.objectContaining({
        value: "skill:help",
        description: expect.stringContaining("First help skill"),
      }),
    );
  });

  test("does not turn Tab outside slash commands into file completion", () => {
    const provider = createNoesisCommandAutocompleteProvider();

    expect(provider.shouldTriggerFileCompletion?.(["ordinary prompt"], 0, 15)).toBe(false);
    expect(provider.shouldTriggerFileCompletion?.(["/model "], 0, 7)).toBe(true);
  });

  test("wires Pi's live suggestions and completion through the safe editor", async () => {
    const editor = createSafeEditor(new TuiMainScreen(inertTerminal));
    editor.handleInput?.("/cont");

    await vi.waitFor(() => expect(editor.render(80).join("\n")).toContain("context"));
    editor.handleInput?.("\t");

    expect(editor.getText()).toBe("/context ");
  });

  test("enriches an already-live editor when skill discovery settles later", async () => {
    const editor = createSafeEditor(new TuiMainScreen(inertTerminal));

    editor.setSkillCommands([
      {
        name: "late-skill",
        description: "Loaded after the editor became interactive",
      },
    ]);
    editor.handleInput?.("/late");

    await vi.waitFor(() =>
      expect(editor.render(100).join("\n")).toContain("Loaded after the editor became interactive"),
    );
  });

  test("preserves native Backspace while suggestions are open", async () => {
    const editor = createSafeEditor(new TuiMainScreen(inertTerminal));
    editor.handleInput?.("/help");
    await vi.waitFor(() => expect(editor.render(80).join("\n")).toContain("help"));

    editor.handleInput?.("\u007f");

    expect(editor.getText()).toBe("/hel");
  });
});
