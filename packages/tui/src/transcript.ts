import { collaborationReminderBody } from "@noesis/protocol";
import { attachmentLabel } from "./attachment-label.ts";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { createConditionalObject, isJsonObject, type JsonValue } from "@noesis/domain";
import { EXECUTE_ACTION_NAME, formatCount, sourceOf, summarizeAction } from "./action-summary.ts";
import { renderRichText } from "./rich-text.ts";
import {
  type AgentCardPresentation,
  AGENTS_SPAWN_ACTION_NAME,
  agentCardPresentation,
  agentColor,
  agentDisplayName,
  agentGlyph,
  boundAgent,
} from "./agent-presentation.ts";
import type { TranscriptSpeakerLabels, TuiTranscriptSlice } from "./transcript-slice.ts";
import {
  childActions,
  type TuiAgentAction,
  type TuiMessage,
  type TuiReasoningEntry,
  type TuiTimelineEntry,
  timelineActions,
} from "./state.ts";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";
import { isPulseDimFrame, isWorkingExecution } from "./working-animation.ts";

const ACTION_DETAIL_MAX_CHARACTERS = 24_000;
const MAX_ACTION_DEPTH = 4;
const DEFAULT_EXPANDED_BODY_ROWS = 16;

const COLLABORATION_PREVIEW_ROWS = 8;

/**
 * Collaboration reminders reach the model in the user role, but the user did not type them. Show
 * the actor-authored part under its own label and keep long results to a short preview.
 */
function renderCollaborationBlock(message: TuiMessage, width: number, colorEnabled: boolean): string[] {
  const label = "AGENTS";
  const rail = width >= 3 ? "│ " : "";
  const bodyWidth = Math.max(1, width - visibleWidth(rail));
  const rendered = renderRichText(collaborationReminderBody(message.text), bodyWidth, colorEnabled);
  const hidden = rendered.length - COLLABORATION_PREVIEW_ROWS;
  const body =
    hidden > 1
      ? [
          ...rendered.slice(0, COLLABORATION_PREVIEW_ROWS),
          styled(colorEnabled, ANSI.dim, `… ${formatCount(hidden, "more line")} · ctrl+o opens the agent`),
        ]
      : rendered;
  return [
    styled(colorEnabled, `${ANSI.bold}${ANSI.magenta}`, width === 1 ? "A" : elideText(label, width)),
    ...body.map((line) => elideText(`${styled(colorEnabled, ANSI.magenta, rail)}${line}`, width)),
  ];
}

const SESSION_SPEAKERS: TranscriptSpeakerLabels = Object.freeze({ user: "YOU", assistant: "NOESIS" });

export function renderMessageBlock(
  message: TuiMessage,
  width: number,
  colorEnabled = false,
  speakers: TranscriptSpeakerLabels = SESSION_SPEAKERS,
): string[] {
  if (width <= 0) return [];
  if (message.origin === "collaboration") return renderCollaborationBlock(message, width, colorEnabled);
  const label =
    message.origin === "trigger"
      ? "TRIGGER OR PROGRAM · started this turn"
      : message.role === "user"
        ? speakers.user
        : message.role === "assistant"
          ? speakers.assistant
          : "NOTE";
  const labelColor =
    message.origin === "trigger"
      ? ANSI.magenta
      : message.role === "user"
        ? ANSI.cyan
        : message.role === "assistant"
          ? ANSI.green
          : ANSI.yellow;
  const shownLabel = width === 1 ? (label[0] ?? "") : elideText(label, width);
  // Both speakers carry a rail so the conversation scans as a dialogue; notes stay unadorned.
  const rail = width >= 3 ? (message.role === "system" ? "  " : "│ ") : "";
  const bodyWidth = Math.max(1, width - visibleWidth(rail));
  const source = message.text || (message.role === "assistant" ? "…" : "");
  const renderedBody = renderRichText(source, bodyWidth, colorEnabled);
  const attachments = attachmentLabel(message.attachments);
  const body = [
    ...(attachments ? [elideText(attachments, bodyWidth), ...(source ? [""] : [])] : []),
    ...renderedBody,
  ];
  if (body.length === 0) body.push("");
  return [
    styled(colorEnabled, `${ANSI.bold}${labelColor}`, shownLabel),
    ...body.map((line) =>
      elideText(
        `${styled(colorEnabled, message.role === "user" ? ANSI.cyan : ANSI.dim, rail)}${line}`,
        width,
      ),
    ),
  ];
}

