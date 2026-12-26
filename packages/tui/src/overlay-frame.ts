import { visibleWidth } from "@earendil-works/pi-tui";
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
