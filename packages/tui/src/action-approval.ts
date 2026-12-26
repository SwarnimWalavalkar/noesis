import { Input, matchesKey, type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isJsonObject, type JsonValue } from "@noesis/domain";
import type { ActionApprovalRequest, ActionApprovalResult, ReviewRuleProposal } from "@noesis/protocol";
import { overlayRow, overlayRule } from "./overlay-frame.ts";
import { errorMessage } from "./retry.ts";
import { ANSI, styled } from "./theme.ts";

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

/** Lines around the text that always stay in view: the borders, the title, and the scroll note. */
const FRAME_LINES = 4;
/** Below this, rows would lose text, so nothing can be approved. */
const MIN_OUTER_WIDTH = 20;

/**
 * Asks whether one action may run. Everything here comes from the stored action. The reviewer's
 * sentence is the only text a model wrote about it, and it is marked as that.
 *
 * No key that writes or sends a message decides anything here. Keys count only once the screen was
 * drawn, and approving only once every line was. The rule that lets a trigger do this again is a
 * screen of its own with the same conditions, so nothing is kept that was not shown in full.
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
    /** Set when a trigger's work wants the action, and the runtime can write a rule that allows it. */
    readonly trigger?: {
      readonly name: string;
      readonly proposeRule: () => Promise<ReviewRuleProposal>;
    };
  },
): Component & { readonly cancel: () => void } {
  const { colorEnabled, trigger } = options;
  let reason: Input | undefined;
  /** The rule on the screen in place of the action, or that one is being written. */
  let rule: "asking" | { readonly text: string } | undefined;
  let ruleProblem: string | undefined;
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
  /** Shows another text from its start. Nothing of it counts as read yet. */
  const turnTo = (next: typeof rule): void => {
    rule = next;
    body = undefined;
    offset = 0;
    drawn = false;
  };
  const askRule = ({ proposeRule }: NonNullable<typeof trigger>): void => {
    rule = "asking";
    ruleProblem = undefined;
    const failed = (cause: unknown): ReviewRuleProposal => ({
      status: "unavailable",
      message: errorMessage(cause),
    });
    void proposeRule()
      .catch(failed)
      .then((proposal) => {
        if (settled || rule !== "asking") return;
        if (proposal.status === "proposed") turnTo({ text: proposal.rule });
        else {
          rule = undefined;
          ruleProblem = `No rule could be written, so you can only approve this one action. ${exactLine(proposal.message)}`;
        }
        options.requestRender();
      });
  };
  const ruleLines = (text: string, width: number): readonly string[] => [
    ...wrapTextWithAnsi(
      `The action runs, and this sentence is added to your own rules in review-rules.md:`,
      width,
    ),
    "",
    ...argumentLines(text, width, "  "),
    "",
    ...wrapTextWithAnsi(
      "The reviewer model wrote it. It reads your rules before it judges an action. You can change or remove the sentence in that file.",
      width,
    ),
  ];
  const bodyLines = (width: number): readonly string[] => {
    if (body?.width === width) return body.lines;
    if (typeof rule === "object") {
      body = { width, lines: ruleLines(rule.text, width) };
      read = 0;
      return body.lines;
    }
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
      } else if (matchesKey(data, "escape")) {
        if (rule === undefined) return finish(undefined);
        if (rule === "asking") rule = undefined;
        else turnTo(undefined);
      } else if (matchesKey(data, "ctrl+y")) {
        if (!isRead() || rule === "asking") return;
        return finish(rule ? { action: "approve", keepRule: true } : { action: "approve" });
      } else if (matchesKey(data, "ctrl+t")) {
        if (!trigger || rule !== undefined || !isRead()) return;
        askRule(trigger);
      } else if (matchesKey(data, "ctrl+n")) {
        if (rule !== undefined) return;
        askReason();
      } else if (matchesKey(data, "space") || matchesKey(data, "pageDown")) scrollTo(offset + page);
      else if (data === "b" || matchesKey(data, "pageUp")) scrollTo(offset - page);
      else if (matchesKey(data, "down")) scrollTo(offset + 1);
      else if (matchesKey(data, "up")) scrollTo(offset - 1);
      else return;
      options.requestRender();
    },
    render(outerWidth) {
      const width = Math.max(MIN_OUTER_WIDTH, outerWidth) - 4;
      const lines = bodyLines(width);
      const row = (text: string): string => overlayRow(text, outerWidth, colorEnabled);
      const dim = (text: string): string => styled(colorEnabled, ANSI.dim, text);
      const isWide = outerWidth >= MIN_OUTER_WIDTH;
      const footer = (whole: boolean): readonly string[] => {
        if (reason)
          return [
            `Deny. Why? (optional, the agent is told) ${reason.render(Math.max(8, outerWidth - 46)).join("")}`,
            dim("enter deny · esc back"),
          ];
        if (rule === "asking")
          return ["The reviewer model writes the rule…", dim("esc back, and decide about this action only")];
        const wait = whole ? "read to the end to approve" : "make the terminal larger to approve";
        if (rule)
          return [
            isRead() ? "ctrl+y approve, run it, and keep the rule" : wait,
            dim("space/b scroll · esc back"),
          ];
        return [
          ...(ruleProblem === undefined
            ? []
            : wrapTextWithAnsi(ruleProblem, width).map((line) => styled(colorEnabled, ANSI.yellow, line))),
          isRead() ? "ctrl+y approve and run it · ctrl+n deny" : `ctrl+n deny · ${wait}`,
          ...(trigger && isRead()
            ? [`ctrl+t always allow this for trigger ${exactLine(trigger.name)}; you see the rule first`]
            : []),
          dim("space/b scroll · esc close, it keeps waiting"),
        ];
      };
      // The line for a trigger's rule comes only at the end, and has its place from the start.
      const reserved = Math.max(footer(true).length, trigger && rule === undefined && !reason ? 3 : 0);
      const room = Math.floor(options.height() * 0.88) - FRAME_LINES - reserved;
      const isWhole = room > 0 && isWide;
      page = Math.max(1, room);
      lastOffset = Math.max(0, lines.length - page);
      scrollTo(offset);
      drawn = true;
      if (isWhole && offset <= read) read = Math.max(read, Math.min(lines.length, offset + page));
      const below = lines.length - offset - page;
      const last = Math.min(lines.length, offset + page);
      const title = rule && rule !== "asking" ? "Always allow this?" : "An action waits for your approval";
      return [
        overlayRule(outerWidth, colorEnabled, "╭", "╮"),
        row(styled(colorEnabled, `${ANSI.bold}${ANSI.yellow}`, title)),
        ...lines.slice(offset, offset + page).map(row),
        below > 0
          ? row(
              styled(
                colorEnabled,
                ANSI.yellow,
                `${String(below)} more ${below === 1 ? "line" : "lines"} below · space to read on`,
              ),
            )
          : row(dim(`Lines ${String(offset + 1)} to ${String(last)} of ${String(lines.length)}`)),
        ...footer(isWhole).map(row),
        overlayRule(outerWidth, colorEnabled, "╰", "╯"),
      ];
    },
  };
}