const REASONING_LABEL = "∴ THINKING";
const SHIMMER_WINDOW = 3;

/**
 * Sweeps a bright band across the label while reasoning streams. The characters are stable; only
 * styling moves, so plain-text output and NO_COLOR terminals are unaffected.
 */
function shimmerLabel(label: string, frame: number): string {
  const characters = [...label];
  const span = characters.length + SHIMMER_WINDOW;
  const start = (frame % span) - SHIMMER_WINDOW + 1;
  return characters
    .map((character, index) =>
      index >= start && index < start + SHIMMER_WINDOW
        ? `${ANSI.bold}${ANSI.magenta}${character}${ANSI.reset}`
        : `${ANSI.dim}${ANSI.magenta}${character}${ANSI.reset}`,
    )
    .join("");
}

export function renderReasoningBlock(
  reasoning: TuiReasoningEntry,
  width: number,
  colorEnabled = false,
  options: { readonly shimmerFrame?: number } = {},
): string[] {
  if (width <= 0) return [];
  const rail = width >= 3 ? "┊ " : "";
  const bodyWidth = Math.max(1, width - visibleWidth(rail));
  const source = reasoning.text || "…";
  const body = renderRichText(source, bodyWidth, colorEnabled);
  const label = elideText(REASONING_LABEL, width);
  return [
    colorEnabled && options.shimmerFrame !== undefined
      ? shimmerLabel(label, options.shimmerFrame)
      : styled(colorEnabled, `${ANSI.bold}${ANSI.magenta}`, label),
    ...(body.length > 0 ? body : [""]).map((line) =>
      elideText(
        `${styled(colorEnabled, `${ANSI.dim}${ANSI.magenta}`, rail)}${styled(
          colorEnabled,
          `${ANSI.dim}${ANSI.italic}`,
          line,
        )}`,
        width,
      ),
    ),
  ];
}

function printableActionValue(value: JsonValue): string {
  if (typeof value === "string") return safeTerminalText(value);
  try {
    const encoded = JSON.stringify(value, undefined, 2);
    return safeTerminalText(encoded ?? String(value));
  } catch {
    return safeTerminalText(String(value));
  }
}

function boundedActionValue(value: JsonValue): string {
  const text = printableActionValue(value);
  if (text.length <= ACTION_DETAIL_MAX_CHARACTERS) return text;
  return `${text.slice(0, ACTION_DETAIL_MAX_CHARACTERS)}\n… action detail truncated`;
}

function actionDetailSection(label: string, value: JsonValue): string {
  if (isJsonObject(value)) {
    const source = value["source"];
    if (typeof source === "string") {
      const metadata = Object.fromEntries(Object.entries(value).filter(([key]) => key !== "source"));
      const hasMetadata = Object.keys(metadata).length > 0;
      return [
        `${label}.source`,
        boundedActionValue(source),
        ...(hasMetadata ? ["", `${label}.metadata`, boundedActionValue(metadata)] : []),
      ].join("\n");
    }
  }
  return `${label}\n${boundedActionValue(value)}`;
}

function actionDetailSource(action: TuiAgentAction): string {
  return [
    ...(action.input === undefined ? [] : [actionDetailSection("input", action.input)]),
    ...(action.update === undefined ? [] : [actionDetailSection("progress", action.update)]),
    ...(action.output === undefined ? [] : [actionDetailSection("result", action.output)]),
  ].join("\n\n");
}

