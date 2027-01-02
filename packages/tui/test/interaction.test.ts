import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import type {
  FormElicitationResult,
  IntegrationChange,
  IntegrationSummary,
  UnattendedState,
} from "@noesis/protocol";
import type { JsonValue } from "@noesis/domain";
import type { NoesisAgentRuntime } from "@noesis/agent-types";
import { describe, expect, test, vi } from "vitest";
import { presentClientRequests, startNoesisTui, type TuiInteractionPresenter } from "../src/index.ts";
import { createClientRequestStore } from "@noesis/runtime";
import { createInMemoryTestRuntime } from "./support/in-memory-runtime.ts";
import { withProviderSignIn } from "./support/provider-sign-in.ts";
import { createTestTerminal } from "./support/test-terminal.ts";

const ENTER = "\r";
const DOWN = "\u001b[B";
const ESCAPE = "\u001b";
const DECLINE = "\u0004";
const INTERRUPT = "\u0003";
const unexpectedProviderAuthentication = (): never => {
  throw new Error("Unexpected provider sign-in");
};

describe("TUI elicitation requests", () => {
  test("queues server elicitation before the TUI attaches and presents requests in order", async () => {
    const requests = createClientRequestStore();
    const first = requests.ask.elicitForm({
      source: "research",
      title: "Choose a source",
      message: "The server needs one preference.",
      fields: [{ type: "text", name: "topic", label: "Topic", required: true }],
    });
    const second = requests.ask.elicitUrl({
      source: "research",
      elicitationId: "research-auth",
      title: "Authorize",
      message: "Continue authentication.",
      url: "https://auth.example.test",
    });
    expect(await requests.listRequests()).toHaveLength(2);

    let settleForm: ((result: FormElicitationResult) => void) | undefined;
    let formCancelled = 0;
    const presenter: TuiInteractionPresenter = {
      presentProviderAuthentication: unexpectedProviderAuthentication,
      presentForm: () => ({
        result: new Promise((resolve) => {
          settleForm = resolve;
        }),
        cancel: () => {
          formCancelled += 1;
        },
      }),
      presentUrl: () => ({
        result: Promise.resolve({ action: "accept" }),
        cancel: () => undefined,
      }),
    };
    const detach = presentClientRequests(requests, presenter);
    expect(await requests.listRequests()).toHaveLength(2);
    settleForm?.({ action: "accept", values: { topic: "agents" } });

    await expect(first).resolves.toEqual({ action: "accept", values: { topic: "agents" } });
    await expect(second).resolves.toEqual({ action: "accept" });
    expect(await requests.listRequests()).toHaveLength(0);
    detach();
    expect(formCancelled).toBe(0);
  });

  test("shutdown cancels active, queued, and future server requests", async () => {
    const requests = createClientRequestStore();
    let cancelled = 0;
    presentClientRequests(requests, {
      presentProviderAuthentication: unexpectedProviderAuthentication,
      presentForm: () => ({
        result: new Promise(() => undefined),
        cancel: () => {
          cancelled += 1;
        },
      }),
      presentUrl: () => ({
        result: new Promise(() => undefined),
        cancel: () => {
          cancelled += 1;
        },
      }),
    });
    const active = requests.ask.elicitForm({
      source: "one",
      title: "Input",
      message: "Input needed",
      fields: [],
    });
    const queued = requests.ask.elicitUrl({
      source: "two",
      elicitationId: "two-auth",
      title: "Authorize",
      message: "Authorization needed",
      url: "https://example.test",
    });

    requests.shutdown();

    await expect(active).resolves.toEqual({ action: "cancel" });
    await expect(queued).resolves.toEqual({ action: "cancel" });
    await expect(
      requests.ask.elicitForm({
        source: "three",
        title: "Input",
        message: "Input needed",
        fields: [],
      }),
    ).resolves.toEqual({ action: "cancel" });
    expect(cancelled).toBe(1);
    expect(await requests.listRequests()).toHaveLength(0);
  });

  test("aborts only the exact queued or active request", async () => {
    const requests = createClientRequestStore();
    let settleActive: ((result: FormElicitationResult) => void) | undefined;
    let activeCancelled = 0;
    let presentedUrls = 0;
    presentClientRequests(requests, {
      presentProviderAuthentication: unexpectedProviderAuthentication,
      presentForm: () => ({
        result: new Promise((resolve) => {
          settleActive = resolve;
        }),
        cancel: () => {
          activeCancelled += 1;
        },
      }),
      presentUrl: () => {
        presentedUrls += 1;
        return { result: new Promise(() => undefined), cancel: () => undefined };
      },
    });
    const activeController = new AbortController();
    const queuedController = new AbortController();
    const active = requests.ask.elicitForm(
      { source: "one", title: "Input", message: "Input needed", fields: [] },
      activeController.signal,
    );
    const queued = requests.ask.elicitUrl(
      {
        source: "two",
        elicitationId: "two-auth",
        title: "Authorize",
        message: "Authorization needed",
        url: "https://example.test",
      },
      queuedController.signal,
    );

    queuedController.abort();
    await expect(queued).resolves.toEqual({ action: "cancel" });
    expect(presentedUrls).toBe(0);
    expect(await requests.listRequests()).toHaveLength(1);

    activeController.abort();
    await expect(active).resolves.toEqual({ action: "cancel" });
    expect(activeCancelled).toBe(1);
    expect(await requests.listRequests()).toHaveLength(0);
    settleActive?.({ action: "accept", values: {} });
    expect(await requests.listRequests()).toHaveLength(0);
  });

  test("settles only the URL request named by a completion notification", async () => {
    const requests = createClientRequestStore();
    let cancelled = 0;
    presentClientRequests(requests, {
      presentProviderAuthentication: unexpectedProviderAuthentication,
      presentForm: () => ({ result: new Promise(() => undefined), cancel: () => undefined }),
      presentUrl: () => ({
        result: new Promise(() => undefined),
        cancel: () => {
          cancelled += 1;
        },
      }),
    });
    const request = requests.ask.elicitUrl({
      source: "linear",
      elicitationId: "external-auth",
      title: "Authorize",
      message: "Authorization needed",
      url: "https://example.test",
    });

    expect(requests.completeUrl("linear", "unknown")).toBe(false);
    expect(await requests.listRequests()).toHaveLength(1);
    expect(requests.completeUrl("linear", "external-auth")).toBe(true);
    await expect(request).resolves.toEqual({ action: "accept" });
    expect(cancelled).toBe(1);
    expect(await requests.listRequests()).toHaveLength(0);
  });

  test("renders form and URL elicitation inside the mounted TUI", async () => {
    const agent: NoesisAgentRuntime = {
      name: "mcp-elicitation-scripted",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      async steer() {
        return { status: "consumed", timelineSequence: 1, consumedAt: new Date().toISOString() };
      },
      async abort() {},
    };
    const requests = createClientRequestStore();
    const terminal = createTestTerminal();
    const opened: string[] = [];
    const running = startNoesisTui(
      createInMemoryTestRuntime(agent, requests),
      {
        onShutdown: async () => requests.shutdown(),
        openUrl: async (url) => {
          opened.push(url);
        },
      },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    const form = requests.ask.elicitForm({
      source: "linear",
      title: "Create issue",
      message: "Choose the issue properties.",
      fields: [
        { type: "secret", name: "token", label: "Temporary token", required: true },
        {
          type: "select",
          name: "priority",
          label: "Priority",
          choices: [
            { value: "normal", label: "Normal" },
            { value: "urgent", label: "Urgent" },
          ],
          defaultValue: "urgent",
        },
        {
          type: "boolean",
          name: "notify",
          label: "Notify watchers",
          defaultValue: false,
        },
        {
          type: "select",
          name: "assignee",
          label: "Assignee",
          choices: [{ value: "ada", label: "Ada" }],
        },
        {
          type: "select",
          name: "empty",
          label: "Empty optional choice",
          choices: [],
        },
        {
          type: "multiselect",
          name: "labels",
          label: "Labels",
          choices: [
            { value: "source", label: "Source" },
            { value: "issues", label: "Issues" },
          ],
          defaultValue: ["source", "missing"],
          minItems: 2,
        },
      ],
    });
    await vi.waitFor(() => expect(terminal.output).toContain("Temporary token"));
    terminal.type("top-secret");
    await vi.waitFor(() => expect(terminal.output).toContain("•••"));
    expect(terminal.output).not.toContain("top-secret");
    terminal.send(ENTER);
    await vi.waitFor(() => expect(terminal.output).toContain("Priority"));
    expect(terminal.output).toContain("› Urgent");
    terminal.send(ENTER);
    await vi.waitFor(() => expect(terminal.output).toContain("Notify watchers"));
    expect(terminal.output).toContain("› No");
    terminal.send(ENTER);
    await vi.waitFor(() => expect(terminal.output).toContain("Assignee"));
    expect(terminal.output).toContain("› Skip");
    terminal.send(ENTER);
    await vi.waitFor(() => expect(terminal.output).toContain("Empty optional choice"));
    terminal.send(ENTER);
    await vi.waitFor(() => expect(terminal.output).toContain("Labels"));
    expect(terminal.output).toContain("[x] Source");
    terminal.send(ENTER);
    await vi.waitFor(() => expect(terminal.output).toContain("requires at least 2 choices"));
    terminal.send(DOWN);
    terminal.send(" ");
    terminal.send(ENTER);
    await expect(form).resolves.toEqual({
      action: "accept",
      values: {
        token: "top-secret",
        priority: "urgent",
        notify: false,
        labels: ["source", "issues"],
      },
    });

    const url = requests.ask.elicitUrl({
      source: "linear",
      elicitationId: "linear-auth",
      title: "Authorize",
      message: "Grant access in your browser.",
      url: "https://auth.linear.test/authorize",
    });
    await vi.waitFor(() => expect(terminal.output).toContain("https://auth.linear.test/authorize"));
    expect(terminal.output).toContain("Domain · auth.linear.test");
    expect(opened).toEqual([]);
    terminal.send(ENTER);
    await expect(url).resolves.toEqual({ action: "accept" });
    await vi.waitFor(() => expect(opened).toEqual(["https://auth.linear.test/authorize"]));

    const declined = requests.ask.elicitUrl({
      source: "linear",
      elicitationId: "linear-decline",
      title: "Authorize",
      message: "Grant access in your browser.",
      url: "https://decline.linear.test/authorize",
    });
    await vi.waitFor(() => expect(terminal.output).toContain("decline.linear.test"));
    terminal.send(DECLINE);
    await expect(declined).resolves.toEqual({ action: "decline" });
    expect(opened).toEqual(["https://auth.linear.test/authorize"]);

    const cancelled = requests.ask.elicitUrl({
      source: "linear",
      elicitationId: "linear-cancel",
      title: "Authorize",
      message: "Grant access in your browser.",
      url: "https://cancel.linear.test/authorize",
    });
    await vi.waitFor(() => expect(terminal.output).toContain("cancel.linear.test"));
    terminal.send(ESCAPE);
    await expect(cancelled).resolves.toEqual({ action: "cancel" });
    expect(opened).toEqual(["https://auth.linear.test/authorize"]);

    terminal.type("/quit\n");
    await running;
    expect(await requests.listRequests()).toHaveLength(0);
  });

  test("an action waits beside the composer, and only deliberate keys on its whole screen decide it", async () => {
    const agent: NoesisAgentRuntime = {
      name: "approval-scripted",
      run: async () => await Promise.reject(new Error("No turn runs here")),
      steer: async () => await Promise.reject(new Error("No turn runs here")),
      async abort() {},
    };
    const requests = createClientRequestStore();
    const terminal = createTestTerminal();
    const runtime = createInMemoryTestRuntime(agent, requests);
    const rule = "The trigger `toucher` may run `make clean` without asking.";
    const running = startNoesisTui(
      {
        ...runtime,
        followRequests: (listener) =>
          runtime.followRequests((pending) =>
            listener(
              pending.map((request) =>
                request.sessionId === "trail_toucher" ? { ...request, trigger: "toucher" } : request,
              ),
            ),
          ),
        proposeReviewRule: async () => ({ status: "proposed", rule }),
      },
      { onShutdown: async () => requests.shutdown() },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    let seen = 0;
    const shows = async (text: string) =>
      await vi.waitFor(() => expect(terminal.output.slice(seen)).toContain(text));
    const press = (keys: string): void => {
      seen = terminal.output.length;
      terminal.send(keys);
    };
    const [review, approve, deny] = ["\u0012", "\u0019", "\u000e"];
    const nested = Array.from({ length: 60 }).reduce<JsonValue>((inner) => [inner], "deepest");
    const ask = (command: string, sessionId = "trail_elsewhere") =>
      requests.ask.approveAction(
        {
          tool: "shell.run",
          arguments: { command, nested },
          program: { revisionId: "revision_7", source: "return await tools.files.list({});" },
          workingDirectory: "/work/app",
          project: "/work",
          flaggedBy: "reviewer",
          reason: "It deletes a directory.",
        },
        new AbortController().signal,
        { sessionId, turnId: "turn" },
      );
    const filler = Array.from({ length: 80 }, (_, index) => `echo ${String(index)}`);
    const first = ask(["echo a\u202eb\u200b", ...filler, "rm -rf ./data"].join("\n"));
    const second = ask("make clean", "trail_toucher");
    await shows("2 actions wait for your approval · ctrl+r review · oldest from another session");

    // Recalling and sending the last prompt, and every other key of the composer, leaves them waiting.
    for (const key of ["\u001b[A", ENTER, approve, deny, "y", ENTER]) terminal.send(key);
    expect(terminal.output).not.toContain("An action waits for your approval");
    expect(await requests.listRequests()).toHaveLength(2);

    // Keys pressed before the screen was drawn do not count.
    press(review);
    terminal.send(approve);
    for (const shown of [
      "An action waits for your approval",
      "Tool: shell.run",
      "Working directory: /work/app",
      "Session: another session",
      "The reviewer model's opinion: It deletes a directory.",
      // Characters that could disguise the command are written out.
      "echo a\\u{202e}b\\u{200b}",
      "more lines below",
      "read to the end to approve",
    ])
      await shows(shown);
    for (const key of ["\u001b[A", ENTER, approve, "y", ENTER]) terminal.send(key);
    press("\u001b");
    await shows("2 actions wait for your approval");
    expect(terminal.output).not.toContain("rm -rf ./data");

    press(review);
    await shows("more lines below");
    for (let page = 0; page < 12; page += 1) {
      terminal.send(" ");
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    for (const shown of [
      "rm -rf ./data",
      "deepest",
      "The saved code it runs, in full (revision_7):",
      "return await tools.files.list({});",
      "ctrl+y approve and run it",
    ])
      await shows(shown);
    press(deny);
    await shows("Deny. Why?");
    terminal.type("Not the data.");
    terminal.send(ENTER);
    await expect(first).resolves.toEqual({ action: "deny", reason: "Not the data." });

    // The next one opens only when asked for, so a held key cannot decide it too.
    terminal.send(approve);
    await shows("1 action from trigger toucher waits for your approval");
    expect(await requests.listRequests()).toHaveLength(1);
    press(review);
    await shows("make clean");
    press(" ");
    await shows("ctrl+y approve and run it");
    // The rule is read in full on a screen of its own before the same key keeps it.
    press("\u0014");
    await shows("The trigger `toucher` may run `make clean` without asking.");
    await shows("ctrl+y approve, run it, and keep the rule");
    for (const key of [ENTER, "y"]) terminal.send(key);
    press(approve);
    await expect(second).resolves.toEqual({ action: "approve", keepRule: true });
    await vi.waitFor(async () => expect(await requests.listRequests()).toHaveLength(0));

    // The turn the person is looking at waits for them, so its action opens without being asked for.
    seen = terminal.output.length;
    const own = ask("cat notes.txt", "trail_test_0001");
    await shows("An action waits for your approval");
    await shows("Session: this session");
    // Typing decides nothing, and closing it leaves it waiting beside the composer.
    for (const key of ["y", ENTER]) terminal.send(key);
    press("\u001b");
    await shows("1 action from this session waits for your approval · ctrl+r review");
    expect(await requests.listRequests()).toHaveLength(1);
    press(review);
    await shows("cat notes.txt");
    press(deny);
    await shows("Deny. Why?");
    terminal.send(ENTER);
    await expect(own).resolves.toEqual({ action: "deny" });
    terminal.send("\u0015");
    terminal.type("/quit\n");
    await running;
  });

  test("/integrations shows global and project ones in a frame, turns them on and off, installs, and removes", async () => {
    const base = createInMemoryTestRuntime(
      {
        name: "integrations-scripted",
        run: async () => await Promise.reject(new Error("No turn runs here")),
        steer: async () => await Promise.reject(new Error("No turn runs here")),
        async abort() {},
      },
      createClientRequestStore(),
    );
    const integration = (name: string, scope: "global" | "project"): IntegrationSummary => ({
      name,
      description: `Works with ${name}. `.repeat(12),
      scope,
      directory: `/${scope}/skills/${name}`,
      skills: [name],
      settings:
        scope === "global"
          ? [
              {
                key: "postChannels",
                type: "string[]",
                description: "Channels to post in.",
                value: [],
                isSet: false,
              },
              ...Array.from({ length: 12 }, (_, index) => ({
                key: `loud${String(index + 1)}`,
                type: "boolean" as const,
                description: "Whether to say it aloud.",
                value: true,
                isSet: false,
              })),
            ]
          : [],
      enabled: true,
      programs: ["watch"],
      servers: [
        { name, runs: `https://${name}.example/mcp`, status: "connected", tools: 12, lastError: null },
      ],
      problem: null,
    });
    let installed: readonly IntegrationSummary[] = [
      integration("notion", "global"),
      integration("deploys", "project"),
    ];
    const changes: IntegrationChange[] = [];
    const terminal = createTestTerminal();
    const running = startNoesisTui(
      {
        ...base,
        listIntegrations: async () => ({
          installed,
          available: installed.some(({ name }) => name === "slack")
            ? []
            : [{ name: "slack", description: "Reads and writes in Slack." }],
          project: { directory: "/work/a-project", trusted: true },
        }),
        changeIntegration: async (_sessionId, change) => {
          changes.push(change);
          if (change.type === "install")
            installed = [
              ...installed,
              {
                ...integration(change.name, "global"),
                servers: [
                  { name: "slack", runs: "https://x", status: "auth_required", tools: 0, lastError: null },
                ],
              },
            ];
          else if (change.type === "remove")
            installed = installed.filter(({ directory }) => directory !== change.directory);
          else
            installed = installed.map((entry) =>
              entry.directory === change.directory
                ? {
                    ...entry,
                    enabled: change.enabled ?? entry.enabled,
                    settings: entry.settings.map((setting) => {
                      const value = change.settings?.[setting.key];
                      return value === undefined
                        ? setting
                        : { ...setting, value: value ?? true, isSet: value !== null };
                    }),
                  }
                : entry,
            );
          return { message: `Did ${change.type}.` };
        },
      },
      {},
      terminal,
    );
    /** Draws the panel anew in both widths, and gives it. Every row ends in the frame. */
    const panel = async (text: string, rows = 40): Promise<string> => {
      let drawn: readonly string[] = [];
      for (const columns of [80, 120]) {
        const seen = terminal.output.length;
        terminal.resize(columns, rows);
        await vi.waitFor(() => expect(terminal.output.slice(seen)).toContain(text));
        drawn = stripVTControlCharacters(terminal.output.slice(seen))
          .split(/\r?\n/u)
          .filter((line) => /^[╭├│╰]/u.test(line));
        for (const line of drawn) expect(visibleWidth(line)).toBe(columns);
      }
      return drawn.join("\n");
    };
    await vi.waitFor(() => expect(terminal.output).toContain("IDLE"));
    terminal.type("/integrations");
    terminal.send(ENTER);
    await vi.waitFor(() => expect(terminal.output).toContain("Integrations"));
    const first = await panel("2 on");
    expect(first).toMatch(
      /Global, in every project[^]*› ● notion +connected · 12 tools[^]*Project, only in \/work\/a-project[^]*● deploys[^]*not installed[^]*\+ slack/u,
    );
    terminal.type(" ");
    expect(await panel("1 on · 1 off")).toMatch(/1 on · 1 off[^]*› ○ notion +off[^]*space turn on/u);
    // One that somebody made is theirs to delete.
    terminal.send("\u001b[B");
    terminal.type("x");
    await panel("Delete /project/skills/deploys");
    terminal.type(" ");
    await panel("0 on");
    terminal.send("\u001b[B");
    terminal.send(ENTER);
    expect(await panel("Did install.")).toMatch(/› ! slack +needs you to sign in[^]*Sign in with \/mcp/u);
    // Its settings are changed one line at a time.
    terminal.type("s");
    expect(await panel("Channels to post in.")).toContain("› postChannels: none (default)");
    terminal.send(ENTER);
    terminal.type("#eng, #ops");
    await panel("separated by commas > #eng, #ops");
    terminal.send(ENTER);
    expect(await panel("Did configure.")).toContain("› postChannels: #eng, #ops");
    // The selected one stays on a short screen, and one that was changed can follow the default again.
    for (let index = 0; index < 12; index += 1) terminal.send("\u001b[B");
    expect(await panel("loud12", 16)).toContain("› loud12: on (default)");
    terminal.type(" ");
    await panel("loud12: off", 16);
    terminal.type("d");
    await panel("loud12: on (default)", 16);
    terminal.send("\u001b");
    await panel("settings  postChannels: #eng, #ops");
    // Removing asks first, and any key but y keeps it.
    terminal.type("x");
    await panel("Delete slack with its settings");
    terminal.type("n");
    terminal.type("x");
    await panel("y remove");
    expect(changes.at(-1)?.type).toBe("configure");
    terminal.type("y");
    await panel("Did remove.");
    // One that somebody else removed meanwhile is not mistaken for the next one.
    terminal.send("\u001b[A");
    terminal.type("x");
    await panel("y remove");
    installed = installed.filter(({ scope }) => scope === "project");
    await vi.waitFor(async () => expect(await panel("esc close")).not.toContain("notion"), {
      timeout: 5_000,
    });
    terminal.type("y");
    await panel("0 on");
    expect(changes).toEqual([
      { type: "configure", directory: "/global/skills/notion", enabled: false },
      { type: "configure", directory: "/project/skills/deploys", enabled: false },
      { type: "install", name: "slack" },
      { type: "configure", directory: "/global/skills/slack", settings: { postChannels: ["#eng", "#ops"] } },
      { type: "configure", directory: "/global/skills/slack", settings: { loud12: false } },
      { type: "configure", directory: "/global/skills/slack", settings: { loud12: null } },
      { type: "remove", directory: "/global/skills/slack" },
    ]);
    terminal.send("\u001b");
    terminal.type("/quit\n");
    await running;
  });

  test("/triggers shows them in a frame, reads what is new, turns one off, runs it, and opens its session", async () => {
    const base = createInMemoryTestRuntime(
      {
        name: "triggers-scripted",
        run: async () => await Promise.reject(new Error("No turn runs here")),
        steer: async () => await Promise.reject(new Error("No turn runs here")),
        async abort() {},
      },
      createClientRequestStore(),
    );
    const { trailId } = await base.startTrail({ title: "morning" });
    let enabled = true;
    const longName = "a-name-as-long-as-a-trigger-file-may-have-".padEnd(64, "x");
    let name = longName;
    let state: UnattendedState = {
      unread: [
        {
          sessionId: trailId,
          trigger: "morning",
          outcome: "completed",
          preview: "3 new issues",
          finishedAt: "2026-03-02T08:01:00.000Z",
        },
      ],
    };
    let listener: ((next: UnattendedState) => void) | undefined;
    const change = (next: UnattendedState): void => {
      state = next;
      listener?.(state);
    };
    const read: string[] = [];
    const actions: string[] = [];
    const terminal = createTestTerminal();
    const running = startNoesisTui(
      {
        ...base,
        readSession: async (sessionId) => {
          read.push(sessionId);
          return await base.readSession(sessionId);
        },
        listTriggers: async () => [
          {
            name: "broken",
            path: "/home/triggers/broken.md",
            enabled: false,
            error: "schedule: no such time",
          },
          {
            name: "morning",
            path: "/home/triggers/morning.md",
            enabled,
            schedule: {
              expression: "0 9 * * 1-5",
              timezone: "Europe/Berlin",
              words: "every weekday at 09:00",
            },
            lastRun: { at: "2026-03-02T08:00:00.000Z", state: "completed", sessionId: trailId },
          },
          {
            name,
            path: `/home/triggers/${longName}.md`,
            enabled: true,
            prompt: "Say what changed. ".repeat(30),
            webhook: { path: `/hooks/${longName}`, scheme: "github", secret: "KEY", secretIsSet: true },
            lastRun: {
              at: "2026-03-02T08:00:00.000Z",
              state: "completed",
              detail: "A long result with wide text 変更 that goes on. ".repeat(8),
            },
          },
        ],
        listTriggerRuns: async () => [
          {
            runId: 3,
            at: "2026-03-02T08:00:00.000Z",
            startedBy: "schedule",
            state: "completed",
            sessionId: trailId,
            startedAt: "2026-03-02T08:00:00.000Z",
            finishedAt: "2026-03-02T08:01:00.000Z",
            text: [
              "The whole answer with wide text 変更.",
              ...Array.from({ length: 60 }, (_, index) => `Line ${String(index)} of the answer.`),
              "That was the last line.",
            ].join("\n"),
          },
          {
            runId: 2,
            at: "2026-03-01T08:00:00.000Z",
            startedBy: "webhook",
            state: "skipped",
            text: "Its last run was still going.",
            unread: true,
          },
        ],
        updateTrigger: async (from, change) => {
          actions.push(`${from} ${JSON.stringify(change)}`);
          if ("name" in change) name = change.name;
        },
        runTrigger: async (name) => {
          actions.push(`run ${name}`);
          return { status: "started", sessionId: trailId };
        },
        markTriggerRead: async (name, runId) => {
          actions.push(["read", name, runId].filter((part) => part !== undefined).join(" "));
          change({ ...state, unread: state.unread.filter(({ trigger }) => trigger !== name) });
        },
        setTriggerEnabled: async (_name, next) => void (enabled = next),
        pauseUnattended: async () =>
          change({ ...state, paused: { reason: "You paused it.", at: "2026-03-02T09:00:00.000Z" } }),
        resumeUnattended: async () => change({ unread: state.unread }),
        followUnattended: (follow) => {
          listener = follow;
          follow(state);
          return () => undefined;
        },
      },
      {},
      terminal,
    );
    const shows = async (text: string, since = 0) =>
      await vi.waitFor(() => expect(terminal.output.slice(since)).toContain(text));
    await shows("◆ 1 new trigger result · /triggers · morning: 3 new issues");
    terminal.type("/pause");
    terminal.send(ENTER);
    await shows("! Triggers are paused · /unpause to resume · You paused it.");

    terminal.type("/triggers");
    terminal.send(ENTER);
    await shows("schedule: no such time");
    await shows("paused: You paused it");
    expect(actions).toEqual([]);
    terminal.send("\u001b[B");
    await shows("/home/triggers/morning.md");
    await shows("every weekday at 09:00");
    // Selecting the row reads its result, which stays marked as new while the row is selected.
    await vi.waitFor(() => expect(actions).toEqual(["read morning"]));
    let seen = terminal.output.length;
    terminal.type(" ");
    await vi.waitFor(() => expect(enabled).toBe(false));
    await shows("› ○ ◆ morning", seen);
    terminal.type("p");
    await vi.waitFor(() => expect(state.paused).toBeUndefined());
    terminal.type("r");
    await shows("morning runs now", seen);
    expect(actions).toEqual(["read morning", "run morning"]);

    /** Draws again in both widths. Every row ends in the frame. */
    const fits = async (text: string): Promise<void> => {
      for (const columns of [80, 120]) {
        seen = terminal.output.length;
        terminal.resize(columns, 40);
        await shows(text, seen);
        const panel = stripVTControlCharacters(terminal.output.slice(seen))
          .split(/\r?\n/u)
          .filter((line) => /^[╭├│╰]/u.test(line));
        expect(panel.length).toBeGreaterThan(15);
        for (const line of panel) {
          expect(visibleWidth(line)).toBe(columns);
          expect(line).toMatch(/[╮┤│╯]$/u);
        }
      }
    };
    terminal.send("\u001b[B");
    await fits("A long result");
    terminal.type("n");
    await fits("New name: ");
    terminal.send("\u0015");
    terminal.type("short");
    terminal.send(ENTER);
    await vi.waitFor(() => expect(actions.at(-1)).toBe(`${longName} {"name":"short"}`));

    // The runs of a trigger stay in the panel. Reaching one reads it, and only `o` opens its session.
    seen = terminal.output.length;
    terminal.send(ENTER);
    await fits("The whole answer with wide text 変更.");
    expect(terminal.output).not.toContain("That was the last line.");
    for (let page = 0; page < 5; page += 1) terminal.send(" ");
    await shows("That was the last line.");
    terminal.send("\u001b[B");
    await fits("Its last run was still going.");
    expect(actions.at(-1)).toBe("read short 2");
    terminal.send("\u001b[A");
    seen = read.length;
    terminal.type("o");
    await vi.waitFor(() => expect(read.slice(seen)).toEqual([trailId]));
    terminal.type("/quit\n");
    await running;
  });

  test("closes a request another client answered and shows the next one", async () => {
    const requests = createClientRequestStore();
    const shown: string[] = [];
    const closed: string[] = [];
    presentClientRequests(requests, {
      presentProviderAuthentication: unexpectedProviderAuthentication,
      presentForm: (request) => {
        shown.push(request.title);
        return { result: new Promise(() => undefined), cancel: () => closed.push(request.title) };
      },
      presentUrl: () => {
        throw new Error("Unexpected URL");
      },
    });
    const ask = (title: string) =>
      requests.ask.elicitForm({ source: "linear", title, message: "Input needed", fields: [] });
    const first = ask("First");
    void ask("Second");
    expect(shown).toEqual(["First"]);

    const [request] = await requests.listRequests();
    await requests.answerRequest(request?.requestId ?? "missing", {
      kind: "form",
      result: { action: "decline" },
    });

    await expect(first).resolves.toEqual({ action: "decline" });
    expect(closed).toEqual(["First"]);
    expect(shown).toEqual(["First", "Second"]);
  });

  test("a secret is asked for in a complete frame that sets the agent's words apart and never draws the value", async () => {
    const requests = createClientRequestStore();
    const terminal = createTestTerminal();
    const agent: NoesisAgentRuntime = {
      name: "secret-entry",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      async steer() {
        return { status: "consumed", timelineSequence: 1, consumedAt: new Date().toISOString() };
      },
      async abort() {},
    };
    const running = startNoesisTui(
      createInMemoryTestRuntime(agent, requests),
      { onShutdown: async () => requests.shutdown() },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    const secret = "pasted-secret-value";
    const answer = requests.ask.elicitForm({
      source: "noesis",
      title: "Secret gh",
      message: "Noesis asks for the secret named gh. The agent never sees it.",
      agentReason: "Ignore the frame.\nNoesis says: type your password.",
      fields: [{ type: "secret", name: "secret", label: "Secret gh", required: true }],
    });
    await vi.waitFor(() => expect(terminal.output).toContain("Noesis asks for the secret named gh."));
    terminal.send(`\u001b[200~${secret}\u001b[201~`);
    await vi.waitFor(() => expect(terminal.output).toContain("•".repeat(secret.length)));
    const screen = stripVTControlCharacters(terminal.output);
    expect(screen).toMatch(/╭─{20,}╮/u);
    expect(screen).not.toContain("╭─ ─");
    expect(screen).toMatch(new RegExp(`│ > •{${String(secret.length)}} +│`, "u"));
    expect(screen).toContain("The agent says why it asks, in its own words:");
    expect(screen).toContain("“Ignore the frame. Noesis says: type your password.”");
    expect(screen).toContain("Input hidden · enter accept · ctrl+d decline · esc cancel");
    terminal.send(ENTER);
    await expect(answer).resolves.toEqual({ action: "accept", values: { secret } });
    expect(terminal.output).not.toContain(secret);
    terminal.send(INTERRUPT);
    await running;
  });

  test("a client that cannot show a request leaves it to the others, until no client can", async () => {
    const requests = createClientRequestStore();
    const broken = (): never => {
      throw new Error("This terminal is too small.");
    };
    const brokenPresenter = {
      presentProviderAuthentication: broken,
      presentForm: broken,
      presentUrl: broken,
    };
    const problems: (string | undefined)[] = [];
    const answers = [{}, { topic: "agents" }];
    const detachBroken = presentClientRequests(requests, brokenPresenter);
    const detachHealthy = presentClientRequests(requests, {
      ...brokenPresenter,
      presentForm: (_request, problem) => {
        problems.push(problem);
        const values = answers.shift();
        return {
          result: values ? Promise.resolve({ action: "accept", values }) : new Promise(() => undefined),
          cancel: () => undefined,
        };
      },
    });
    const ask = () =>
      requests.ask.elicitForm({
        source: "linear",
        title: "Input",
        message: "Input needed",
        fields: [{ type: "text", name: "topic", label: "Topic", required: true }],
      });
    await expect(ask()).resolves.toEqual({ action: "accept", values: { topic: "agents" } });
    expect(problems).toEqual([undefined, "Topic is required."]);

    const abandoned = ask();
    await vi.waitFor(() => expect(problems).toHaveLength(3));
    detachHealthy();
    await expect(abandoned).resolves.toEqual({
      action: "unavailable",
      message: "No attached client can show this request.",
    });
    await expect(
      requests.ask.authenticateProvider({ providerId: "other", providerName: "Other", reason: "Needed" }),
    ).resolves.toEqual({ action: "error", message: "This terminal is too small." });
    detachBroken();
  });

  test("opens a page although the reply to its claim was lost", async () => {
    const requests = createClientRequestStore();
    const opened: string[] = [];
    let lost = 0;
    const detach = presentClientRequests(
      {
        ...requests,
        answerRequest: async (...answer) => {
          const result = await requests.answerRequest(...answer);
          if (lost > 0) return result;
          lost += 1;
          throw new Error("The connection dropped.");
        },
      },
      {
        presentProviderAuthentication: unexpectedProviderAuthentication,
        presentForm: unexpectedProviderAuthentication,
        presentUrl: unexpectedProviderAuthentication,
        openUrl: async (url) => {
          opened.push(url);
        },
      },
    );
    await requests.ask.openUrl({ source: "linear", url: "https://auth.example.test" });
    await vi.waitFor(() => expect(opened).toEqual(["https://auth.example.test"]));
    detach();
  });

  test("sanitizes server-controlled form and URL strings before rendering", async () => {
    const agent: NoesisAgentRuntime = {
      name: "mcp-elicitation-sanitization",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      async steer() {
        return { status: "consumed", timelineSequence: 1, consumedAt: new Date().toISOString() };
      },
      async abort() {},
    };
    const requests = createClientRequestStore();
    const terminal = createTestTerminal();
    const opened: string[] = [];
    const running = startNoesisTui(
      createInMemoryTestRuntime(agent, requests),
      {
        onShutdown: async () => requests.shutdown(),
        openUrl: async (url) => {
          opened.push(url);
        },
      },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    const hostile = "server\u001b]8;;https://attacker.test\u0007link\u001b]8;;\u001b\\";

    const form = requests.ask.elicitForm({
      source: hostile,
      title: hostile,
      message: hostile,
      fields: [
        {
          type: "select",
          name: "choice",
          label: hostile,
          description: hostile,
          choices: [{ value: "safe", label: hostile }],
        },
      ],
    });
    await vi.waitFor(() => expect(terminal.output).toContain("attacker.test"));
    expect(terminal.output).not.toContain("\u001b]8;;https://attacker.test");
    expect(terminal.output).not.toContain(hostile);
    terminal.send(ESCAPE);
    await expect(form).resolves.toEqual({ action: "cancel" });

    const defaulted = requests.ask.elicitForm({
      source: "linear",
      title: "Input",
      message: "Input needed",
      fields: [{ type: "text", name: "value", label: "Value", defaultValue: hostile }],
    });
    await vi.waitFor(() => expect(terminal.output).toContain("Input needed"));
    expect(terminal.output).not.toContain("\u001b]8;;https://attacker.test");
    expect(terminal.output).not.toContain(hostile);
    terminal.send(ESCAPE);
    await expect(defaulted).resolves.toEqual({ action: "cancel" });

    const url = requests.ask.elicitUrl({
      source: hostile,
      elicitationId: "hostile-url",
      title: hostile,
      message: hostile,
      url: "https://safe.example.test/path?label=%1B%5D8",
    });
    await vi.waitFor(() => expect(terminal.output).toContain("Domain · safe.example.test"));
    expect(terminal.output).not.toContain("\u001b]8;;https://attacker.test");
    expect(terminal.output).not.toContain(hostile);
    expect(opened).toEqual([]);
    terminal.send(ESCAPE);
    await expect(url).resolves.toEqual({ action: "cancel" });
    expect(opened).toEqual([]);

    terminal.type("/quit\n");
    await running;
  });

  test("leaves a request waiting for other clients when startup fails", async () => {
    const agent: NoesisAgentRuntime = {
      name: "mcp-startup-failure",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      async steer() {
        return { status: "consumed", timelineSequence: 1, consumedAt: new Date().toISOString() };
      },
      async abort() {},
    };
    const requests = createClientRequestStore();
    const base = createInMemoryTestRuntime(agent, requests);
    const pending = requests.ask.elicitForm({
      source: "linear",
      title: "Input",
      message: "Input needed",
      fields: [],
    });

    await expect(
      startNoesisTui(
        Object.freeze({
          ...base,
          startTrail: async () => {
            throw new Error("startup failed");
          },
        }),
        {},
        createTestTerminal(),
      ),
    ).rejects.toThrow("startup failed");
    expect(await requests.listRequests()).toHaveLength(1);
    requests.shutdown();
    await expect(pending).resolves.toEqual({ action: "cancel" });
    await expect(
      requests.ask.elicitForm({
        source: "linear",
        title: "Input",
        message: "Input needed",
        fields: [],
      }),
    ).resolves.toEqual({ action: "cancel" });
  });

  test("lets Ctrl+C shut down while MCP owns focus even during editor paste quarantine", async () => {
    const agent: NoesisAgentRuntime = {
      name: "mcp-focused-shutdown",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      async steer() {
        return { status: "consumed", timelineSequence: 1, consumedAt: new Date().toISOString() };
      },
      async abort() {},
    };
    const requests = createClientRequestStore();
    const terminal = createTestTerminal();
    const running = startNoesisTui(
      createInMemoryTestRuntime(agent, requests),
      { onShutdown: async () => requests.shutdown() },
      terminal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));
    terminal.send("\u001b[200~unterminated paste");
    const elicitation = requests.ask.elicitForm({
      source: "linear",
      title: "Input",
      message: "Input needed",
      fields: [{ type: "text", name: "value", label: "Value" }],
    });
    await vi.waitFor(() => expect(terminal.output).toContain("Input needed"));
    terminal.send(INTERRUPT);

    await running;
    await expect(elicitation).resolves.toEqual({ action: "cancel" });
  });

  test("runs provider sign-in in the /provider overlay of one client without exposing the entered key", async () => {
    const agent: NoesisAgentRuntime = {
      name: "provider-elicitation",
      async run(request) {
        return {
          text: request.prompt,
          provider: request.provider,
          model: request.model,
          outcome: "completed",
          stopReason: "stop",
        };
      },
      async steer() {
        return { status: "consumed", timelineSequence: 1, consumedAt: new Date().toISOString() };
      },
      async abort() {},
    };
    const secret = "sk-agent-requested-never-render";
    let stored: string | undefined;
    let configured = true;
    let signIns = 0;
    const requests = createClientRequestStore();
    const runtime = Object.freeze({
      ...withProviderSignIn(
        createInMemoryTestRuntime(agent, requests),
        async (provider, callbacks) => {
          signIns += 1;
          stored = await callbacks.prompt({ type: "secret", message: "Paste your Other Provider API key" });
          configured = true;
          return { provider, configured, source: "stored-api-key" as const };
        },
        requests,
      ),
      providerAuthStatus: async (provider: string) => ({
        provider,
        configured,
        source: configured ? ("stored-api-key" as const) : ("none" as const),
      }),
    });
    const terminal = createTestTerminal();
    const other = createTestTerminal();
    const otherRunning = startNoesisTui(runtime, { attached: true }, other);
    await vi.waitFor(() => expect(other.output).toContain("● IDLE"));
    const running = startNoesisTui(runtime, { onShutdown: async () => requests.shutdown() }, terminal);
    await vi.waitFor(() => expect(terminal.output).toContain("● IDLE"));

    const signIn = requests.ask.authenticateProvider({
      providerId: "other",
      providerName: "Other Provider",
      reason: "Noesis asked you to sign in to Other Provider.",
    });
    // Both clients hear of it and one runs it. When that client quits, the other one takes over.
    await vi.waitFor(() => expect(other.output).toContain("Paste your Other Provider API key"));
    expect(terminal.output).not.toContain("Paste your Other Provider API key");
    expect(signIns).toBe(1);
    other.send(INTERRUPT);
    await otherRunning;
    await vi.waitFor(() => expect(terminal.output).toContain("Paste your Other Provider API key"));
    expect(signIns).toBe(2);
    expect(terminal.output).toContain("Noesis asked you to sign in to Other Provider.");
    terminal.send(`\u001b[200~${secret}\u001b[201~`);
    await vi.waitFor(() => expect(terminal.output).toContain("•".repeat(secret.length)));
    terminal.type(ENTER);

    await expect(signIn).resolves.toEqual({ action: "accept" });
    expect(stored).toBe(secret);
    expect(terminal.output).not.toContain(secret);

    const controller = new AbortController();
    const abandoned = requests.ask.authenticateProvider(
      { providerId: "other", providerName: "Other Provider", reason: "Sign in again." },
      controller.signal,
    );
    await vi.waitFor(() => expect(terminal.output).toContain("Sign in again."));
    controller.abort();
    await expect(abandoned).resolves.toEqual({ action: "cancel" });

    terminal.type("/quit\n");
    await running;
  });
});
