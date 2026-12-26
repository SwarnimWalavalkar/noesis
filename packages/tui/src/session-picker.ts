import {
  compareTrailRecency,
  hasErrorCode,
  type ListTrailsInput,
  type NoesisClientPort,
  type RuntimeAgentDefaults,
  type TrailState,
  type TrailSummary,
} from "@noesis/protocol";
import {
  matchesKey,
  SelectList,
  type Component,
  type Focusable,
  type OverlayHandle,
  type SelectListTheme,
  type TUI,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { overlayRow, overlayRule, pad } from "./overlay-frame.ts";
import type { TuiServer } from "./server-link.ts";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";
import { localTime, oneLine, since } from "./triggers.ts";

export interface TuiStartOptions {
  /** Where new sessions work, and whose sessions are offered. Without it, the home's own workspace and every session. */
  readonly directory?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly thinkingLevel?: RuntimeAgentDefaults["thinkingLevel"];
  /** One application-owned invitation shared across first-launch setup and the main shell. */
  readonly startupNote?: string;
  /** Installed application version, reported by `/version`. */
  readonly version?: string;
  /** Best-effort application update notice, resolved without blocking startup. */
  readonly updateNotice?: Promise<string | undefined>;
  /**
   * The runtime belongs to another program, such as `noesis serve`, and goes on without this TUI.
   * Quitting then leaves a running turn alone. Otherwise quitting stops everything.
   */
  readonly attached?: boolean;
  /** The server of an attached TUI, so it can say that it is gone and start it again. */
  readonly server?: TuiServer;
  /** Application cleanup runs before the closing surface relinquishes the terminal. */
  readonly onShutdown?: () => Promise<void>;
  /** Overrides $VISUAL/$EDITOR for Ctrl+G composer editing. */
  readonly externalEditorCommand?: string;
  /** Opens URL elicitation in the system browser; the overlay always keeps the URL copyable. */
  readonly openUrl?: (url: string) => Promise<void>;
  readonly session?:
    | { readonly mode: "new" }
    | { readonly mode: "pick" }
    | { readonly mode: "continue" }
    | { readonly mode: "resume"; readonly trailId: string };
}

const noSavedSessions = (runtime: NoesisClientPort, directory: string | undefined): Error =>
  new Error(
    `No saved sessions${directory === undefined ? "" : ` for ${directory}`} in ${runtime.handshake.home}. Run noesis to start one.`,
  );

const inDirectory = (directory: string | undefined): ListTrailsInput =>
  directory === undefined ? {} : { directory };

type TuiSessionRequest = NonNullable<TuiStartOptions["session"]>;
export type ResolvedTuiSessionRequest = Exclude<TuiSessionRequest, { readonly mode: "continue" }>;

export async function resolveTuiSessionRequest(
  runtime: NoesisClientPort,
  requested: TuiSessionRequest = { mode: "new" },
  directory?: string,
): Promise<ResolvedTuiSessionRequest> {
  if (requested.mode !== "continue") return requested;
  const [latest] = await runtime.listTrailSummaries({ ...inDirectory(directory), limit: 1 });
  if (!latest) throw noSavedSessions(runtime, directory);
  return { mode: "resume", trailId: latest.trailId };
}

export interface SessionPickerItem {
  readonly value: string;
  readonly label: string;
  readonly description: string;
}

const shortTrailId = (trailId: string): string => {
  const separator = trailId.indexOf("_");
  if (separator < 0) return elideText(trailId, 14);
  return `${trailId.slice(0, separator + 1)}${trailId.slice(separator + 1, separator + 9)}`;
};

export function createSessionPickerItems(summaries: readonly TrailSummary[]): readonly SessionPickerItem[] {
  return [...summaries].sort(compareTrailRecency).map((summary) => {
    const timestamp = `${summary.updatedAt.slice(0, 10)} ${summary.updatedAt.slice(11, 16)}Z`;
    const model = `${summary.provider}/${summary.model}`;
    // A generated or chosen title names the session better than its latest message.
    const title = oneLine(
      (summary.titled ? summary.title : undefined) || summary.preview || summary.title || "Untitled session",
    );
    const preview = [...(summary.unread ? ["unread"] : []), title].join(" · ");
    return {
      value: summary.trailId,
      label: `${shortTrailId(summary.trailId)}  ${timestamp}  ${summary.status}  ${model}  ${summary.turnCount}t/${summary.messageCount}m`,
      description: elideText(preview, 120),
    };
  });
}

const MAX_TRIGGER_WIDTH = 32;
/** The sessions of triggers, by the trigger and the time. Their titles only repeat the trigger. */
export function createTriggerSessionItems(
  summaries: readonly TrailSummary[],
  now: number,
): readonly SessionPickerItem[] {
  const sorted = [...summaries].sort(compareTrailRecency);
  const names = sorted.map(({ trigger, title }) => elideText(oneLine(trigger ?? title), MAX_TRIGGER_WIDTH));
  const ages = sorted.map(({ updatedAt }) => since(updatedAt, now));
  const widest = (texts: readonly string[]): number =>
    Math.max(0, ...texts.map((text) => visibleWidth(text)));
  const [nameWidth, ageWidth] = [widest(names), widest(ages)];
  return sorted.map((summary, index) => ({
    value: summary.trailId,
    label: `${pad(names[index] ?? "", nameWidth)}  ${pad(ages[index] ?? "", ageWidth)}  ${localTime(summary.updatedAt)}`,
    description: elideText(
      [...(summary.unread ? ["new"] : []), oneLine(summary.preview) || "nothing said yet"].join(" · "),
      120,
    ),
  }));
}

/** The frame, the heading, and the rule below it. */
const PICKER_FRAME_LINES = 4;
const PICKER_HEIGHT_SHARE = 0.9;

export function sessionPickerVisibleCount(height: number): number {
  // Two heading rows plus a possible SelectList scroll indicator must always fit.
  return Math.max(1, Math.min(10, height - 3));
}

export interface ResponsiveSessionPicker extends Component {
  onSelect?: (item: SessionPickerItem) => void;
  onCancel?: () => void;
  readonly selectedItem: () => SessionPickerItem | undefined;
}

export interface TuiSessionPickerOrchestration {
  readonly select: (options?: { readonly startTui?: boolean }) => Promise<string | undefined>;
  readonly ownsKeyboardFocus: () => boolean;
  readonly dispose: () => void;
}

export function createTuiSessionPickerOrchestration(input: {
  readonly runtime: NoesisClientPort;
  readonly tui: TUI;
  readonly theme: SelectListTheme;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  readonly currentTrailId?: () => string | undefined;
  readonly directory?: string | undefined;
}): TuiSessionPickerOrchestration {
  /** Triggers belong to the home, so their sessions are listed for every project. */
  const listSessions = async (startedBy?: "trigger"): Promise<readonly SessionPickerItem[]> =>
    startedBy
      ? createTriggerSessionItems(await input.runtime.listTrailSummaries({ startedBy }), Date.now())
      : createSessionPickerItems(await input.runtime.listTrailSummaries(inDirectory(input.directory)));
  let handle: OverlayHandle | undefined;
  let finish: ((trailId: string | undefined) => void) | undefined;
  let active: Promise<string | undefined> | undefined;
  let disposed = false;
  const settle = (trailId: string | undefined): void => {
    const resolve = finish;
    finish = undefined;
    active = undefined;
    handle?.hide();
    handle = undefined;
    input.tui.requestRender();
    resolve?.(trailId);
  };
  const open = async (options: { readonly startTui?: boolean }): Promise<string | undefined> => {
    /** The sessions of triggers are a list of their own, so they never push the user's away. */
    let startedBy: "trigger" | undefined;
    let items = await listSessions();
    if (items.length === 0) {
      startedBy = "trigger";
      items = await listSessions(startedBy);
    }
    if (items.length === 0) throw noSavedSessions(input.runtime, input.directory);
    if (disposed) return undefined;
    const selection = new Promise<string | undefined>((resolve) => {
      finish = resolve;
    });
    let confirmation: SessionPickerItem | undefined;
    let notice: string | undefined;
    let deleting = false;
    /** The columns inside the frame, known once it is drawn. */
    let columns = Number.POSITIVE_INFINITY;
    const guidance = (): readonly string[] =>
      (confirmation
        ? [
            confirmation.label,
            "Delete this session? Learning and audit records are kept.",
            deleting ? "Deleting…" : "d again to delete · esc keep",
          ]
        : [
            ...(notice ? [notice] : []),
            `↑/↓ move · enter resume · d delete · tab ${startedBy ? "yours" : "triggers"} · esc cancel`,
          ]
      ).flatMap((line) => wrapTextWithAnsi(line, columns));
    /** What fits inside the frame, with the two rows the list reserves for itself. */
    const listHeight = (): number => {
      const height = input.height();
      const outer = Math.min(height - 2, Math.floor(height * PICKER_HEIGHT_SHARE));
      return Math.max(1, outer - PICKER_FRAME_LINES - guidance().length) + 2;
    };
    const createPicker = (): ResponsiveSessionPicker => {
      const next = createResponsiveSessionPicker(items, listHeight, input.theme);
      next.onSelect = (item) => settle(item.value);
      next.onCancel = () => settle(undefined);
      return next;
    };
    let picker = createPicker();
    const switchList = (): void => {
      const next = startedBy ? undefined : "trigger";
      void listSessions(next).then(
        (listed) => {
          startedBy = next;
          items = listed;
          notice = undefined;
          picker = createPicker();
          input.tui.requestRender();
        },
        (cause: unknown) => {
          notice = safeTerminalText(cause instanceof Error ? cause.message : String(cause));
          input.tui.requestRender();
        },
      );
    };
    const confirmDeletion = (): void => {
      const selected = picker.selectedItem();
      if (!selected) return;
      if (selected.value === input.currentTrailId?.()) {
        notice = "Can't delete the current session. Resume another one first.";
        input.tui.requestRender();
        return;
      }
      notice = undefined;
      confirmation = selected;
      input.tui.requestRender();
    };
    const deleteConfirmed = (): void => {
      const selected = confirmation;
      if (!selected || deleting) return;
      deleting = true;
      input.tui.requestRender();
      const deletion = input.runtime
        .deleteTrail(selected.value)
        .then(async () => await listSessions(startedBy));
      void deletion.then(
        (listed) => {
          deleting = false;
          confirmation = undefined;
          items = listed;
          if (items.length === 0 && !startedBy) {
            settle(undefined);
            return;
          }
          picker = createPicker();
          notice = "Session deleted.";
          input.tui.requestRender();
        },
        (cause: unknown) => {
          deleting = false;
          confirmation = undefined;
          notice = safeTerminalText(cause instanceof Error ? cause.message : String(cause));
          input.tui.requestRender();
        },
      );
    };
    let focused = false;
    const overlay: Component & Focusable = {
      get focused() {
        return focused;
      },
      set focused(value: boolean) {
        focused = value;
      },
      render(width) {
        columns = Math.max(1, width - 4);
        const row = (line: string): string => overlayRow(line, width, input.colorEnabled);
        const dim = (line: string): string => styled(input.colorEnabled, ANSI.dim, line);
        const list =
          items.length === 0
            ? [
                startedBy
                  ? "Triggers have not started any session yet."
                  : "You have no saved session here yet.",
              ]
            : undefined;
        return [
          overlayRule(width, input.colorEnabled, "╭", "╮"),
          row(
            `${styled(input.colorEnabled, `${ANSI.bold}${ANSI.cyan}`, "NOESIS")}  ${dim(startedBy ? "sessions that triggers started, in every project" : "resume a session")}`,
          ),
          ...(list ?? picker.render(columns)).map(row),
          overlayRule(width, input.colorEnabled, "├", "┤"),
          ...guidance().map((line) => row(dim(line))),
          overlayRule(width, input.colorEnabled, "╰", "╯"),
        ];
      },
      handleInput(data) {
        if (confirmation) {
          if (data === "\u001b") {
            confirmation = undefined;
            input.tui.requestRender();
          } else if (data === "d" || data === "D") deleteConfirmed();
          return;
        }
        if (data === "d" || data === "D") {
          confirmDeletion();
          return;
        }
        if (matchesKey(data, "tab")) {
          switchList();
          return;
        }
        notice = undefined;
        picker.handleInput?.(data);
        input.tui.requestRender();
      },
      invalidate() {
        picker.invalidate();
      },
    };
    handle = input.tui.showOverlay(overlay, {
      anchor: "center",
      width: "100%",
      maxHeight: `${PICKER_HEIGHT_SHARE * 100}%`,
      margin: 1,
    });
    handle.focus();
    if (options.startTui) input.tui.start();
    return await selection;
  };
  return Object.freeze({
    select(options: { readonly startTui?: boolean } = {}) {
      if (active) {
        handle?.focus();
        return active;
      }
      const opened = open(options).finally(() => {
        if (active === opened) active = undefined;
      });
      active = opened;
      return opened;
    },
    ownsKeyboardFocus: () => Boolean(handle?.isFocused()),
    dispose() {
      disposed = true;
      settle(undefined);
    },
  });
}

export function createResponsiveSessionPicker(
  items: readonly SessionPickerItem[],
  height: () => number,
  theme: SelectListTheme,
): ResponsiveSessionPicker {
  let visibleCount = -1;
  let picker: SelectList | undefined;
  let selectedValue = items[0]?.value;
  const responsive: ResponsiveSessionPicker = {
    render(width) {
      ensurePicker();
      const chromeRows = height() >= 3 ? 2 : height() >= 2 ? 1 : 0;
      return (
        picker
          ?.render(width)
          .map((line) => elideText(line, Math.max(0, width)))
          .slice(0, Math.max(1, height() - chromeRows)) ?? []
      );
    },
    handleInput(data) {
      ensurePicker();
      picker?.handleInput(data);
      selectedValue = picker?.getSelectedItem()?.value ?? selectedValue;
    },
    invalidate() {
      picker?.invalidate();
    },
    selectedItem() {
      return items.find((item) => item.value === selectedValue);
    },
  };
  const ensurePicker = (): void => {
    const nextVisibleCount = sessionPickerVisibleCount(height());
    if (picker && visibleCount === nextVisibleCount) return;
    const next = new SelectList([...items], nextVisibleCount, theme, {
      minPrimaryColumnWidth: 28,
      maxPrimaryColumnWidth: 72,
    });
    const selectedIndex = items.findIndex((item) => item.value === selectedValue);
    if (selectedIndex >= 0) next.setSelectedIndex(selectedIndex);
    next.onSelectionChange = (item) => {
      selectedValue = item.value;
    };
    next.onSelect = (item) => {
      const selected = items.find((candidate) => candidate.value === item.value);
      if (selected) responsive.onSelect?.(selected);
    };
    next.onCancel = () => responsive.onCancel?.();
    visibleCount = nextVisibleCount;
    picker = next;
  };
  return responsive;
}

export async function resumableTrail(runtime: NoesisClientPort, trailId: string): Promise<TrailState> {
  try {
    return await runtime.resumeTrail(trailId);
  } catch (error) {
    if (hasErrorCode(error, "not-found"))
      throw new Error(`Session ${trailId} not found. Run noesis --resume to pick one.`, { cause: error });
    throw error;
  }
}
