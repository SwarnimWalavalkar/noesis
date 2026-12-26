import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { overlayRow, overlayRule, pad } from "./overlay-frame.ts";
import { ANSI, elideText, styled } from "./theme.ts";

export interface PanelLayout {
  readonly width: number;
  readonly height: number;
  readonly colorEnabled: boolean;
}

const MAX_FRAME_WIDTH = 120;
/** The share of the terminal's height a panel may take. */
const HEIGHT_SHARE = 0.9;
const LABEL_WIDTH = 10;

/** What the screens of a full-width panel are drawn with, for one size of the terminal. */
export function createPanelFrame({ width, height, colorEnabled }: PanelLayout) {
  const frameWidth = Math.min(Math.max(1, width), MAX_FRAME_WIDTH);
  const inner = Math.max(1, frameWidth - 4);
  const paint = (codes: string, text: string): string => styled(colorEnabled, codes, text);
  const dim = (text: string): string => paint(ANSI.dim, text);
  /** The text in at most so many rows, with a mark where it was cut. */
  const wrapped = (text: string, columns: number, rows: number): readonly string[] => {
    const lines = wrapTextWithAnsi(text, Math.max(1, columns));
    const shown =
      lines.length <= rows
        ? lines
        : [...lines.slice(0, rows - 1), elideText(`${lines[rows - 1] ?? ""}…`, Math.max(1, columns))];
    // A colour that goes on over several rows must not reach the frame.
    return shown.map((line) => (line.includes("\u001b[") ? `${line}${ANSI.reset}` : line));
  };
  return Object.freeze({
    inner,
    /** The most rows the panel may take. */
    limit: Math.max(8, Math.floor(height * HEIGHT_SHARE)),
    paint,
    dim,
    wrapped,
    field: (label: string, value: string, rows = 1): readonly string[] =>
      wrapped(value, inner - LABEL_WIDTH, rows).map(
        (line, index) => `${dim((index === 0 ? label : "").padEnd(LABEL_WIDTH))}${line}`,
      ),
    /** The keys, in as many rows as they need. None of them is cut in the middle. */
    hints: (keys: readonly string[]): readonly string[] =>
      keys
        .reduce<readonly string[]>((rows, key) => {
          const last = rows.at(-1);
          const longer = last === undefined ? key : `${last} · ${key}`;
          return last !== undefined && visibleWidth(longer) > inner
            ? [...rows, key]
            : [...rows.slice(0, -1), longer];
        }, [])
        .map(dim),
    /** Puts sections between rules in the frame, each row as wide as the terminal. */
    draw: (sections: readonly (readonly string[])[]): readonly string[] => {
      const left = " ".repeat(Math.floor((width - frameWidth) / 2));
      return [
        overlayRule(frameWidth, colorEnabled, "╭", "╮"),
        ...sections
          .filter((section) => section.length > 0)
          .flatMap((section, index) => [
            ...(index === 0 ? [] : [overlayRule(frameWidth, colorEnabled, "├", "┤")]),
            ...section.map((line) => overlayRow(line, frameWidth, colorEnabled)),
          ]),
        overlayRule(frameWidth, colorEnabled, "╰", "╯"),
      ].map((line) => pad(`${left}${line}`, width));
    },
  });
}
export type PanelFrame = ReturnType<typeof createPanelFrame>;

/** The part of a list that fits, with the selected entry in it. */
export function around<Entry>(entries: readonly Entry[], selected: number, room: number): readonly Entry[] {
  const first = Math.max(0, Math.min(selected - Math.floor(room / 2), entries.length - room));
  return entries.slice(first, first + room);
}
