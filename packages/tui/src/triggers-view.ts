import {
  Input,
  matchesKey,
  type Component,
  type OverlayHandle,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type {
  NoesisClientPort,
  TriggerCheckStep,
  TriggerNotify,
  TriggerRun,
  TriggerSummary,
  UnattendedState,
  UnreadResult,
} from "@noesis/protocol";
import { pad } from "./overlay-frame.ts";
import { around, createPanelFrame, type PanelLayout } from "./panel-frame.ts";
import { errorMessage } from "./retry.ts";
import { ANSI, elideText } from "./theme.ts";
import { renderTriggerRunsPanel } from "./trigger-runs-view.ts";
import {
  describeCheck,
  distance,
  localTime,
  MAKES_UP_FOR_MISSED,
  notifyInWords,
  REFUSES_FLAGGED,
  onceInWords,
  oneLine,
  refusalInWords,
  since,
  wakesInWords,
} from "./triggers.ts";

const REFRESH_MS = 2_000;
/** How many rows the prompt and the result may take, from roomy to tight. */
const DETAIL_BUDGETS = [
  { prompt: 3, result: 8 },
  { prompt: 2, result: 5 },
  { prompt: 1, result: 3 },
  { prompt: 1, result: 1 },
] as const;
const MAX_OTHER_RESULTS = 3;
const NOTIFY_ORDER = ["always", "failures", "never"] as const satisfies readonly TriggerNotify[];

const until = (iso: string, now: number): string => {
  const left = Date.parse(iso) - now;
  return left <= 0 ? "now" : `in ${distance(left)}`;
};

const SCHEMES: Readonly<Record<string, string>> = Object.freeze({
  github: "GitHub webhook",
  slack: "Slack webhook",
  standard: "Standard Webhooks",
});

/** What starts a trigger, in plain words. */
function startInWords({ schedule, once, webhook }: TriggerSummary): string {
  if (webhook)
    return `${SCHEMES[webhook.scheme] ?? `${oneLine(webhook.scheme)} webhook`}${onceInWords(once)}`;
  if (once?.at !== undefined) return `once at ${localTime(once.at)}`;
  if (!schedule) return "";
  // A schedule without words of its own comes back as it was written.
  return schedule.words === schedule.expression ? `cron ${oneLine(schedule.expression)}` : schedule.words;
}

/** When a webhook last sent something, also when that started nothing. */
function lastDelivery({ lastRun, skipped }: TriggerSummary): string | undefined {
  return [lastRun?.at, skipped?.at]
    .filter((at): at is string => at !== undefined)
    .toSorted()
    .at(-1);
}

/** The one time that matters most for a trigger. */
function keyTime(trigger: TriggerSummary, paused: boolean, now: number): string {
  if (trigger.lastRun?.state === "running") return "running";
  if (trigger.lastRun?.state === "queued") return "waiting";
  if (trigger.once?.done && !trigger.deleted) return "done";
  if (trigger.webhook || trigger.deleted) {
    const at = lastDelivery(trigger);
    return at === undefined ? "never" : since(at, now);
  }
  if (!trigger.enabled) return "off";
  if (trigger.nextRun !== undefined) return until(trigger.nextRun, now);
  return paused ? "paused" : "never";
}

/** A result the user takes as read by seeing it. One that asks for a decision stays until it is made. */
const isEnded = ({ outcome }: UnreadResult): boolean => outcome === "completed" || outcome === "failed";

const sameResult = (left: UnreadResult, right: UnreadResult): boolean =>
  left.sessionId === right.sessionId && left.finishedAt === right.finishedAt;

export interface TriggersPanel {
  /** Those whose file is gone come last. */
  readonly triggers: readonly TriggerSummary[];
  readonly unattended: UnattendedState;
  /** What was new when the selected row was reached. It is read by now and still shown as new. */
  readonly opened: readonly UnreadResult[];
  readonly selectedName?: string | undefined;
  /** What a check of the selected trigger found, in place of its details. */
  readonly check?: readonly TriggerCheckStep[] | "running" | undefined;
  /** Lines above the keys, such as a question with its input. */
  readonly notes?: readonly string[];
  /** The folder of the trigger files on the runtime's machine. */
  readonly folder: string;
  /** The files are on this machine, so one can be opened here. */
  readonly local?: boolean;
  /** The rows it had before, so it does not jump while the selection moves. */
  readonly rows?: number;
}

/** Draws the panel. Every row is `width` wide, so nothing behind it shows through or beside it. */
export function renderTriggersPanel(
  panel: TriggersPanel,
  layout: PanelLayout,
  now: number,
): readonly string[] {
  const frame = createPanelFrame(layout);
  const { inner, paint, dim, wrapped, field } = frame;
  const { triggers, unattended, opened, notes = [] } = panel;
  const { paused, unread } = unattended;
  const selectedIndex = Math.max(
    0,
    triggers.findIndex(({ name }) => name === panel.selectedName),
  );
  const selected = triggers[selectedIndex];
  const newResults = (trigger: TriggerSummary): readonly UnreadResult[] => [
    ...(trigger === selected ? opened : []),
    ...unread.filter(
      (result) =>
        result.trigger === trigger.name &&
        result.outcome !== "message" &&
        !(trigger === selected && opened.some((seen) => sameResult(seen, result))),
    ),
  ];
  const newMark = (results: readonly UnreadResult[]): string => {
    if (results.length === 0) return " ";
    const needsUser = results.some(({ outcome }) => outcome === "approval");
    const failed = results.some(({ outcome }) => outcome === "failed");
    return paint(`${ANSI.bold}${failed ? ANSI.red : needsUser ? ANSI.yellow : ANSI.cyan}`, "◆");
  };

  const unreadCount = triggers.filter((trigger) => newResults(trigger).length > 0).length;
  const reason = paused && oneLine(paused.reason).replace(/\.$/u, "");
  const title = (state: string): string =>
    [
      paint(`${ANSI.bold}${ANSI.cyan}`, "Triggers"),
      dim(String(triggers.filter(({ deleted }) => !deleted).length)),
      state,
      ...(unreadCount > 0
        ? [`${paint(`${ANSI.bold}${ANSI.cyan}`, "◆")} ${String(unreadCount)} with new results`]
        : []),
    ].join(dim(" · "));
  const pausedWhy = title(`${paint(ANSI.yellow, "paused:")} ${reason ?? ""}`);
  const header =
    reason === undefined
      ? [title(paint(ANSI.green, "running"))]
      : visibleWidth(pausedWhy) <= inner
        ? [pausedWhy]
        : [title(paint(ANSI.yellow, "paused")), ...wrapped(reason, inner, 2)];

  const stateMark = (trigger: TriggerSummary): string =>
    trigger.error !== undefined
      ? paint(`${ANSI.bold}${ANSI.red}`, "✗")
      : trigger.once?.done
        ? dim("✓")
        : trigger.enabled
          ? paint(ANSI.green, "●")
          : dim(trigger.deleted ? "–" : "○");
  const nameWidth = Math.min(
    Math.max(8, Math.floor(inner / 3)),
    Math.max(0, ...triggers.map(({ name }) => visibleWidth(name))),
  );
  const times = new Map(
    triggers.map((trigger) => [trigger.name, keyTime(trigger, paused !== undefined, now)] as const),
  );
  const timeWidth = Math.max(0, ...[...times.values()].map((time) => visibleWidth(time)));
  const about = (trigger: TriggerSummary): string =>
    trigger.deleted
      ? oneLine(trigger.lastRun?.detail ?? "")
      : [
          startInWords(trigger),
          ...(trigger.builtIn ? ["built in"] : []),
          ...(trigger.description === undefined ? [] : [dim(oneLine(trigger.description))]),
        ].join(" · ");
  const row = (trigger: TriggerSummary): string => {
    const isSelected = trigger === selected;
    const name = pad(elideText(trigger.name, nameWidth), nameWidth);
    const start = `${isSelected ? paint(`${ANSI.bold}${ANSI.cyan}`, "›") : " "} ${stateMark(trigger)} ${newMark(newResults(trigger))} ${isSelected ? paint(ANSI.bold, name) : name}  `;
    // The marks, the name, and the gap in front of the time.
    const room = Math.max(0, inner - nameWidth - 8);
    if (trigger.error !== undefined)
      return `${start}${paint(ANSI.red, elideText(oneLine(trigger.error), room))}`;
    const wordsWidth = Math.max(0, room - timeWidth - 2);
    const words = pad(elideText(about(trigger), wordsWidth), wordsWidth);
    const time = times.get(trigger.name) ?? "";
    const rest = `${words}  ${" ".repeat(Math.max(0, timeWidth - visibleWidth(time)))}${time}`;
    return `${start}${trigger.enabled ? rest : dim(rest)}`;
  };
  const firstDeleted = triggers.findIndex(({ deleted }) => deleted);
  const rows = triggers.flatMap((trigger, index) => [
    ...(index === firstDeleted ? [dim("deleted triggers")] : []),
    row(trigger),
  ]);

  const details = (
    trigger: TriggerSummary,
    budget: { readonly prompt: number; readonly result: number },
  ): readonly string[] => {
    const { error, webhook, schedule, once, nextRun, lastRun, skipped, refused, prompt, deleted } = trigger;
    const results = newResults(trigger);
    const unreadIn = (sessionId: string | undefined): readonly UnreadResult[] =>
      results.filter((result) => result.sessionId === sessionId);
    const others = results.filter(
      ({ sessionId }) => sessionId !== undefined && sessionId !== lastRun?.sessionId,
    );
    const marked = (found: readonly UnreadResult[], text: string): string =>
      found.length > 0 ? `${newMark(found)} ${text}` : text;
    const isReadable = schedule !== undefined || once !== undefined || webhook !== undefined;
    return [
      ...(deleted ? field("deleted", "Its file is gone. What its runs left stays for 30 days.", 2) : []),
      ...(error === undefined
        ? []
        : [
            ...field("problem", paint(ANSI.red, oneLine(error)), 4),
            ...(isReadable ? [] : field("to fix", "Edit the file below. Noesis reads it again at once.", 2)),
          ]),
      ...(trigger.description === undefined ? [] : field("about", oneLine(trigger.description), 2)),
      ...(prompt ? field("does", oneLine(prompt), budget.prompt) : []),
      ...(!webhook && (schedule || once)
        ? [
            ...field("runs", `${startInWords(trigger)}${schedule ? ` (${oneLine(schedule.timezone)})` : ""}`),
            ...field(
              "next run",
              nextRun !== undefined
                ? `${until(nextRun, now)} · ${localTime(nextRun)}`
                : once?.done
                  ? "none, it is done. A new time in its file starts it again."
                  : !trigger.enabled
                    ? "not while it is off"
                    : paused
                      ? "not while triggers are paused"
                      : "never",
            ),
          ]
        : []),
      ...(webhook
        ? [
            ...field("runs", `when a delivery arrives at ${webhook.path} · ${startInWords(trigger)}`, 2),
            ...field("secret", `${oneLine(webhook.secret)} ${webhook.secretIsSet ? "is set" : "is not set"}`),
            ...(once?.done
              ? field(
                  "next run",
                  once.at === undefined
                    ? "none, it is done. It took its one delivery."
                    : "none, it is done. A new time in its file starts it again.",
                  2,
                )
              : []),
          ]
        : []),
      ...(refused ? field("refused", paint(ANSI.yellow, `last ${refusalInWords(refused, now)}`), 2) : []),
      ...(lastRun
        ? [
            ...field(
              "last run",
              [
                since(lastRun.at, now),
                localTime(lastRun.at),
                lastRun.state === "failed" ? paint(ANSI.red, lastRun.state) : lastRun.state,
              ].join(" · "),
            ),
            ...(lastRun.detail
              ? field("result", marked(unreadIn(lastRun.sessionId), oneLine(lastRun.detail)), budget.result)
              : []),
          ]
        : isReadable
          ? field("last run", "never")
          : []),
      ...others
        .slice(0, MAX_OTHER_RESULTS)
        .flatMap((result) =>
          field(
            "also new",
            `${newMark([result])} ${since(result.finishedAt, now)} · ${oneLine(result.preview)}`,
          ),
        ),
      ...(others.length > MAX_OTHER_RESULTS
        ? field("", `${String(others.length - MAX_OTHER_RESULTS)} more: enter shows its runs`)
        : []),
      ...(skipped
        ? field(
            "skipped",
            marked(unreadIn(undefined), `${since(skipped.at, now)} · ${oneLine(skipped.reason)}`),
            2,
          )
        : []),
      ...(isReadable
        ? [
            ...field("alerts", `${notifyInWords(trigger)} (notify: ${trigger.notify ?? "always"})`),
            ...(trigger.makesUpForMissed ? field("missed", MAKES_UP_FOR_MISSED) : []),
            ...(trigger.refusesFlagged ? field("flagged", REFUSES_FLAGGED) : []),
            ...field(
              "session",
              trigger.wakes !== undefined
                ? `wakes ${wakesInWords(trigger.wakes)}`
                : trigger.session === undefined
                  ? "a new one for every run"
                  : `“${oneLine(trigger.session)}”, the same one for every run`,
              2,
            ),
            ...field("project", oneLine(trigger.project ?? "the workspace of the Noesis home"), 2),
          ]
        : []),
      ...(deleted ? [] : field("file", oneLine(trigger.path), 3)),
    ];
  };
  const checked = (check: NonNullable<TriggersPanel["check"]>, name: string): readonly string[] =>
    check === "running"
      ? [`Checking ${name}…`]
      : [
          dim(`What ${name} needs to run:`),
          ...describeCheck(check).flatMap((line) => wrapped(line, inner, 4)),
        ];

  const pauseHint = `p ${paused ? "resume" : "pause"} all`;
  const isFile = selected !== undefined && !selected.deleted;
  const canEdit = isFile && (selected.schedule ?? selected.once ?? selected.webhook) !== undefined;
  const hints = frame.hints([
    ...(selected ? ["↑/↓ move", "enter its runs"] : []),
    ...(isFile ? ["space on/off", "r run now", "c check"] : []),
    ...(isFile && !selected.builtIn ? ["n rename"] : []),
    ...(canEdit ? ["d describe", "a alerts"] : []),
    ...(isFile && panel.local ? ["e open file"] : []),
    ...(selected ? ["m mark all read"] : []),
    pauseHint,
    "esc close",
  ]);
  // Both borders, the two or three rules, and the rest that is always there.
  const fixed = 2 + header.length + notes.length + hints.length;
  const body = Math.max(2, frame.limit - fixed - 3);
  let listed: readonly string[];
  let detail: readonly string[] = [];
  if (selected) {
    const found = panel.check && checked(panel.check, selected.name);
    const budgets = found ? [found] : DETAIL_BUDGETS.map((budget) => details(selected, budget));
    const listMinimum = Math.min(rows.length, 3);
    detail =
      budgets.find((lines) => lines.length + listMinimum <= body) ??
      budgets.at(-1)?.slice(0, Math.max(1, body - listMinimum)) ??
      [];
    const position = selectedIndex + (firstDeleted >= 0 && selectedIndex >= firstDeleted ? 1 : 0);
    listed = around(rows, position, Math.max(1, body - detail.length));
  } else
    listed = [
      "There are no triggers yet.",
      ...wrapped(
        "Ask Noesis to do something on a schedule, or whenever a webhook arrives, and it shows up here.",
        inner,
        3,
      ),
      "",
      ...field("folder", oneLine(panel.folder), 3),
    ];
  const taken = fixed + 2 + listed.length + (detail.length > 0 ? detail.length + 1 : 0);
  const spare = Array.from({ length: Math.max(0, Math.min(frame.limit, panel.rows ?? 0) - taken) }, () => "");
  return frame.draw([
    header,
    detail.length > 0 ? listed : [...listed, ...spare],
    detail.length > 0 ? [...detail, ...spare] : [],
    [...notes, ...hints],
  ]);
}

/** A question the panel asks in its own last lines. */
interface PanelQuestion {
  readonly label: string;
  readonly input: Input;
}

/** The list of triggers. Resolves with the session the user chose to open, if any. */
export function createTuiTriggersOrchestration(input: {
  readonly runtime: Pick<
    NoesisClientPort,
    | "handshake"
    | "listTriggers"
    | "listTriggerRuns"
    | "updateTrigger"
    | "checkTrigger"
    | "setTriggerEnabled"
    | "runTrigger"
    | "markTriggerRead"
    | "pauseUnattended"
    | "resumeUnattended"
    | "followUnattended"
  >;
  readonly tui: TUI;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  /**
   * Opens a file in the user's editor and resolves when it is closed, to what went wrong if anything.
   * Left out when the files are on another machine.
   */
  readonly editFile?: ((path: string) => Promise<string | undefined>) | undefined;
}) {
  const { runtime, tui, colorEnabled, editFile } = input;
  let handle: OverlayHandle | undefined;
  let close: ((sessionId?: string) => void) | undefined;

  const open = async (): Promise<string | undefined> => {
    let triggers = await runtime.listTriggers();
    let unattended: UnattendedState = { unread: [] };
    let selectedName = triggers[0]?.name;
    let opened: readonly UnreadResult[] = [];
    let notice: { readonly text: string; readonly tone: "info" | "attention" } | undefined;
    let check: TriggersPanel["check"];
    let question: PanelQuestion | undefined;
    /** The runs of the selected trigger, while they are on the screen in place of the list. */
    let history: { runs?: readonly TriggerRun[]; selectedId?: number; offset: number } | undefined;
    let openedRuns: ReadonlySet<number> = new Set();
    let scrolling = { page: 1, lastOffset: 0 };
    let rows = 0;
    const result = Promise.withResolvers<string | undefined>();
    const attempt = (work: () => Promise<void>): void => {
      void work().catch((cause: unknown) => {
        notice = { text: oneLine(errorMessage(cause)), tone: "attention" };
        tui.requestRender();
      });
    };
    /** Seeing a result is reading it. The details show the last run's, so that one is marked read. */
    const readSelected = (): void => {
      const trigger = triggers.find(({ name }) => name === selectedName);
      const newest = unattended.unread.find(
        (candidate) => candidate.trigger === selectedName && isEnded(candidate),
      );
      if (!trigger || !newest || history || opened.some((seen) => sameResult(seen, newest))) return;
      if (newest.sessionId !== undefined && newest.sessionId !== trigger.lastRun?.sessionId) return;
      opened = [newest, ...opened];
      // The result itself says now what the notice of a started run promised.
      if (notice?.tone === "info") notice = undefined;
      attempt(async () => await runtime.markTriggerRead(trigger.name));
    };
    const select = (name: string | undefined): void => {
      if (name === selectedName) return;
      selectedName = name;
      opened = [];
      check = undefined;
      readSelected();
    };
    const selectedRun = (): TriggerRun | undefined =>
      history?.runs?.find(({ runId }) => runId === history?.selectedId);
    const readRun = (): void => {
      const run = selectedRun();
      const name = selectedName;
      if (!run?.unread || name === undefined || openedRuns.has(run.runId)) return;
      if (run.state === "approval" || run.state === "running") return;
      openedRuns = new Set([...openedRuns, run.runId]);
      attempt(async () => await runtime.markTriggerRead(name, run.runId));
    };
    const refreshRuns = async (): Promise<void> => {
      const name = selectedName;
      if (!history || name === undefined) return;
      const runs = await runtime.listTriggerRuns(name);
      if (!history || name !== selectedName) return;
      const isKnown = runs.some(({ runId }) => runId === history?.selectedId);
      history = { ...history, runs };
      if (!isKnown && runs[0]) history = { ...history, selectedId: runs[0].runId, offset: 0 };
      readRun();
    };
    const refresh = async (): Promise<void> => {
      triggers = await runtime.listTriggers();
      if (!triggers.some(({ name }) => name === selectedName)) {
        history = undefined;
        select(triggers[0]?.name);
      } else readSelected();
      await refreshRuns();
      tui.requestRender();
    };
    const timer = setInterval(() => attempt(refresh), REFRESH_MS);
    timer.unref();
    const unfollow = runtime.followUnattended((state) => {
      unattended = state;
      readSelected();
      attempt(refresh);
    });
    close = (sessionId) => {
      close = undefined;
      clearInterval(timer);
      unfollow();
      handle?.hide();
      handle = undefined;
      tui.requestRender();
      result.resolve(sessionId);
    };
    const act = (work: () => Promise<string | undefined>): void => {
      notice = undefined;
      attempt(async () => {
        const said = await work();
        if (said !== undefined) notice = { text: said, tone: "info" };
        await refresh();
      });
    };
    const ask = (
      label: string,
      value: string,
      answer: (value: string) => Promise<string | undefined>,
    ): void => {
      const field = new Input();
      field.setValue(value);
      // To the end of what is there, so that typing goes on from it.
      field.handleInput("\u0005");
      field.focused = true;
      field.onEscape = () => {
        question = undefined;
      };
      field.onSubmit = (next) => {
        question = undefined;
        if (next.trim() !== value) act(async () => await answer(next.trim()));
      };
      notice = undefined;
      question = { label, input: field };
    };
    const rename = ({ name, webhook }: TriggerSummary): void =>
      ask("New name", name, async (next) => {
        await runtime.updateTrigger(name, { name: next });
        // It is the same trigger, so it stays selected before the list is read again.
        triggers = triggers.map((trigger) => (trigger.name === name ? { ...trigger, name: next } : trigger));
        if (selectedName === name) selectedName = next;
        return webhook
          ? `${name} is now ${next}, and its address is now /hooks/${next}. Change it where the sender is set up.`
          : `${name} is now ${next}.`;
      });
    const runCheck = (name: string): void => {
      check = "running";
      notice = undefined;
      attempt(async () => {
        const found = await runtime.checkTrigger(name).catch((cause: unknown) => {
          check = undefined;
          throw cause;
        });
        if (selectedName === name) check = found;
        tui.requestRender();
      });
    };
    const openFile = ({ path }: TriggerSummary): void => {
      if (!editFile) return;
      act(async () => {
        const problem = await editFile(path);
        if (problem !== undefined) throw new Error(problem);
        return undefined;
      });
    };
    const handleRuns = (data: string, shown: NonNullable<typeof history>): void => {
      const runs = shown.runs ?? [];
      const index = runs.findIndex(({ runId }) => runId === shown.selectedId);
      const scroll = (by: number): void => {
        history = { ...shown, offset: Math.max(0, Math.min(scrolling.lastOffset, shown.offset + by)) };
      };
      if (matchesKey(data, "escape")) {
        history = undefined;
        readSelected();
      } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
        notice = undefined;
        const next = runs[index + (matchesKey(data, "up") ? -1 : 1)];
        if (next) history = { ...shown, selectedId: next.runId, offset: 0 };
        readRun();
      } else if (matchesKey(data, "space") || matchesKey(data, "pageDown")) scroll(scrolling.page);
      else if (data === "b" || matchesKey(data, "pageUp")) scroll(-scrolling.page);
      else if (data === "o") {
        const run = runs[index];
        if (run?.sessionId !== undefined) return close?.(run.sessionId);
        notice = { text: "This run has no session to open.", tone: "info" };
      }
    };
    const handleList = (data: string): void => {
      const index = triggers.findIndex(({ name }) => name === selectedName);
      const selected = triggers[index];
      if (matchesKey(data, "escape")) {
        if (check === undefined) return close?.();
        check = undefined;
      } else if (data === "p")
        act(async () => {
          await (unattended.paused ? runtime.resumeUnattended() : runtime.pauseUnattended());
          return undefined;
        });
      else if (!selected) return;
      else if (matchesKey(data, "up") || matchesKey(data, "down")) {
        notice = undefined;
        const next = index + (matchesKey(data, "up") ? -1 : 1);
        select(triggers[Math.max(0, Math.min(triggers.length - 1, next))]?.name);
      } else if (matchesKey(data, "enter")) {
        notice = undefined;
        check = undefined;
        openedRuns = new Set();
        history = { offset: 0 };
        attempt(async () => {
          await refreshRuns();
          tui.requestRender();
        });
      } else if (data === "m")
        act(async () => {
          await runtime.markTriggerRead();
          opened = [];
          return "Every result is marked as read.";
        });
      else if (selected.deleted) return;
      else if (matchesKey(data, "space") || data === "t")
        act(async () => {
          await runtime.setTriggerEnabled(selected.name, !selected.enabled);
          return undefined;
        });
      else if (data === "r")
        act(async () => {
          const started = await runtime.runTrigger(selected.name);
          return started.status === "started"
            ? `${selected.name} runs now. Its result shows up here.`
            : "There is nothing new to reflect on.";
        });
      else if (data === "c") runCheck(selected.name);
      else if (data === "n") {
        if (selected.builtIn)
          notice = { text: `${selected.name} is built in and keeps its name.`, tone: "info" };
        else rename(selected);
      } else if (data === "d")
        ask("What it is for (empty removes it)", selected.description ?? "", async (description) => {
          await runtime.updateTrigger(selected.name, { description });
          return undefined;
        });
      else if (data === "a") {
        const at = NOTIFY_ORDER.indexOf(selected.notify ?? "always");
        const notify = NOTIFY_ORDER[(at + 1) % NOTIFY_ORDER.length] ?? "always";
        act(async () => {
          await runtime.updateTrigger(selected.name, { notify });
          return undefined;
        });
      } else if (data === "e") openFile(selected);
    };
    const overlay: Component = {
      invalidate() {},
      handleInput(data) {
        if (question) question.input.handleInput(data);
        else if (history) handleRuns(data, history);
        else handleList(data);
        tui.requestRender();
      },
      render(width) {
        const layout = { width, height: input.height(), colorEnabled };
        const { wrapped, inner, paint, dim } = createPanelFrame(layout);
        const notes = question
          ? [
              `${question.label}: ${question.input.render(Math.max(8, inner - question.label.length - 2)).join("")}`,
              dim("enter save · esc cancel"),
            ]
          : notice
            ? wrapped(notice.tone === "attention" ? paint(ANSI.yellow, notice.text) : notice.text, inner, 3)
            : [];
        if (history && selectedName !== undefined) {
          const drawn = renderTriggerRunsPanel(
            {
              trigger: selectedName,
              runs: history.runs,
              selectedId: history.selectedId,
              opened: openedRuns,
              offset: history.offset,
              notes,
              rows,
            },
            layout,
            Date.now(),
          );
          scrolling = drawn;
          rows = Math.max(rows, drawn.lines.length);
          return [...drawn.lines];
        }
        const lines = renderTriggersPanel(
          {
            triggers,
            unattended,
            opened,
            selectedName,
            check,
            notes,
            folder: `${runtime.handshake.home}/triggers`,
            local: editFile !== undefined,
            rows,
          },
          layout,
          Date.now(),
        );
        rows = lines.length;
        return [...lines];
      },
    };
    // As wide as the terminal, so that no transcript stays visible beside the frame.
    handle = tui.showOverlay(overlay, { anchor: "center", width: "100%", margin: 0 });
    handle.focus();
    return await result.promise;
  };
  return Object.freeze({
    open,
    ownsKeyboardFocus: () => Boolean(handle?.isFocused()),
    dispose: () => close?.(),
  });
}
