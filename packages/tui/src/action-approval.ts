import { Input, matchesKey, type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isJsonObject, type JsonValue } from "@noesis/domain";
import type { ActionApprovalRequest, ActionApprovalResult } from "@noesis/protocol";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";

/** Characters that are invisible or reorder the text around them, which could hide what an action does. */
const DECEPTIVE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Shows every character of the text. The ones a terminal would hide appear by their code. */
function exactText(text: string): string {
  return text.replaceAll(DECEPTIVE_CHARACTERS, (character) =>
    character === "\n" || character === "\t"
      ? character
      : `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

const exactLine = (text: string): string => exactText(text).replaceAll("\n", "\\n").replaceAll("\t", "\\t");

/** Every argument in full. Text keeps its own lines, indented below its name so it cannot pose as a field. */
function argumentLines(value: JsonValue, width: number, indent = ""): readonly string[] {
  const wrap = (text: string): readonly string[] =>
    wrapTextWithAnsi(text.replaceAll("\t", "    "), Math.max(8, width - indent.length)).map(
      (line) => `${indent}${line}`,
    );
  if (typeof value === "string")
    return value === "" ? wrap('""') : exactText(value).split("\n").flatMap(wrap);
  if (Array.isArray(value) && value.length > 0)
    return value.flatMap((item, index) => [
      ...wrap(`${String(index + 1)}.`),
      ...argumentLines(item, width, `${indent}  `),
    ]);
  if (isJsonObject(value) && Object.keys(value).length > 0)
    return Object.entries(value).flatMap(([name, item]) => [
      ...wrap(`${exactLine(name)}:`),
      ...argumentLines(item, width, `${indent}  `),
    ]);
  return wrap(JSON.stringify(value));
}

/** Lines that always stay in view: the borders, the title, the scroll note, two choices, and the keys. */
const FIXED_LINES = 7;

/**
 * Asks whether one action may run. Everything here comes from the stored action. The reviewer's
 * sentence is the only text a model wrote about it, and it is marked as that. Nothing is chosen at
 * first, so a key typed while this appears decides nothing.
 */
export function createActionApprovalOverlay(
  request: ActionApprovalRequest,
  options: {
    /** Where it came up, in words, such as "this session". */
    readonly session: string | undefined;
    readonly colorEnabled: boolean;
    readonly height: () => number;
    readonly requestRender: () => void;
    readonly settle: (result: ActionApprovalResult | undefined) => void;
  },
): Component & { readonly cancel: () => void } {
  const { colorEnabled } = options;
  let choice: "approve" | "deny" | undefined;
  let reason: Input | undefined;
  let offset = 0;
  let page = 1;
  let lastOffset = 0;
  let settled = false;
  let body: { readonly width: number; readonly lines: readonly string[] } | undefined;

  const finish = (result: ActionApprovalResult | undefined): void => {
    if (settled) return;
    settled = true;
    options.settle(result);
  };
  const bodyLines = (width: number): readonly string[] => {
    if (body?.width === width) return body.lines;
    const fact = (name: string, value: string | undefined): readonly string[] =>
      value === undefined ? [] : wrapTextWithAnsi(`${name}: ${exactLine(value)}`, width);
    const lines = [
      ...fact("Tool", request.tool),
      ...fact("Working directory", request.workingDirectory),
      ...fact("Project", request.project),
      ...fact("Session", options.session),
      ...fact("Wanted by subagent", request.subAgentId),
      "",
      ...fact(
        request.flaggedBy === "reviewer" ? "The reviewer model's opinion" : "Noesis asks because",
        request.reason,
      ),
      "",
      "What will run, in full:",
      ...argumentLines(request.arguments, width, "  "),
    ];
    body = { width, lines };
    return lines;
  };
  const askReason = (): void => {
    const input = new Input();
    input.focused = true;
    input.onSubmit = (value) => {
      const text = value.trim();
      finish(text ? { action: "deny", reason: text } : { action: "deny" });
    };
    reason = input;
  };
  const scrollTo = (next: number): void => {
    offset = Math.max(0, Math.min(lastOffset, next));
  };

  return {
    cancel: () => finish(undefined),
    invalidate() {},
    handleInput(data) {
      if (reason) {
        if (matchesKey(data, "escape")) reason = undefined;
        else reason.handleInput(data);
      } else if (matchesKey(data, "up")) choice = "approve";
      else if (matchesKey(data, "down")) choice = "deny";
      else if (matchesKey(data, "space") || matchesKey(data, "pageDown")) scrollTo(offset + page);
      else if (data === "b" || matchesKey(data, "pageUp")) scrollTo(offset - page);
      else if (matchesKey(data, "enter") && choice === "approve") return finish({ action: "approve" });
      else if (matchesKey(data, "enter") && choice === "deny") askReason();
      else return;
      options.requestRender();
    },
    render(outerWidth) {
      const lines = bodyLines(Math.max(16, outerWidth - 4));
      page = Math.max(1, Math.floor(options.height() * 0.88) - FIXED_LINES);
      lastOffset = Math.max(0, lines.length - page);
      scrollTo(offset);
      const row = (text: string): string => elideText(`│ ${text}`, outerWidth);
      const dim = (text: string): string => styled(colorEnabled, ANSI.dim, text);
      const option = (name: "approve" | "deny", text: string): string =>
        row(choice === name ? styled(colorEnabled, `${ANSI.bold}${ANSI.cyan}`, `› ${text}`) : `  ${text}`);
      const below = lines.length - offset - page;
      const last = Math.min(lines.length, offset + page);
      return [
        dim(`╭─ ${"─".repeat(Math.max(0, outerWidth - 4))}╮`),
        row(styled(colorEnabled, `${ANSI.bold}${ANSI.yellow}`, "An action waits for your approval")),
        ...lines.slice(offset, offset + page).map((line) => row(line)),
        below > 0
          ? row(
              styled(
                colorEnabled,
                ANSI.yellow,
                `${String(below)} more ${below === 1 ? "line" : "lines"} below · space to read on`,
              ),
            )
          : row(dim(`Lines ${String(offset + 1)} to ${String(last)} of ${String(lines.length)}`)),
        ...(reason
          ? [row("Deny. Why? The agent is told. (optional)"), row(reason.render(outerWidth - 4).join(""))]
          : [option("approve", "Approve and run it"), option("deny", "Deny")]),
        row(dim(reason ? "enter deny · esc back" : "↑ approve · ↓ deny · enter confirm · space/b scroll")),
        dim(`╰─ ${"─".repeat(Math.max(0, outerWidth - 4))}╯`),
      ];
    },
  };
}

/** Plain text for a session a request came from. */
export function requestSession(
  sessionId: string | undefined,
  currentSessionId: string | undefined,
): string | undefined {
  if (sessionId === undefined) return undefined;
  return sessionId === currentSessionId ? "this session" : `another session, ${safeTerminalText(sessionId)}`;
}