export function actionDepth(action: TuiAgentAction, actions: readonly TuiAgentAction[]): number {
  let depth = 0;
  let parentId = action.parentActionId;
  const visited = new Set<string>();
  while (parentId && depth < MAX_ACTION_DEPTH && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = actions.find((candidate) => candidate.actionId === parentId);
    if (!parent) break;
    depth += 1;
    parentId = parent.parentActionId;
  }
  return depth;
}

const statusGlyph = (status: TuiAgentAction["status"]): string =>
  status === "running"
    ? "●"
    : status === "completed"
      ? "✓"
      : status === "failed"
        ? "×"
        : status === "cancelled" || status === "interrupted"
          ? "■"
          : "!";

const statusColor = (status: TuiAgentAction["status"]): string =>
  status === "running"
    ? ANSI.cyan
    : status === "completed"
      ? ANSI.green
      : status === "failed"
        ? ANSI.red
        : ANSI.yellow;

export interface ActionBlockOptions {
  readonly expanded?: boolean;
  readonly selected?: boolean;
  readonly colorEnabled?: boolean;
  /** Dims the running glyph on alternating animation frames so live work visibly breathes. */
  readonly pulseDim?: boolean;
  /**
   * Inline expansion stays inside the visible screen. A block taller than the viewport would push
   * its own header above the top, and pi-tui repaints the whole screen when content above the
   * previous viewport changes, which erases terminal scrollback.
   */
  readonly maxBodyRows?: number;
  /** A spawn call renders as the agent it started, carrying that agent's live status. */
  readonly agentCard?: AgentCardPresentation;
  /** Other `agents.*` calls name the agent they address. */
  readonly agentName?: string;
}

/**
 * One transcript row per action. Codemode results routinely carry entire file contents, so the
 * payload is only rendered when the row is explicitly expanded.
 */
export function renderAgentActionBlock(
  action: TuiAgentAction,
  actions: readonly TuiAgentAction[],
  width: number,
  options: ActionBlockOptions = {},
): string[] {
  if (width <= 0) return [];
  const colorEnabled = options.colorEnabled ?? false;
  const depth = actionDepth(action, actions);
  // The selection marker owns its own column, so a selected row never touches its status glyph.
  const marker = options.selected ? "▸" : " ";
  const indent = `${marker} ${"  ".repeat(depth)}`;
  const summary = summarizeAction(action, childActions(actions, action.actionId));
  const card = options.agentCard;
  const glyphWeight = (card ? card.pulseDim : action.status === "running" && options.pulseDim)
    ? ANSI.dim
    : ANSI.bold;
  const glyph = card
    ? styled(colorEnabled, `${glyphWeight}${agentColor(card.outcome)}`, agentGlyph(card.outcome))
    : styled(colorEnabled, `${glyphWeight}${statusColor(action.status)}`, statusGlyph(action.status));
  const name = styled(
    colorEnabled,
    options.selected ? `${ANSI.bold}${ANSI.underline}` : ANSI.bold,
    card ? card.title : summary.name,
  );
  const trailing = card
    ? [...card.detail]
    : [options.agentName ?? summary.subject, summary.outcome].filter((part): part is string => Boolean(part));
  const header = elideText(
    `${indent}${glyph} ${name}${trailing.length > 0 ? `  ${styled(colorEnabled, ANSI.dim, trailing.join(" · "))}` : ""}`,
    width,
  );
  if (!options.expanded) return [header];

  // Only the header carries the selection marker; the body keeps the gutter column blank.
  const rail = `${" ".repeat(visibleWidth(indent))}${styled(colorEnabled, ANSI.dim, "│ ")} `;
  const bodyWidth = Math.max(1, width - visibleWidth(rail));
  const source = action.name === EXECUTE_ACTION_NAME ? sourceOf(action) : undefined;
  // The codemode program is the substance of an execute call, so render it as code rather than as
  // one more quoted JSON field.
  const payloadBody = source
    ? [
        ...renderRichText(`\`\`\`js\n${safeTerminalText(source)}\n\`\`\``, bodyWidth, colorEnabled),
        ...(action.output === undefined
          ? []
          : actionDetailSection("result", action.output)
              .split("\n")
              .flatMap((line) => wrapTextWithAnsi(line, bodyWidth))),
      ]
    : actionDetailSource(action)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(line, bodyWidth));
  const body = payloadBody;
  const budget = options.maxBodyRows ?? DEFAULT_EXPANDED_BODY_ROWS;
  const shown = body.length > budget ? body.slice(0, Math.max(1, budget - 1)) : body;
  const overflow =
    body.length > budget
      ? [
          styled(
            colorEnabled,
            ANSI.dim,
            `… ${formatCount(body.length - shown.length, "more row")} · enter opens the run inspector`,
          ),
        ]
      : [];
  return [header, ...[...shown, ...overflow].map((line) => elideText(`${rail}${line}`, width))];
}

