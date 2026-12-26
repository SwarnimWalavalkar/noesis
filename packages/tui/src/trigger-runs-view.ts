import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { TriggerRun } from "@noesis/protocol";
import { pad } from "./overlay-frame.ts";
import { around, createPanelFrame, type PanelLayout } from "./panel-frame.ts";
import { ANSI, elideText, safeTerminalText } from "./theme.ts";
import {
  durationInWords,
  localTime,
  oneLine,
  runDuration,
  runStateInWords,
  since,
  startedByInWords,
} from "./triggers.ts";

/** Both borders, the title, and the three rules between the parts. */
const CHROME_ROWS = 6;
const MINIMUM_LISTED = 3;
/** The share of the rows that the list of runs may take from the text of the selected one. */
const LIST_SHARE = 0.4;

const STATES = {
  queued: [ANSI.dim, "…"],
  running: [ANSI.cyan, "●"],
  approval: [ANSI.yellow, "!"],
  completed: [ANSI.green, "✓"],
  failed: [ANSI.red, "✗"],
  stopped: [ANSI.dim, "■"],
  skipped: [ANSI.dim, "–"],
} as const satisfies Record<TriggerRun["state"], readonly [string, string]>;

export interface TriggerRunsPanel {
  readonly trigger: string;
  /** Newest first. Undefined until they were read. */
  readonly runs: readonly TriggerRun[] | undefined;
  readonly selectedId?: number | undefined;
  /** Runs that were new when they were reached. They are read by now and still shown as new. */
  readonly opened: ReadonlySet<number>;
  /** The first line of the text that is shown. */
  readonly offset: number;
  readonly notes: readonly string[];
  /** The rows the panel had before, so it does not jump from run to run. */
  readonly rows: number;
}

/** Draws the runs of one trigger and the whole text of the selected one. */
export function renderTriggerRunsPanel(
  panel: TriggerRunsPanel,
  layout: PanelLayout,
  now: number,
): { readonly lines: readonly string[]; readonly page: number; readonly lastOffset: number } {
  const frame = createPanelFrame(layout);
  const { inner, paint, dim } = frame;
  const runs = panel.runs ?? [];
  const selectedIndex = Math.max(
    0,
    runs.findIndex(({ runId }) => runId === panel.selectedId),
  );
  const selected = runs[selectedIndex];
  const isNew = (run: TriggerRun): boolean => run.unread === true || panel.opened.has(run.runId);
  const columns = runs.map(
    (run) => [since(run.at, now), startedByInWords(run), runStateInWords(run)] as const,
  );
  const widths = [0, 1, 2].map((column) =>
    Math.max(0, ...columns.map((cells) => visibleWidth(cells[column] ?? ""))),
  );
  const row = (run: TriggerRun): string => {
    const index = runs.indexOf(run);
    const isSelected = index === selectedIndex;
    const [codes, mark] = STATES[run.state];
    const [age = "", ...words] = (columns[index] ?? []).map((cell, column) => pad(cell, widths[column] ?? 0));
    const start = [
      isSelected ? paint(`${ANSI.bold}${ANSI.cyan}`, "›") : " ",
      paint(codes, mark),
      isNew(run) ? paint(`${ANSI.bold}${ANSI.cyan}`, "◆") : " ",
      isSelected ? paint(ANSI.bold, age) : age,
      "",
      localTime(run.at),
      "",
      words.join("  "),
    ].join(" ");
    const room = inner - visibleWidth(start) - 2;
    return room < 8 || run.text === undefined
      ? start
      : `${start}  ${dim(elideText(oneLine(run.text), room))}`;
  };

  const title = [
    `${dim("Triggers ›")} ${paint(`${ANSI.bold}${ANSI.cyan}`, oneLine(panel.trigger))}`,
    dim(`${String(runs.length)} ${runs.length === 1 ? "run" : "runs"}, newest first`),
  ].join(dim(" · "));
  const hints = frame.hints([
    "↑/↓ choose a run",
    "space/b scroll its text",
    ...(selected?.sessionId === undefined ? [] : ["o open its session"]),
    "esc back",
  ]);
  /** Rows that keep the panel as tall as it was. */
  const blank = (taken: number): readonly string[] =>
    Array.from({ length: Math.max(0, Math.min(frame.limit, panel.rows) - taken) }, () => "");
  if (!selected)
    return {
      lines: frame.draw([
        [title],
        [
          panel.runs ? "It has not run yet." : "Reading its runs…",
          ...blank(CHROME_ROWS + panel.notes.length + hints.length),
        ],
        [...panel.notes, ...hints],
      ]),
      page: 1,
      lastOffset: 0,
    };

  const took = runDuration(selected, now);
  const facts = [
    runStateInWords(selected),
    ...(took === undefined
      ? []
      : [`${selected.finishedAt === undefined ? "for" : "took"} ${durationInWords(took)}`]),
    startedByInWords(selected),
    localTime(selected.at),
  ].join(" · ");
  const text = (
    selected.text === undefined
      ? [dim(selected.state === "skipped" ? "It gave no reason." : "It has not said anything.")]
      : safeTerminalText(selected.text).split("\n")
  ).flatMap((line) => (line.trim() ? wrapTextWithAnsi(line.replaceAll("\t", "  "), inner) : [""]));
  const body = Math.max(
    MINIMUM_LISTED + 2,
    // One more for the line that says which part of the text is shown.
    frame.limit - CHROME_ROWS - panel.notes.length - hints.length - 1,
  );
  const listed = Math.min(runs.length, Math.max(MINIMUM_LISTED, Math.floor(body * LIST_SHARE)));
  // The facts take one row of the text's part.
  const page = Math.max(1, body - listed - 1);
  const lastOffset = Math.max(0, text.length - page);
  const offset = Math.max(0, Math.min(panel.offset, lastOffset));
  const shown = text.slice(offset, offset + page);
  const part =
    text.length > page
      ? [
          dim(
            `lines ${String(offset + 1)} to ${String(offset + shown.length)} of ${String(text.length)}${offset < lastOffset ? " · space to read on" : ""}`,
          ),
        ]
      : [];
  const taken = CHROME_ROWS + 1 + listed + shown.length + part.length + panel.notes.length + hints.length;
  return {
    lines: frame.draw([
      [title],
      around(runs, selectedIndex, listed).map(row),
      [paint(STATES[selected.state][0], facts), ...shown, ...blank(taken), ...part],
      [...panel.notes, ...hints],
    ]),
    page,
    lastOffset,
  };
}
