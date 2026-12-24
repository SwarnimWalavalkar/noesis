import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { ANSI, elideText, styled } from "./theme.ts";

export function pad(line: string, width: number): string {
  return `${line}${" ".repeat(Math.max(0, width - visibleWidth(line)))}`;
}

function overlayEdge(text: string, colorEnabled: boolean): string {
  return styled(colorEnabled, ANSI.dim, text);
}

export function normalizedWidth(width: number): number {
  return Math.max(0, Math.floor(width));
}

/** A line across a framed panel, with the corners or joints it ends in. */
export function overlayRule(outerWidth: number, colorEnabled: boolean, left: string, right: string): string {
  const width = normalizedWidth(outerWidth);
  if (width === 0) return "";
  if (width === 1) return overlayEdge(left, colorEnabled);
  return overlayEdge(`${left}${"─".repeat(width - 2)}${right}`, colorEnabled);
}

/** One row of a framed panel: cut to its width, and filled so nothing behind it shows. */
export function overlayRow(inner: string, outerWidth: number, colorEnabled: boolean): string {
  const width = normalizedWidth(outerWidth);
  if (width === 0) return "";
  if (width === 1) return overlayEdge("│", colorEnabled);
  if (width === 2) return overlayEdge("││", colorEnabled);
  if (width === 3) return overlayEdge("│ │", colorEnabled);
  const innerWidth = width - 4;
  return `${overlayEdge("│", colorEnabled)} ${pad(elideText(inner, innerWidth), innerWidth)} ${overlayEdge("│", colorEnabled)}`;
}

/** What a modal shows: its title, then sections apart from each other by an empty row, then its keys. */
export interface ModalContent {
  readonly title: string;
  readonly sections: readonly (readonly string[])[];
  readonly keys: string;
}

/**
 * A modal in a complete frame. `build` gets the width inside the frame. Longer text wraps. When the
 * modal is taller than `rows`, rows are left out from the start of the first section, which holds
 * what the asker explains, so the question and its keys stay in view.
 */
export function drawModal(
  outerWidth: number,
  colorEnabled: boolean,
  build: (inner: number) => ModalContent,
  rows = Number.POSITIVE_INFINITY,
): string[] {
  const width = Math.max(8, normalizedWidth(outerWidth));
  const inner = width - 4;
  const { title, sections, keys } = build(inner);
  // A colour that goes on over several rows must not reach the frame.
  const wrap = (lines: readonly string[]): string[] =>
    lines
      .flatMap((line) => (line ? wrapTextWithAnsi(line, inner) : [""]))
      .map((line) => (line.includes("\u001b[") ? `${line}${ANSI.reset}` : line));
  const head = wrap([styled(colorEnabled, `${ANSI.bold}${ANSI.cyan}`, title)]);
  const [first = [], ...rest] = sections.map(wrap);
  const tail = wrap([styled(colorEnabled, ANSI.dim, keys)]);
  const restRows = rest.reduce((sum, section) => sum + (section.length > 0 ? section.length + 1 : 0), 0);
  const fixed = 2 + head.length + 1 + tail.length + restRows + 1;
  const room = Math.max(0, rows - fixed);
  const shownFirst = first.length > room ? first.slice(first.length - room) : first;
  const body = [shownFirst, ...rest]
    .filter((section) => section.length > 0)
    .flatMap((section) => ["", ...section]);
  return [
    overlayRule(width, colorEnabled, "╭", "╮"),
    ...[...head, ...body, "", ...tail].map((line) => overlayRow(line, width, colorEnabled)),
    overlayRule(width, colorEnabled, "╰", "╯"),
  ];
}
