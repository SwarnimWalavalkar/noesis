import {
  matchesKey,
  type Component,
  type OverlayHandle,
  type TUI,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { NoesisClientPort, TriggerSummary, UnattendedState, UnreadResult } from "@noesis/protocol";
import { overlayRow, overlayRule, pad } from "./overlay-frame.ts";
import { errorMessage } from "./retry.ts";
import { ANSI, elideText, styled } from "./theme.ts";
import { localTime, oneLine } from "./triggers.ts";

const REFRESH_MS = 2_000;
const MAX_FRAME_WIDTH = 120;
/** The share of the terminal's height the panel may take. */
const HEIGHT_SHARE = 0.9;
/** The frame, the header, the two rules around the details, and the hint. */
const CHROME_ROWS = 6;
const LABEL_WIDTH = 10;
/** How many rows the prompt and the result may take, from roomy to tight. */
const DETAIL_BUDGETS = [
  { prompt: 3, result: 8 },
  { prompt: 2, result: 5 },
  { prompt: 1, result: 3 },
  { prompt: 1, result: 1 },
] as const;
const MAX_OTHER_RESULTS = 3;

/** How far away a time is, in its largest unit. */
function distance(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${String(hours)}h` : `${String(Math.round(hours / 24))}d`;
}
const until = (iso: string, now: number): string => {
  const left = Date.parse(iso) - now;
  return left <= 0 ? "now" : `in ${distance(left)}`;
};
const since = (iso: string, now: number): string => `${distance(now - Date.parse(iso))} ago`;

const SCHEMES: Readonly<Record<string, string>> = Object.freeze({
  github: "GitHub webhook",
  slack: "Slack webhook",
  standard: "Standard Webhooks",
});

/** What starts a trigger, in plain words. */
function startInWords({ schedule, webhook }: TriggerSummary): string {
  if (webhook) return SCHEMES[webhook.scheme] ?? `${oneLine(webhook.scheme)} webhook`;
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
  if (trigger.webhook) {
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
  readonly triggers: readonly TriggerSummary[];
  readonly unattended: UnattendedState;
  /** What was new when the selected row was reached. It is read by now and still shown as new. */
  readonly opened: readonly UnreadResult[];
  readonly selectedName?: string | undefined;
  readonly notice?: { readonly text: string; readonly tone: "info" | "attention" } | undefined;
  /** The folder of the trigger files on the runtime's machine. */
  readonly folder: string;
  /** The rows it had before, so it does not jump while the selection moves. */
  readonly rows?: number;
}

/** Draws the panel. Every row is `width` wide, so nothing behind it shows through or beside it. */
export function renderTriggersPanel(
  panel: TriggersPanel,
  layout: { readonly width: number; readonly height: number; readonly colorEnabled: boolean },
  now: number,
): readonly string[] {
  const { colorEnabled } = layout;
  const { triggers, unattended, opened } = panel;
  const { paused, unread } = unattended;
  const paint = (codes: string, text: string): string => styled(colorEnabled, codes, text);
  const dim = (text: string): string => paint(ANSI.dim, text);
  const frameWidth = Math.min(Math.max(1, layout.width), MAX_FRAME_WIDTH);
  const inner = Math.max(1, frameWidth - 4);
  const limit = Math.max(CHROME_ROWS + 2, Math.floor(layout.height * HEIGHT_SHARE));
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

  const wrapped = (text: string, width: number, rows: number): readonly string[] => {
    const lines = wrapTextWithAnsi(text, Math.max(1, width));
    const shown =
      lines.length <= rows
        ? lines
        : [...lines.slice(0, rows - 1), elideText(`${lines[rows - 1] ?? ""}…`, Math.max(1, width))];
    // A colour that goes on over several rows must not reach the frame.
    return shown.map((line) => (line.includes("\u001b[") ? `${line}${ANSI.reset}` : line));
  };
  const unreadCount = triggers.filter((trigger) => newResults(trigger).length > 0).length;
  const reason = paused && oneLine(paused.reason).replace(/\.$/u, "");
  const title = (state: string): string =>
    [
      paint(`${ANSI.bold}${ANSI.cyan}`, "Triggers"),
      dim(String(triggers.length)),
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
      : trigger.enabled
        ? paint(ANSI.green, "●")
        : dim("○");
  const nameWidth = Math.min(
    Math.max(8, Math.floor(inner / 3)),
    Math.max(0, ...triggers.map(({ name }) => visibleWidth(name))),
  );
  const times = triggers.map((trigger) => keyTime(trigger, paused !== undefined, now));
  const timeWidth = Math.max(0, ...times.map((time) => visibleWidth(time)));
  const row = (trigger: TriggerSummary, index: number): string => {
    const isSelected = index === selectedIndex;
    const name = pad(elideText(trigger.name, nameWidth), nameWidth);
    const start = `${isSelected ? paint(`${ANSI.bold}${ANSI.cyan}`, "›") : " "} ${stateMark(trigger)} ${newMark(newResults(trigger))} ${isSelected ? paint(ANSI.bold, name) : name}  `;
    // The marks, the name, and the gap in front of the time.
    const room = Math.max(0, inner - nameWidth - 8);
    if (trigger.error !== undefined)
      return `${start}${paint(ANSI.red, elideText(oneLine(trigger.error), room))}`;
    const wordsWidth = Math.max(0, room - timeWidth - 2);
    const words = pad(elideText(startInWords(trigger), wordsWidth), wordsWidth);
    const time = times[index] ?? "";
    const rest = `${words}  ${" ".repeat(Math.max(0, timeWidth - visibleWidth(time)))}${time}`;
    return `${start}${trigger.enabled ? rest : dim(rest)}`;
  };

  const field = (label: string, value: string, rows = 1): readonly string[] =>
    wrapped(value, inner - LABEL_WIDTH, rows).map(
      (line, index) => `${dim((index === 0 ? label : "").padEnd(LABEL_WIDTH))}${line}`,
    );
  const details = (
    trigger: TriggerSummary,
    budget: { readonly prompt: number; readonly result: number },
  ): readonly string[] => {
    const { error, webhook, schedule, nextRun, lastRun, skipped, prompt } = trigger;
    const results = newResults(trigger);
    const unreadIn = (sessionId: string | undefined): readonly UnreadResult[] =>
      results.filter((result) => result.sessionId === sessionId);
    const others = results.filter(
      ({ sessionId }) => sessionId !== undefined && sessionId !== lastRun?.sessionId,
    );
    const marked = (found: readonly UnreadResult[], text: string): string =>
      found.length > 0 ? `${newMark(found)} ${text}` : text;
    const isReadable = schedule !== undefined || webhook !== undefined;
    return [
      ...(error === undefined
        ? []
        : [
            ...field("problem", paint(ANSI.red, oneLine(error)), 4),
            ...(isReadable ? [] : field("to fix", "Edit the file below. Noesis reads it again at once.", 2)),
          ]),
      ...(prompt ? field("does", oneLine(prompt), budget.prompt) : []),
      ...(schedule
        ? [
            ...field("runs", `${startInWords(trigger)} (${oneLine(schedule.timezone)})`),
            ...field(
              "next run",
              nextRun !== undefined
                ? `${until(nextRun, now)} · ${localTime(nextRun)}`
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
          ]
        : []),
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
        ? field("", `${String(others.length - MAX_OTHER_RESULTS)} more: /resume, then tab`)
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
            ...field(
              "session",
              trigger.session === undefined
                ? "a new one for every run"
                : `“${oneLine(trigger.session)}”, the same one for every run`,
            ),
            ...field("project", oneLine(trigger.project ?? "the workspace of the Noesis home"), 2),
          ]
        : []),
      ...field("file", oneLine(trigger.path), 3),
    ];
  };

  const gone = unread.filter(
    (result) =>
      result.sessionId !== undefined &&
      isEnded(result) &&
      result.trigger !== undefined &&
      !triggers.some(({ name }) => name === result.trigger),
  ).length;
  const notes = [
    ...(gone > 0 ? [dim(`${String(gone)} new from a trigger that was deleted · /resume, then tab`)] : []),
    ...(panel.notice
      ? wrapped(
          panel.notice.tone === "attention" ? paint(ANSI.yellow, panel.notice.text) : panel.notice.text,
          inner,
          2,
        )
      : []),
  ];
  const pauseHint = `p ${paused ? "resume" : "pause"} all`;
  const hint = selected
    ? `↑/↓ move · enter open · space on/off · r run now · ${pauseHint} · esc close`
    : `${pauseHint} · esc close`;

  const frameRow = (line: string): string => overlayRow(line, frameWidth, colorEnabled);
  const divider = overlayRule(frameWidth, colorEnabled, "├", "┤");
  const body = Math.max(2, limit - CHROME_ROWS - header.length - notes.length);
  let listed: readonly string[];
  let detail: readonly string[] = [];
  if (selected) {
    const budgets = DETAIL_BUDGETS.map((budget) => details(selected, budget));
    const listMinimum = Math.min(triggers.length, 3);
    detail =
      budgets.find((lines) => lines.length + listMinimum <= body) ??
      budgets.at(-1)?.slice(0, Math.max(1, body - listMinimum)) ??
      [];
    const room = Math.max(1, body - detail.length);
    const first = Math.max(0, Math.min(selectedIndex - Math.floor(room / 2), triggers.length - room));
    listed = triggers.slice(first, first + room).map((trigger, index) => row(trigger, first + index));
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
  const taken =
    CHROME_ROWS + header.length + listed.length + notes.length + (detail.length > 0 ? detail.length : -1);
  const spare = Math.max(0, Math.min(limit, panel.rows ?? 0) - taken);
  const lines = [
    overlayRule(frameWidth, colorEnabled, "╭", "╮"),
    ...header.map(frameRow),
    divider,
    ...listed.map(frameRow),
    ...(detail.length > 0 ? [divider, ...detail.map(frameRow)] : []),
    ...Array.from({ length: spare }, () => frameRow("")),
    ...notes.map(frameRow),
    ...(detail.length > 0 ? [divider] : [frameRow("")]),
    frameRow(dim(hint)),
    overlayRule(frameWidth, colorEnabled, "╰", "╯"),
  ];
  const left = " ".repeat(Math.floor((layout.width - frameWidth) / 2));
  return lines.map((line) => pad(`${left}${line}`, layout.width));
}

/** The list of triggers. Resolves with the session the user chose to open, if any. */
export function createTuiTriggersOrchestration(input: {
  readonly runtime: Pick<
    NoesisClientPort,
    | "handshake"
    | "listTriggers"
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
}) {
  const { runtime, tui, colorEnabled } = input;
  let handle: OverlayHandle | undefined;
  let close: ((sessionId?: string) => void) | undefined;

  const open = async (): Promise<string | undefined> => {
    let triggers = await runtime.listTriggers();
    let unattended: UnattendedState = { unread: [] };
    let selectedName = triggers[0]?.name;
    let opened: readonly UnreadResult[] = [];
    let notice: TriggersPanel["notice"];
    let rows = 0;
    const result = Promise.withResolvers<string | undefined>();
    const attempt = (work: () => Promise<void>): void => {
      void work().catch((cause: unknown) => {
        notice = { text: oneLine(errorMessage(cause)), tone: "attention" };
        tui.requestRender();
      });
    };
    /** Seeing a result is reading it, so what is new in the selected row is marked read. */
    const readSelected = (): void => {
      const name = selectedName;
      const fresh = unattended.unread.filter(
        (candidate) =>
          candidate.trigger === name &&
          isEnded(candidate) &&
          !opened.some((seen) => sameResult(seen, candidate)),
      );
      if (name === undefined || fresh.length === 0) return;
      opened = [...fresh, ...opened];
      // The result itself says now what the notice of a started run promised.
      if (notice?.tone === "info") notice = undefined;
      attempt(async () => await runtime.markTriggerRead(name));
    };
    const select = (name: string | undefined): void => {
      if (name === selectedName) return;
      selectedName = name;
      opened = [];
      readSelected();
    };
    const refresh = async (): Promise<void> => {
      triggers = await runtime.listTriggers();
      if (!triggers.some(({ name }) => name === selectedName)) select(triggers[0]?.name);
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
    const overlay: Component = {
      invalidate() {},
      handleInput(data) {
        const index = triggers.findIndex(({ name }) => name === selectedName);
        const selected = triggers[index];
        const act = (work: () => Promise<string | undefined>): void => {
          notice = undefined;
          attempt(async () => {
            const said = await work();
            if (said !== undefined) notice = { text: said, tone: "info" };
            await refresh();
          });
        };
        if (matchesKey(data, "escape")) return close?.();
        if (data === "p")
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
          const sessionId = selected.lastRun?.sessionId;
          if (sessionId !== undefined) return close?.(sessionId);
          notice = { text: "It has not run yet, so it has no session to open.", tone: "info" };
        } else if (matchesKey(data, "space") || data === "t")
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
        else return;
        tui.requestRender();
      },
      render(width) {
        const lines = renderTriggersPanel(
          {
            triggers,
            unattended,
            opened,
            selectedName,
            notice,
            folder: `${runtime.handshake.home}/triggers`,
            rows,
          },
          { width, height: input.height(), colorEnabled },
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
