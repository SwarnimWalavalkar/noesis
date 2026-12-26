import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { resolveNoesisConfig } from "@noesis/config";
import { createPiAgentRoleRunner, createPiAgentRuntime } from "@noesis/runtime-pi";
import { createWorkspaceStore } from "@noesis/workspace";
import { describe, expect, test as baseTest } from "vitest";
import {
  CONTROLLED_PI_MODEL,
  CONTROLLED_PI_PROVIDER,
  createControlledPiModels,
} from "../../../packages/runtime-pi/test/support/controlled-pi-models.ts";
import { readReflectionStatus } from "../src/reflection.ts";
import { createApplicationRuntimeComposition } from "../src/runtime-composition.ts";
import { NOESIS_STARTUP_NOTES } from "@noesis/tui";

const startupNotesIn = (text: string): readonly string[] =>
  NOESIS_STARTUP_NOTES.filter((note) => text.includes(note));
const hasStartupNote = (text: string): boolean => startupNotesIn(text).length > 0;

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cliPath = join(repositoryRoot, "apps/noesis/src/cli.ts");
const ptyDriverPath = join(repositoryRoot, "apps/noesis/test/pty_quit.py");
// Hang guards, not performance budgets: a passing run returns as soon as the TUI exits. CI runners
// start each CLI several times slower than a workstation, so each layer keeps generous headroom
// and stays below the next: driver watchdog < process deadline < test timeout.
const PTY_WATCHDOG_SECONDS = 25;
const PTY_EXIT_TIMEOUT_MS = 27_000;
const PTY_TEST_TIMEOUT_MS = 30_000;

async function createTestRuntime(home: string) {
  const controlled = createControlledPiModels();
  const config = await resolveNoesisConfig({
    home,
    env: Object.freeze({}),
    cli: Object.freeze({
      provider: CONTROLLED_PI_PROVIDER,
      model: CONTROLLED_PI_MODEL,
      thinkingLevel: "off",
    }),
  });
  return await createApplicationRuntimeComposition({
    config,
    createAgent: (codeExecution) =>
      createPiAgentRuntime(repositoryRoot, controlled.models, {
        codeExecution,
      }),
    createRoleRunner: (configurations) =>
      createPiAgentRoleRunner(repositoryRoot, controlled.models, configurations),
  });
}

type TestRuntime = Awaited<ReturnType<typeof createTestRuntime>>;

async function retainTrail(runtime: TestRuntime, trailId: string, content: string): Promise<void> {
  await runtime.debug.workspace.operational.messages.put({
    messageId: `pty-fixture-${trailId}`,
    sessionId: trailId,
    role: "user",
    content,
    sensitivity: "normal",
    createdAt: "2026-08-25T00:00:00.000Z",
    metadata: Object.freeze({}),
  });
}

const containsUnsafeTextControl = (text: string): boolean =>
  [...text].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (code < 32 && code !== 9 && code !== 10) || (code >= 127 && code <= 159);
  });

const containsC1 = (text: string): boolean =>
  [...text].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code >= 128 && code <= 159;
  });

