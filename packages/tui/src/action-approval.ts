import { Input, matchesKey, type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isJsonObject, type JsonValue } from "@noesis/domain";
import type { ActionApprovalRequest, ActionApprovalResult } from "@noesis/protocol";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";

/** Characters that are invisible or reorder the text around them, which could hide what an action does. */
const DECEPTIVE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** Shows every character of the text. The ones a terminal would hide appear by their code. */
function exactText(text: string): string {
  return text.replaceAll(DECEPTIVE_CHARACTERS, (character) =>
    character === "\n" || character === "\t"
      ? character
      : `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

const exactLine = (text: string): string => exactText(text).replaceAll("\n", "\\n").replaceAll("\t", "\\t");

/** Deeper values are shown as JSON. Indenting them would leave no room for their text. */
const MAX_INDENT = 16;
const MIN_TEXT_WIDTH = 24;

/** Every argument in full. Text keeps its own lines, indented below its name so it cannot pose as a field. */
function argumentLines(value: JsonValue, width: number, indent = ""): readonly string[] {
  const wrap = (text: string): readonly string[] =>
    wrapTextWithAnsi(text.replaceAll("\t", "    "), width - indent.length).map((line) => `${indent}${line}`);
  if (typeof value === "string")
    return value === "" ? wrap('""') : exactText(value).split("\n").flatMap(wrap);
  const entries = Array.isArray(value)
    ? value.map((item, index): readonly [string, JsonValue] => [`${String(index + 1)}.`, item])
    : isJsonObject(value)
      ? Object.entries(value).map(([name, item]): readonly [string, JsonValue] => [
          `${exactLine(name)}:`,
          item,
        ])
      : [];
  if (entries.length === 0 || indent.length >= MAX_INDENT || width - indent.length < MIN_TEXT_WIDTH)
    return wrap(exactLine(JSON.stringify(value)));
  return entries.flatMap(([name, item]) => [...wrap(name), ...argumentLines(item, width, `${indent}  `)]);
}

/** Lines that always stay in view: the borders, the title, the scroll note, the choice, and the keys. */
const FIXED_LINES = 6;
/** Below this, rows would lose text, so nothing can be approved. */
const MIN_OUTER_WIDTH = 20;

/**
 * Asks whether one action may run. Everything here comes from the stored action. The reviewer's
 * sentence is the only text a model wrote about it, and it is marked as that.
 *
 * No key that writes or sends a message decides anything here. Keys count only once the screen was
 * drawn, and approving only once every line was.
 */
export function createActionApprovalOverlay(
  request: ActionApprovalRequest,
  options: {
    /** Where it came up, in words, such as "this session". */
    readonly session: string | undefined;
    readonly colorEnabled: boolean;
    readonly height: () => number;
    readonly requestRender: () => void;
    /** Undefined when the screen closed without a decision. */
    readonly settle: (result: ActionApprovalResult | undefined) => void;
  },
): Component & { readonly cancel: () => void } {
  const { colorEnabled } = options;
  let reason: Input | undefined;
  let offset = 0;
  let page = 1;
  let lastOffset = 0;
  let drawn = false;
  /** How many lines from the start were drawn. */
  let read = 0;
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
    const { program } = request;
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
      program ? "What it is given, in full:" : "What will run, in full:",
      ...argumentLines(request.arguments, width, "  "),
      ...(program
        ? [
            "",
            ...wrapTextWithAnsi(`The saved code it runs, in full (${exactLine(program.revisionId)}):`, width),
            ...argumentLines(program.source, width, "  "),
          ]
        : []),
    ];
    body = { width, lines };
    read = 0;
    return lines;
  };
  const isRead = (): boolean => body !== undefined && read >= body.lines.length;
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
      if (!drawn) return;
      if (reason) {
        if (matchesKey(data, "escape")) reason = undefined;
        else reason.handleInput(data);
      } else if (matchesKey(data, "escape")) return finish(undefined);
      else if (matchesKey(data, "ctrl+y")) {
        if (isRead()) finish({ action: "approve" });
        return;
      } else if (matchesKey(data, "ctrl+n")) askReason();
      else if (matchesKey(data, "space") || matchesKey(data, "pageDown")) scrollTo(offset + page);
      else if (data === "b" || matchesKey(data, "pageUp")) scrollTo(offset - page);
      else if (matchesKey(data, "down")) scrollTo(offset + 1);
      else if (matchesKey(data, "up")) scrollTo(offset - 1);
      else return;
      options.requestRender();
    },
    render(outerWidth) {
      const lines = bodyLines(Math.max(MIN_OUTER_WIDTH, outerWidth) - 4);
      const room = Math.floor(options.height() * 0.88) - FIXED_LINES;
      const isWhole = room > 0 && outerWidth >= MIN_OUTER_WIDTH;
      page = Math.max(1, room);
      lastOffset = Math.max(0, lines.length - page);
      scrollTo(offset);
      drawn = true;
      if (isWhole && offset <= read) read = Math.max(read, Math.min(lines.length, offset + page));
      const row = (text: string): string => elideText(`│ ${text}`, outerWidth);
      const dim = (text: string): string => styled(colorEnabled, ANSI.dim, text);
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
          ? [
              row(
                `Deny. Why? (optional, the agent is told) ${reason.render(Math.max(8, outerWidth - 46)).join("")}`,
              ),
              row(dim("enter deny · esc back")),
            ]
          : [
              row(
                isRead()
                  ? "ctrl+y approve and run it · ctrl+n deny"
                  : isWhole
                    ? "ctrl+n deny · read to the end to approve"
                    : "ctrl+n deny · make the terminal larger to approve",
              ),
              row(dim("space/b scroll · esc close, it keeps waiting")),
            ]),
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

/** The line that stays above the composer while actions wait. Undefined when none does. */
export function waitingActionsNotice(
  actions: readonly { readonly sessionId?: string }[],
  currentSessionId: string | undefined,
): string | undefined {
  const [oldest] = actions;
  if (!oldest) return undefined;
  const session = requestSession(oldest.sessionId, currentSessionId);
  return [
    actions.length === 1
      ? "1 action waits for your approval"
      : `${String(actions.length)} actions wait for your approval`,
    // Before the session, which a narrow terminal may cut.
    "ctrl+r review",
    ...(session === undefined ? [] : [actions.length === 1 ? session : `oldest in ${session}`]),
  ].join(" · ");
}