interface RenderedTimelineBlock {
  readonly lines: readonly string[];
}

export interface TranscriptRenderMetrics {
  readonly parsedBlocks: number;
  readonly cacheHits: number;
}

export interface TranscriptRenderer {
  /**
   * Renders the whole conversation. Output taller than the terminal scrolls into native terminal
   * scrollback rather than being cropped, so no transcript content is ever unreachable.
   */
  readonly render: (state: TuiTranscriptSlice, width: number, maxBodyRows?: number) => readonly string[];
  /**
   * Renders a bounded window around the selected action for navigation in the ordinary transcript
   * view. The full transcript remains unbounded so native terminal scrollback is preserved.
   */
  readonly renderWindow: (
    state: TuiTranscriptSlice,
    width: number,
    height: number,
    maxBodyRows?: number,
  ) => readonly string[];
  readonly metrics: () => TranscriptRenderMetrics;
}

export function createTranscriptRenderer(): TranscriptRenderer {
  const cache = new WeakMap<
    TuiTimelineEntry,
    { readonly key: string; readonly block: RenderedTimelineBlock }
  >();
  let parsedBlocks = 0;
  let cacheHits = 0;
  const renderBlock = (
    entry: TuiTimelineEntry,
    actions: readonly TuiAgentAction[],
    width: number,
    state: TuiTranscriptSlice,
    maxBodyRows: number,
  ): RenderedTimelineBlock => {
    const expanded = entry.kind === "action" && state.expandedActionIds.has(entry.actionId);
    const selected = entry.kind === "action" && state.actionCursor === entry.actionId;
    const depth = entry.kind === "action" ? actionDepth(entry, actions) : 0;
    const working = isWorkingExecution(state.execution);
    // Live-motion styling stays confined to the newest content so repainting it never touches
    // rows above the viewport, which would erase terminal scrollback.
    const shimmerFrame =
      entry.kind === "reasoning" &&
      state.colorEnabled &&
      state.execution === "thinking" &&
      state.timeline.at(-1) === entry
        ? state.animationFrame
        : undefined;
    const pulseDim =
      entry.kind === "action" &&
      entry.status === "running" &&
      working &&
      isPulseDimFrame(state.animationFrame);
    // An execute row summarizes its direct children. Those children arrive and settle as separate
    // immutable timeline entries, so the parent object can remain identical while its rendered
    // summary changes.
    const childSummaryKey =
      entry.kind === "action" && entry.name === EXECUTE_ACTION_NAME
        ? JSON.stringify(childActions(actions, entry.actionId).map((child) => [child.name, child.status]))
        : "";
    // Agent rows read live actor state, which changes while the action entry itself stays identical.
    const agent = entry.kind === "action" ? boundAgent(entry, state.subAgents) : undefined;
    const agentCard =
      agent && entry.kind === "action" && entry.name === AGENTS_SPAWN_ACTION_NAME
        ? agentCardPresentation(agent)
        : undefined;
    const agentName = agent && !agentCard ? agentDisplayName(agent) : undefined;
    const speakers = state.speakerLabels ?? SESSION_SPEAKERS;
    const key = [
      String(width),
      state.colorEnabled ? "color" : "plain",
      expanded ? "expanded" : "collapsed",
      selected ? "selected" : "unselected",
      String(depth),
      String(maxBodyRows),
      shimmerFrame === undefined ? "static" : String(shimmerFrame),
      pulseDim ? "pulse" : "steady",
      childSummaryKey,
      agentCard ? JSON.stringify(agentCard) : (agentName ?? ""),
      entry.kind === "message" ? `${speakers.user}/${speakers.assistant}` : "",
    ].join(":");
    const cached = cache.get(entry);
    if (cached?.key === key) {
      cacheHits += 1;
      return cached.block;
    }
    parsedBlocks += 1;
    const block = {
      lines:
        entry.kind === "message"
          ? renderMessageBlock(entry, width, state.colorEnabled, speakers)
          : entry.kind === "reasoning"
            ? renderReasoningBlock(
                entry,
                width,
                state.colorEnabled,
                shimmerFrame === undefined ? {} : { shimmerFrame },
              )
            : renderAgentActionBlock(
                entry,
                actions,
                width,
                createConditionalObject({
                  expanded,
                  selected,
                  colorEnabled: state.colorEnabled,
                  pulseDim,
                  maxBodyRows,
                } as const)
                  .addOptional(agentCard ? { agentCard } : undefined)
                  .addOptional(agentName ? { agentName } : undefined)
                  .finish(),
              ),
    };
    cache.set(entry, { key, block });
    return block;
  };
  const renderTimeline = (
    state: TuiTranscriptSlice,
    width: number,
    maxBodyRows: number,
  ): readonly {
    readonly entry: TuiTimelineEntry;
    readonly lines: readonly string[];
  }[] => {
    const actions = timelineActions(state.timeline);
    return state.timeline.map((entry, index) => {
      // Nested codemode calls read as a list under their parent, so they are not separated.
      const separated = index > 0 && !(entry.kind === "action" && entry.parentActionId);
      return {
        entry,
        lines: [...(separated ? [""] : []), ...renderBlock(entry, actions, width, state, maxBodyRows).lines],
      };
    });
  };
  return {
    render(state, width, maxBodyRows = DEFAULT_EXPANDED_BODY_ROWS) {
      if (width <= 0) return [];
      const blocks = renderTimeline(state, width, maxBodyRows);
      return blocks.flatMap((block) => block.lines);
    },
    renderWindow(state, width, height, maxBodyRows = DEFAULT_EXPANDED_BODY_ROWS) {
      const rowBudget = Math.max(0, Math.floor(height));
      if (width <= 0 || rowBudget <= 0) return [];
      const blocks = renderTimeline(state, width, maxBodyRows);
      const lines = blocks.flatMap((block) => block.lines);
      if (lines.length <= rowBudget) return lines;

      let offset = 0;
      let selectedLine: number | undefined;
      for (const block of blocks) {
        if (block.entry.kind === "action" && block.entry.actionId === state.actionCursor) {
          // A leading blank separator is part of the block; anchor the action header itself.
          selectedLine = offset + (block.lines[0] === "" ? 1 : 0);
          break;
        }
        offset += block.lines.length;
      }
      const lastStart = Math.max(0, lines.length - rowBudget);
      const start =
        selectedLine === undefined
          ? lastStart
          : Math.min(lastStart, Math.max(0, selectedLine - Math.floor(rowBudget / 2)));
      return lines.slice(start, start + rowBudget);
    },
    metrics: () => ({ parsedBlocks, cacheHits }),
  };
}