function stopProcessGroup(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

type RunPtyExit = (
  action:
    | "quit-lf"
    | "ctrl-c"
    | "first-launch-quit-lf"
    | "first-launch-ctrl-c"
    | "first-launch-oauth-quit-lf"
    | "first-launch-oauth-ctrl-c"
    | "picker-cancel"
    | "picker-select-quit"
    | "model-picker-select-quit"
    | "prompt-quit"
    | "completed-turn-quit-lf"
    | "completed-turn-ctrl-c"
    | "backspace-del-quit"
    | "backspace-bs-quit"
    | "backspace-grapheme-quit"
    | "resize-main-quit"
    | "resize-picker-cancel"
    | "mixed-resize-quit"
    | "paste-controls-quit"
    | "fragmented-hostile-paste-quit",
  prepare?: (home: string) => Promise<readonly string[]>,
  size?: { readonly columns: number; readonly rows: number },
) => Promise<{
  readonly home: string;
  readonly output: string;
  readonly result: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  };
}>;
const test = baseTest.extend<{ runPtyExit: RunPtyExit }>({
  runPtyExit: async ({ task }, use) => {
    const homes: string[] = [];
    const children = new Set<ChildProcess>();
    const runPtyExit: RunPtyExit = async (action, prepare, size = { columns: 100, rows: 30 }) => {
      const home = await mkdtemp(join(tmpdir(), "noesis-tui-process-"));
      homes.push(home);
      const extraArgs = (await prepare?.(home)) ?? [];
      const firstLaunch = action.startsWith("first-launch-");
      const oauthFirstLaunch = action.startsWith("first-launch-oauth-");
      const command = [
        process.execPath,
        "--import",
        "tsx",
        "--import",
        join(repositoryRoot, "apps/noesis/test/mock_openrouter_fetch.mjs"),
        ...(oauthFirstLaunch
          ? ["--import", join(repositoryRoot, "apps/noesis/test/mock_oauth_fetch.mjs")]
          : []),
        cliPath,
        "tui",
        "--standalone",
        "--home",
        home,
        ...(firstLaunch
          ? []
          : [
              "--provider",
              "openrouter",
              "--model",
              "anthropic/claude-sonnet-4.5",
              "--thinking-level",
              "off",
            ]),
        ...extraArgs,
      ];
      const child = spawn(
        "python3",
        [ptyDriverPath, action, String(size.columns), String(size.rows), ...command],
        {
          cwd: repositoryRoot,
          detached: true,
          env: {
            ...process.env,
            NO_COLOR: "1",
            NOESIS_DISABLE_BROWSER_OPEN: "1",
            NOESIS_PTY_WATCHDOG_SECONDS: String(PTY_WATCHDOG_SECONDS),
            ...(firstLaunch ? { OPENROUTER_API_KEY: undefined } : { OPENROUTER_API_KEY: "test-key" }),
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      children.add(child);
      let output = "";
      // PTY reads split multi-byte characters across chunks, so decode as a stream rather than
      // per chunk; otherwise glyphs like ● in the status line decode as replacement characters.
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      child.stdout?.on("data", (chunk: Buffer) => {
        output += stdoutDecoder.write(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        output += stderrDecoder.write(chunk);
      });

      const result = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveExit, reject) => {
        const timeout = setTimeout(() => {
          stopProcessGroup(child);
          reject(
            new Error(
              `${task.name}: TUI did not exit within ${String(PTY_EXIT_TIMEOUT_MS / 1000)} seconds. Output:\n${output}`,
            ),
          );
        }, PTY_EXIT_TIMEOUT_MS);
        child.once("error", (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        child.once("close", (code, signal) => {
          clearTimeout(timeout);
          output += stdoutDecoder.end();
          output += stderrDecoder.end();
          resolveExit({ code, signal });
        });
      });
      children.delete(child);

      return { home, output, result };
    };
    try {
      await use(runPtyExit);
    } finally {
      for (const child of children) stopProcessGroup(child);
      await Promise.all(homes.map(async (home) => await rm(home, { recursive: true, force: true })));
    }
  },
});

describe.skipIf(process.platform === "win32")("Noesis TUI process lifecycle", { concurrent: true }, () => {
  test(
    "/quit followed by LF exits its real PTY with code 0 without retaining an empty session",
    async ({ runPtyExit }) => {
      const { home, output, result } = await runPtyExit(
        "quit-lf",
        async (home) => {
          const runtime = await createTestRuntime(home);
          const historical = await runtime.startTrail({
            title: "retained history",
            directory: repositoryRoot,
          });
          await retainTrail(runtime, historical.trailId, "historical-only-message");
          await runtime.shutdown();
          return [];
        },
        { columns: 120, rows: 35 },
      );
      expect(output).not.toContain("historical-only-message");

      expect(output).toContain("███╗   ██╗ ██████╗");
      expect(hasStartupNote(output)).toBe(true);
      expect(output).toContain("ctx —");

      expect(output).toContain("● IDLE");
      expect(result).toEqual({ code: 0, signal: null });
      const reopened = await createTestRuntime(home);
      expect(await reopened.listTrails()).toMatchObject([{ title: "retained history" }]);
      expect(await reopened.listTrails()).toHaveLength(1);
      await reopened.shutdown();
    },
    PTY_TEST_TIMEOUT_MS,
  );

  test(
    "Ctrl+C exits with code 0 after the TUI is ready",
    async ({ runPtyExit }) => {
      const { output, result } = await runPtyExit("ctrl-c");

      expect(output).toContain("● IDLE");
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  test.for([
    ["first-launch-quit-lf", "/quit"],
    ["first-launch-ctrl-c", "Ctrl+C"],
  ] as const)(
    "%s (%s) exits cleanly after interactive first-launch onboarding",
    { timeout: PTY_TEST_TIMEOUT_MS },
    async ([action, _input], { runPtyExit }) => {
      const { output, result } = await runPtyExit(action);

      expect(output).toContain("● IDLE");
      expect(startupNotesIn(output)).toHaveLength(1);
      expect(result).toEqual({ code: 0, signal: null });
    },
  );

  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  test.sequential.for([
    ["first-launch-oauth-quit-lf", "/quit"],
    ["first-launch-oauth-ctrl-c", "Ctrl+C"],
  ] as const)(
    "%s (%s) exits cleanly after Codex OAuth first-launch onboarding",
    { timeout: PTY_TEST_TIMEOUT_MS },
    async ([action, _input], { runPtyExit }) => {
      const { output, result } = await runPtyExit(action);

      expect(output).toContain("__NOESIS_OAUTH_CALLBACK_PAGE__");
      expect(output).toContain("<title>Authentication successful</title>");
      expect(output).toContain("OpenAI authentication completed. You can close this window.");
      expect(output).toContain("● IDLE");
      expect(result).toEqual({ code: 0, signal: null });
    },
  );

  test(
    "the resume picker selects the most recent session in a real PTY",
    async ({ runPtyExit }) => {
      const { output, result } = await runPtyExit("picker-select-quit", async (home) => {
        const runtime = await createTestRuntime(home);
        const older = await runtime.startTrail({ title: "older", directory: repositoryRoot });
        await runtime.debug.runTurn(older.trailId, "older real PTY history");
        const selected = await runtime.startTrail({ title: "newer", directory: repositoryRoot });
        await runtime.debug.runTurn(selected.trailId, "selected real PTY history");
        await runtime.shutdown();
        return ["--resume"];
      });

      expect(output).toContain("resume a session");
      expect(output).toContain("selected real PTY history");
      expect(output).not.toContain("older real PTY history");
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  test.for(["quit-lf", "ctrl-c"] as const)(
    "--continue renders the latest history and %s cleanup exits cleanly",
    { timeout: PTY_TEST_TIMEOUT_MS },
    async (action, { runPtyExit }) => {
      const { output, result } = await runPtyExit(action, async (home) => {
        const runtime = await createTestRuntime(home);
        const older = await runtime.startTrail({ title: "older continue", directory: repositoryRoot });
        await runtime.debug.runTurn(older.trailId, "older continue PTY history");
        const selected = await runtime.startTrail({ directory: repositoryRoot, title: "latest continue" });
        await runtime.debug.runTurn(selected.trailId, "latest continue PTY history");
        await runtime.shutdown();
        return ["--continue"];
      });

      expect(output).toContain("latest continue PTY history");
      expect(output).not.toContain("older continue PTY history");
      expect(result).toEqual({ code: 0, signal: null });
    },
  );

  test(
    "direct resume restores one exact session and picker cancellation exits cleanly",
    async ({ runPtyExit }) => {
      const direct = await runPtyExit("quit-lf", async (home) => {
        const runtime = await createTestRuntime(home);
        const selected = await runtime.startTrail({ title: "direct", directory: repositoryRoot });
        await runtime.debug.runTurn(selected.trailId, "direct real PTY history");
        const other = await runtime.startTrail({ title: "other direct", directory: repositoryRoot });
        await runtime.debug.runTurn(other.trailId, "other direct PTY history");
        await runtime.shutdown();
        return ["--resume", selected.trailId];
      });
      expect(direct.output).toContain("direct real PTY history");
      expect(direct.output).not.toContain("other direct PTY history");
      expect(direct.result).toEqual({ code: 0, signal: null });

      const cancelled = await runPtyExit(
        "picker-cancel",
        async (home) => {
          const runtime = await createTestRuntime(home);
          const trail = await runtime.startTrail({ title: "cancel me", directory: repositoryRoot });
          await retainTrail(runtime, trail.trailId, "cancelled picker history");
          await runtime.shutdown();
          return ["--resume"];
        },
        { columns: 70, rows: 22 },
      );
      expect(cancelled.output).toContain("NOESIS  resume a session");
      expect(cancelled.output).toContain("↑/↓ move · enter resume · d delete · tab triggers · esc cancel");
      expect(cancelled.result).toEqual({ code: 0, signal: null });
      const reopened = await createTestRuntime(cancelled.home);
      expect(await reopened.listTrails()).toMatchObject([{ title: "cancel me", status: "idle" }]);
      await reopened.shutdown();
      // Two sequential PTY sessions.
    },
    2 * PTY_TEST_TIMEOUT_MS,
  );

  test(
    "captures real streaming semantics in a normal 90x28 shell",
    async ({ runPtyExit }) => {
      const { output, result } = await runPtyExit("prompt-quit", undefined, {
        columns: 90,
        rows: 28,
      });

      expect(output).toMatch(/[⠉⠃⠆⡄⣀⢠⠰⠘] WORKING/u);
      expect(output).toContain("Controlled Pi completion for: show the polished shell");
      expect(output).toContain("ctx 0%");
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  test(
    "selects a new model through the interactive picker and preserves cache isolation",
    async ({ runPtyExit }) => {
      const { output, result } = await runPtyExit("model-picker-select-quit", undefined, {
        columns: 90,
        rows: 28,
      });

      expect(output).toContain("SELECT MODEL · OpenRouter");
      expect(output).toContain("Starts a new session · this one stays in /resume");
      expect(output).toContain("● IDLE");
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  test.for([
    ["completed-turn-quit-lf", "/quit"],
    ["completed-turn-ctrl-c", "Ctrl+C"],
  ] as const)(
    "%s (%s) exits after a completed turn returns to IDLE and leaves it to the next reflection",
    { timeout: PTY_TEST_TIMEOUT_MS },
    async ([action, _input], { runPtyExit }) => {
      const { home, output, result } = await runPtyExit(action);
      const workspace = await createWorkspaceStore(home);
      const reflectionJobs = await workspace.jobs.list({
        kind: "runtime.reflect_capability",
        limit: 10,
      });
      const reflection = await readReflectionStatus(workspace, home, "scheduled", new Date());
      workspace.close();

      expect(output).toContain("Controlled Pi completion for: No, keep this research brief concise.");
      expect(output).toContain("● IDLE");
      // No turn has a reflection of its own. The next pass covers it.
      expect(reflectionJobs).toEqual([]);
      expect(reflection).toMatchObject({ newTurns: 1, nextRun: expect.any(String) });
      expect(result).toEqual({ code: 0, signal: null });
    },
  );

  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  test.for([
    ["DEL", "backspace-del-quit", "ab"],
    ["BS", "backspace-bs-quit", "ab"],
    ["DEL grapheme", "backspace-grapheme-quit", "a"],
  ] as const)(
    "submits the value edited by ordinary %s Backspace in a real PTY",
    { timeout: PTY_TEST_TIMEOUT_MS },
    async ([_variant, action, expected], { runPtyExit }) => {
      const { home, output, result } = await runPtyExit(action);
      const reopened = await createTestRuntime(home);
      const trail = (await reopened.listTrails())[0];
      if (!trail) throw new Error("Expected the edited prompt to create one trail");
      const submitted = (await reopened.getTrail(trail.trailId)).turns[0]?.input ?? "";
      await reopened.shutdown();

      expect(submitted).toBe(expected);
      expect(containsUnsafeTextControl(submitted)).toBe(false);
      expect(output).toContain(`Controlled Pi completion for: ${expected}`);
      expect(result).toEqual({ code: 0, signal: null });
    },
  );

  test(
    "neutralizes bracketed C1 and OSC-like paste before the real PTY runtime sees it",
    async ({ runPtyExit }) => {
      const { home, output, result } = await runPtyExit("paste-controls-quit", undefined, {
        columns: 70,
        rows: 22,
      });
      const reopened = await createTestRuntime(home);
      const trail = (await reopened.listTrails())[0];
      if (!trail) throw new Error("Expected the pasted prompt to create one trail");
      const submitted = (await reopened.getTrail(trail.trailId)).turns[0]?.input ?? "";
      await reopened.shutdown();

      expect(submitted).toContain("Unicode 界面");
      expect(containsUnsafeTextControl(submitted)).toBe(false);
      expect(containsC1(output)).toBe(false);
      expect(output).toContain("Controlled Pi completion for:");
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  test(
    "does not submit fragmented hostile paste until a later genuine Enter",
    async ({ runPtyExit }) => {
      const { home, output, result } = await runPtyExit("fragmented-hostile-paste-quit");
      const reopened = await createTestRuntime(home);
      const trail = (await reopened.listTrails())[0];
      if (!trail) throw new Error("Expected the sanitized prompt to create one trail");
      const turns = (await reopened.getTrail(trail.trailId)).turns;
      await reopened.shutdown();

      expect(output).not.toContain("__NOESIS_PREMATURE_SUBMIT__");
      expect(turns).toHaveLength(1);
      expect(turns[0]?.input).toBe("safe\nBAD [2J  31m ");
      expect(containsUnsafeTextControl(turns[0]?.input ?? "")).toBe(false);
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  test(
    "captures a resumed narrow 70x22 shell without crowding it with ASCII art",
    async ({ runPtyExit }) => {
      const { output, result } = await runPtyExit(
        "quit-lf",
        async (home) => {
          const runtime = await createTestRuntime(home);
          const selected = await runtime.startTrail({ directory: repositoryRoot, title: "narrow resumed" });
          await runtime.debug.runTurn(selected.trailId, "narrow history");
          await runtime.shutdown();
          return ["--resume", selected.trailId];
        },
        { columns: 70, rows: 22 },
      );

      expect(hasStartupNote(output)).toBe(true);
      expect(output).toMatch(/NOESIS {2}.+/u);
      expect(output).not.toContain("███╗   ██╗ ██████╗");
      // A 70-column status line has no room for the session field; the resumed content is the
      // evidence that the right session opened.
      expect(output).toContain("narrow history");
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  test(
    "reflows the main shell after a live PTY shrink",
    async ({ runPtyExit }) => {
      const { output, result } = await runPtyExit("resize-main-quit", undefined, {
        columns: 120,
        rows: 35,
      });
      const resized = output.split("__NOESIS_RESIZED__").at(-1) ?? "";

      expect(output).toContain("███╗   ██╗ ██████╗");
      expect(resized).not.toContain("███╗   ██╗ ██████╗");
      expect(hasStartupNote(resized)).toBe(false);
      expect(resized).toContain("● IDLE");
      expect(resized).toContain("› message");
      expect(resized).toContain("? help · ctrl+o navigate");
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  test(
    "recomputes picker rows after a live PTY shrink",
    async ({ runPtyExit }) => {
      const { output, result } = await runPtyExit(
        "resize-picker-cancel",
        async (home) => {
          const runtime = await createTestRuntime(home);
          for (let index = 0; index < 12; index += 1) {
            const trail = await runtime.startTrail({
              directory: repositoryRoot,
              title: `resize picker ${String(index).padStart(2, "0")}`,
            });
            await retainTrail(runtime, trail.trailId, `resize picker history ${String(index)}`);
          }
          await runtime.shutdown();
          return ["--resume"];
        },
        { columns: 100, rows: 30 },
      );
      const resized = output.split("__NOESIS_RESIZED__").at(-1) ?? "";

      expect(resized).toContain("resume a session");
      expect(resized).toContain("(1/12)");
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );

  test(
    "renders a mixed Markdown and LaTeX transcript, streams, and survives a live shrink",
    async ({ runPtyExit }) => {
      const { output, result } = await runPtyExit("mixed-resize-quit", undefined, { columns: 90, rows: 35 });
      const resized = output.split("__NOESIS_MIXED_RESIZED__").at(-1) ?? "";
      const finalScreen = resized
        .split("__NOESIS_FINAL_SCREEN__")
        .at(-1)
        ?.split("__NOESIS_FINAL_SCREEN_END__")[0]
        ?.trimEnd();
      const screen = finalScreen ?? "";

      expect(output).toContain("```ts");
      expect(output).toContain("$x_i^2$");
      expect(output).toContain("╭─ math");
      expect(output).toMatch(/[⠉⠃⠆⡄⣀⢠⠰⠘] STREAMING/u);
      expect(output).toContain("Controlled Pi completion for:");
      expect(resized).not.toContain("███╗   ██╗");
      // History scrolls into terminal scrollback instead of being replaced by a crop marker.
      expect(screen).not.toContain("earlier conversation");
      // The speaker label was rendered and has since scrolled above the viewport into scrollback,
      // exactly as a long message behaves in any terminal transcript.
      expect(output).toContain("NOESIS");
      expect(screen).toContain("alpha");
      expect(screen).toContain("MIXED-END");
      expect(screen).toContain("● IDLE");
      expect(screen).toContain("› message");
      expect(screen).toContain("? help");
      expect(screen.indexOf("› message")).toBeLessThan(screen.indexOf("● IDLE"));
      expect(screen.indexOf("● IDLE")).toBeLessThan(screen.indexOf("? help"));
      expect(screen.split("\n").every((line) => [...line].length <= 70)).toBe(true);
      expect(result).toEqual({ code: 0, signal: null });
    },
    PTY_TEST_TIMEOUT_MS,
  );
});
