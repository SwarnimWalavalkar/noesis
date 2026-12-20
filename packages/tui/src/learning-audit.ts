import type { LearningAuditSnapshot, LearningPrimitive, NoesisClientPort } from "@noesis/protocol";
import { type Component, Input, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  type AuditFilter,
  canExpandEvidence,
  canExpandInputs,
  chipCounts,
  cycleDetailFocus,
  detailPaneLabel,
  type DetailFocus,
  detailDocument,
  emptyListMessage,
  filterChips,
  formatRelativeTime,
  headlineStats,
  interactableStops,
  isNoteworthy,
  isQuietFailure,
  isRoutine,
  joinColumns,
  listViewport,
  navigableRecords,
  nextGroupFilter,
  PAGE_STEP,
  paneRule,
  reflectionLine,
  previewDocument,
  relatedSectionIndex,
  safeScalar,
  sectionRevealLine,
  toggleAllActivity,
  WIDE_LAYOUT_MIN,
  wrapDocument,
} from "./learning-audit-view.ts";
import { normalizedWidth, overlayRow, overlayRule } from "./overlay-frame.ts";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";
import { describeTriggerRun } from "./triggers.ts";

type AuditScreen =
  | { readonly kind: "list" }
  | {
      readonly kind: "detail";
      readonly recordId: string;
      readonly back: AuditScreen;
      readonly raw: boolean;
    }
  | {
      readonly kind: "change";
      readonly gateRequestId: string;
      readonly input: Input;
      readonly back: Extract<AuditScreen, { readonly kind: "detail" }>;
    }
  /** What the last reflection reported, whole. */
  | { readonly kind: "report"; readonly lines: readonly string[] };

export interface LearningAuditOverlay extends Component {
  readonly dispose: () => void;
  readonly refresh: () => Promise<void>;
  readonly focusRecord: (recordId: string) => void;
}

export interface CreateLearningAuditOverlayOptions {
  readonly runtime: Pick<NoesisClientPort, "inspectLearningAudit" | "manageCapability"> &
    Partial<Pick<NoesisClientPort, "listTriggerRuns">>;
  readonly sessionId: string;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  readonly requestRender: () => void;
  readonly close: () => void;
  readonly focusRecordId?: string;
  readonly activeOnly?: boolean;
  readonly now?: () => Date;
}

export function createLearningAuditOverlay(options: CreateLearningAuditOverlayOptions): LearningAuditOverlay {
  let disposed = false;
  let generation = 0;
  let snapshot: LearningAuditSnapshot | undefined;
  let busy = "Loading the learning ledger…";
  let notice: string | undefined;
  let screen: AuditScreen = { kind: "list" };
  let filter: AuditFilter = "capabilities";
  let currentSessionOnly = false;
  let failedExpanded = false;
  let cursor = 0;
  let scroll = 0;
  let relationCursor = 0;
  let detailFocus: DetailFocus = "document";
  let evidenceExpanded = false;
  let inputsExpanded = false;
  let wideLayout = false;
  let pendingFocusId = options.focusRecordId;

  const now = (): Date => options.now?.() ?? new Date();

  const render = (): void => {
    if (!disposed) options.requestRender();
  };

  const scopedRecords = (): readonly LearningPrimitive[] => {
    const current = snapshot;
    return (
      current?.primitives.filter((record) => !currentSessionOnly || record.sessionId === current.sessionId) ??
      []
    );
  };

  const collapseFailures = (): boolean => filter === "noteworthy" || filter === "all";

  const filteredRecords = (shown: AuditFilter = filter): readonly LearningPrimitive[] => {
    const scoped = scopedRecords();
    if (shown === "noteworthy") return scoped.filter(isNoteworthy);
    if (shown === "all") return scoped;
    return scoped.filter(
      (record) =>
        record.group === shown &&
        !(options.activeOnly && shown === "capabilities" && record.capabilityState !== "active"),
    );
  };

  const failedCount = (): number =>
    collapseFailures() ? filteredRecords().filter(isQuietFailure).length : 0;

  const visibleRecords = (): readonly LearningPrimitive[] =>
    navigableRecords(filteredRecords(), collapseFailures() ? failedExpanded : true);

  const listOptions = (): {
    readonly grouped: boolean;
    readonly failedCount: number;
    readonly failedExpanded: boolean;
  } =>
    Object.freeze({
      grouped: filter === "noteworthy" || filter === "all",
      failedCount: failedCount(),
      failedExpanded: collapseFailures() ? failedExpanded : true,
    });

  const revealRecord = (record: LearningPrimitive): void => {
    if (currentSessionOnly && record.sessionId !== snapshot?.sessionId) currentSessionOnly = false;
    if (isQuietFailure(record) && collapseFailures()) failedExpanded = true;
    if (visibleRecords().some((candidate) => candidate.id === record.id)) return;
    filter = record.group;
    if (visibleRecords().some((candidate) => candidate.id === record.id)) return;
    filter = "all";
  };

  const openRecord = (recordId: string, back: AuditScreen): void => {
    const visibleIndex = visibleRecords().findIndex((record) => record.id === recordId);
    if (visibleIndex >= 0) cursor = visibleIndex;
    screen = { kind: "detail", recordId, back, raw: false };
    scroll = 0;
    relationCursor = 0;
    detailFocus = "document";
    evidenceExpanded = false;
    inputsExpanded = false;
    render();
  };

  const applyFocus = (recordId: string): boolean => {
    const record = snapshot?.primitives.find((candidate) => candidate.id === recordId);
    if (!record) return false;
    revealRecord(record);
    openRecord(recordId, { kind: "list" });
    return true;
  };

  const refresh = async (): Promise<void> => {
    const request = ++generation;
    busy = "Refreshing the learning ledger…";
    notice = undefined;
    render();
    try {
      const next = await options.runtime.inspectLearningAudit(options.sessionId);
      if (disposed || generation !== request) return;
      const isFirst = snapshot === undefined;
      snapshot = next;
      busy = "";
      // Without anything to show in the first view it opens on all that is recent.
      if (isFirst && !options.activeOnly)
        filter =
          (["capabilities", "noteworthy"] as const).find(
            (candidate) => filteredRecords(candidate).length > 0,
          ) ?? "all";
      cursor = Math.min(cursor, Math.max(0, visibleRecords().length - 1));
      if (pendingFocusId) {
        const focused = applyFocus(pendingFocusId);
        pendingFocusId = undefined;
        if (!focused) render();
      } else render();
    } catch (error) {
      if (disposed || generation !== request) return;
      busy = "";
      notice = error instanceof Error ? error.message : String(error);
      render();
    }
  };

  const openReport = async (listTriggerRuns: NoesisClientPort["listTriggerRuns"]): Promise<void> => {
    busy = "Reading the last reflection…";
    render();
    try {
      const last = (await listTriggerRuns("reflect")).find(({ state }) => state === "completed");
      if (disposed) return;
      if (last)
        screen = {
          kind: "report",
          lines: [...describeTriggerRun(last), ...(last.text === undefined ? ["  It changed nothing."] : [])],
        };
      else notice = "No reflection has completed yet. /reflect starts one.";
      scroll = 0;
    } catch (error) {
      notice = error instanceof Error ? error.message : String(error);
    }
    busy = "";
    render();
  };

  const handleReport = (data: string): void => {
    if (matchesKey(data, "escape")) {
      screen = { kind: "list" };
      scroll = 0;
    } else if (matchesKey(data, "up")) scroll -= 1;
    else if (matchesKey(data, "down")) scroll += 1;
    else if (matchesKey(data, "pageUp") || data === "b") scroll -= PAGE_STEP;
    else if (matchesKey(data, "pageDown") || data === " ") scroll += PAGE_STEP;
    else return;
    render();
  };

  const mutateCapability = async (
    intent: Parameters<NoesisClientPort["manageCapability"]>[0],
  ): Promise<void> => {
    busy = "Updating capability…";
    render();
    try {
      const result = await options.runtime.manageCapability(intent);
      await refresh();
      if (result.status === "stale") {
        notice = result.message;
        render();
      }
    } catch (error) {
      busy = "";
      notice = error instanceof Error ? error.message : String(error);
      render();
    }
  };

  const openGateChange = (
    gateRequestId: string,
    back: Extract<AuditScreen, { readonly kind: "detail" }>,
  ): void => {
    const input = new Input();
    input.focused = true;
    input.onEscape = () => {
      screen = back;
      render();
    };
    input.onSubmit = (value) => {
      const instruction = value.trim();
      if (!instruction) {
        notice = "Describe what should change before submitting.";
        render();
        return;
      }
      screen = back;
      void mutateCapability({ type: "change", gateRequestId, instruction });
    };
    screen = { kind: "change", gateRequestId, input, back };
    notice = undefined;
    render();
  };

  const moveList = (delta: number): void => {
    cursor = Math.max(0, Math.min(cursor + delta, Math.max(0, visibleRecords().length - 1)));
    render();
  };

  const detailRecord = (): LearningPrimitive | undefined => {
    if (screen.kind !== "detail") return undefined;
    const recordId = screen.recordId;
    return snapshot?.primitives.find((record) => record.id === recordId);
  };

  const revealDocumentLine = (
    document: readonly string[],
    line: number,
    paneRows: number,
    pin: "nearest" | "start" = "nearest",
  ): void => {
    const maxScroll = Math.max(0, document.length - paneRows);
    scroll = Math.min(scroll, maxScroll);
    if (line < 0) return;
    if (pin === "start") {
      scroll = Math.min(line, maxScroll);
      return;
    }
    if (line < scroll) scroll = line;
    if (line >= scroll + paneRows) scroll = Math.max(0, line - paneRows + 1);
  };

  const revealFocusedSection = (document: readonly string[], paneRows: number): void => {
    if (detailFocus === "evidence")
      revealDocumentLine(
        document,
        sectionRevealLine(document, "EVIDENCE CITED · ", evidenceExpanded),
        paneRows,
        evidenceExpanded ? "nearest" : "start",
      );
    else if (detailFocus === "inputs")
      revealDocumentLine(
        document,
        sectionRevealLine(document, "INPUTS CONSIDERED · ", inputsExpanded),
        paneRows,
        inputsExpanded ? "nearest" : "start",
      );
    else if (detailFocus === "related") {
      const relatedAt = relatedSectionIndex(document);
      if (relatedAt >= 0) revealDocumentLine(document, relatedAt + 1 + relationCursor, paneRows, "start");
    }
  };

  const moveRelated = (record: LearningPrimitive, delta: number): void => {
    if (record.relations.length === 0) return;
    detailFocus = "related";
    relationCursor = Math.max(0, Math.min(relationCursor + delta, record.relations.length - 1));
  };

  const handleList = (data: string): void => {
    if (matchesKey(data, "escape")) {
      options.close();
      return;
    }
    if (matchesKey(data, "up")) {
      moveList(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      moveList(1);
      return;
    }
    if (matchesKey(data, "pageUp")) {
      moveList(-PAGE_STEP);
      return;
    }
    if (matchesKey(data, "pageDown")) {
      moveList(PAGE_STEP);
      return;
    }
    if (data === "a") {
      filter = toggleAllActivity(filter);
      cursor = 0;
      render();
      return;
    }
    if (data === "f") {
      filter = nextGroupFilter(filter);
      cursor = 0;
      render();
      return;
    }
    if (data === "s") {
      currentSessionOnly = !currentSessionOnly;
      cursor = 0;
      render();
      return;
    }
    if (data === "x" && failedCount() > 0) {
      failedExpanded = !failedExpanded;
      cursor = Math.min(cursor, Math.max(0, visibleRecords().length - 1));
      render();
      return;
    }
    if (data === "r") {
      void refresh();
      return;
    }
    if (data === "l" && options.runtime.listTriggerRuns) {
      void openReport(options.runtime.listTriggerRuns);
      return;
    }
    if (!matchesKey(data, "enter") && !(wideLayout && matchesKey(data, "tab"))) return;
    const selected = visibleRecords()[cursor];
    if (!selected) return;
    openRecord(selected.id, screen);
    if (!matchesKey(data, "tab")) return;
    const first = interactableStops(selected)[0];
    if (!first) return;
    detailFocus = first;
    render();
  };

  const handleDetail = (data: string, detail: Extract<AuditScreen, { kind: "detail" }>): void => {
    const record = detailRecord();
    if (matchesKey(data, "escape")) {
      screen = detail.back;
      scroll = 0;
      detailFocus = "document";
      render();
      return;
    }
    if (record?.kind === "capability" && record.capabilityId && record.capabilityBindingRevision) {
      if (data === "p") {
        void mutateCapability({
          type: record.capabilityState === "paused" ? "resume" : "pause",
          capabilityId: record.capabilityId,
          expectedBindingRevision: record.capabilityBindingRevision,
        });
        return;
      }
      if (data === "m") {
        void mutateCapability({
          type: "set-activation-mode",
          capabilityId: record.capabilityId,
          mode: record.capabilityActivationMode === "always" ? "relevant" : "always",
          expectedBindingRevision: record.capabilityBindingRevision,
        });
        return;
      }
      if (data === "g") {
        const nextScope =
          record.capabilityScope === "global"
            ? "project"
            : record.capabilityScope === "project"
              ? "session"
              : "global";
        const sessionId = snapshot?.sessionId;
        if (!sessionId) return;
        void mutateCapability({
          type: "set-scope",
          capabilityId: record.capabilityId,
          ...(nextScope === "global" ? { scope: nextScope } : { scope: nextScope, sessionId }),
          expectedBindingRevision: record.capabilityBindingRevision,
        });
        return;
      }
    }
    if (
      record?.kind === "capability_revision" &&
      record.status === "superseded" &&
      record.capabilityId &&
      record.capabilityRevisionId &&
      record.capabilityBundleDigest &&
      record.capabilityBindingRevision &&
      data === "v"
    ) {
      void mutateCapability({
        type: "restore",
        capabilityId: record.capabilityId,
        target: {
          kind: "capability_revision",
          capabilityId: record.capabilityId,
          capabilityRevisionId: record.capabilityRevisionId,
          bundleDigest: record.capabilityBundleDigest,
        },
        expectedBindingRevision: record.capabilityBindingRevision,
      });
      return;
    }
    if (record?.kind === "capability_gate" && record.gateRequestId) {
      if (data === "y") {
        void mutateCapability({ type: "approve", gateRequestId: record.gateRequestId });
        return;
      }
      if (data === "n") {
        void mutateCapability({ type: "deny", gateRequestId: record.gateRequestId });
        return;
      }
      if (data === "c") {
        openGateChange(record.gateRequestId, detail);
        return;
      }
    }
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      if (record && !detail.raw)
        detailFocus = cycleDetailFocus(record, detailFocus, matchesKey(data, "shift+tab"));
      render();
      return;
    }
    if (data === " ") {
      screen = { ...detail, raw: !detail.raw };
      scroll = 0;
      detailFocus = "document";
      render();
      return;
    }
    if (data === "i" && record && canExpandInputs(record) && !detail.raw) {
      detailFocus = "inputs";
      inputsExpanded = !inputsExpanded;
      render();
      return;
    }
    if (matchesKey(data, "up")) {
      if (detailFocus === "related" && record) moveRelated(record, -1);
      else scroll = Math.max(0, scroll - 1);
    } else if (matchesKey(data, "down")) {
      if (detailFocus === "related" && record) moveRelated(record, 1);
      else scroll += 1;
    } else if (matchesKey(data, "pageUp")) scroll = Math.max(0, scroll - PAGE_STEP);
    else if (matchesKey(data, "pageDown")) scroll += PAGE_STEP;
    else if (matchesKey(data, "left") && record?.relations.length) moveRelated(record, -1);
    else if (matchesKey(data, "right") && record?.relations.length) moveRelated(record, 1);
    else if (matchesKey(data, "enter")) {
      if (detailFocus === "evidence" && record && canExpandEvidence(record) && !detail.raw) {
        evidenceExpanded = !evidenceExpanded;
        render();
        return;
      }
      if (detailFocus === "inputs" && record && canExpandInputs(record) && !detail.raw) {
        inputsExpanded = !inputsExpanded;
        render();
        return;
      }
      if (detailFocus !== "related") return;
      const target = record?.relations[relationCursor];
      if (target && snapshot?.primitives.some((candidate) => candidate.id === target.targetId)) {
        openRecord(target.targetId, detail);
        return;
      }
      notice = target ? "That related record is outside this view." : undefined;
    } else return;
    render();
  };

  // Navigation keys stay dim; keys that change a Capability are marked and warm so a decision
  // never looks like scrolling.
  const navHint = (text: string): string => styled(options.colorEnabled, ANSI.dim, text);
  const mutationHint = (text: string): string =>
    styled(options.colorEnabled, `${ANSI.bold}${ANSI.yellow}`, `✎ ${text}`);

  // The close key sits beside the primary keys so a narrow overlay truncates only secondary ones.
  const listHint = (): string => {
    const failed = failedCount() > 0 ? " · x failed" : "";
    return navHint(
      wideLayout
        ? `↑/↓ move · enter open · esc close · tab details · a all · f group · s session${failed} · l last reflection · r refresh · pgup/pgdn scroll`
        : `↑/↓ move · enter open · esc close · a all · f group · s session${failed} · l last reflection · r refresh · pgup/pgdn scroll`,
    );
  };

  const detailHint = (record: LearningPrimitive | undefined): string => {
    const management =
      record?.kind === "capability"
        ? "p pause/resume · m relevant/always · g scope"
        : record?.kind === "capability_revision" && record.status === "superseded"
          ? "v restore"
          : record?.kind === "capability_gate"
            ? "y approve · n deny · c change"
            : "";
    const managed = management ? ` ${mutationHint(management)}${navHint(" ·")}` : "";
    const stops = record ? interactableStops(record) : [];
    const navigation =
      detailFocus === "evidence"
        ? `↑/↓ pgup/pgdn · enter ${evidenceExpanded ? "hides" : "expands"} · tab next · space raw ·`
        : detailFocus === "inputs"
          ? `↑/↓ pgup/pgdn · enter ${inputsExpanded ? "hides" : "expands"} · tab next · space raw ·`
          : detailFocus === "related"
            ? "↑/↓ pgup/pgdn · enter open · tab next · space raw ·"
            : stops.length > 0
              ? "↑/↓ pgup/pgdn · tab next · space raw ·"
              : "↑/↓ pgup/pgdn · space raw ·";
    return `${navHint(navigation)}${managed} ${navHint("esc")}`;
  };

  const component: LearningAuditOverlay = {
    dispose() {
      disposed = true;
      generation += 1;
    },
    refresh,
    focusRecord(recordId) {
      if (snapshot) {
        if (!applyFocus(recordId)) pendingFocusId = recordId;
        return;
      }
      pendingFocusId = recordId;
    },
    invalidate() {},
    handleInput(data) {
      notice = undefined;
      if (busy) {
        if (matchesKey(data, "escape")) options.close();
        return;
      }
      if (screen.kind === "change") return screen.input.handleInput(data);
      if (screen.kind === "list") return handleList(data);
      if (screen.kind === "report") return handleReport(data);
      return handleDetail(data, screen);
    },
    render(outerWidth) {
      const width = Math.max(1, normalizedWidth(outerWidth) - 4);
      const height = Math.max(8, options.height() - 4);
      wideLayout = width >= WIDE_LAYOUT_MIN;
      const clock = now();
      const noticeRows = notice ? wrapTextWithAnsi(safeTerminalText(notice), width).slice(0, 3) : [];
      const bodyRows = Math.max(1, height - 6 - noticeRows.length);
      let body: readonly string[];
      if (busy) body = [styled(options.colorEnabled, ANSI.cyan, busy)];
      else if (!snapshot)
        body = [styled(options.colorEnabled, ANSI.red, "The learning ledger is unavailable.")];
      else if (screen.kind === "change")
        body = [
          styled(options.colorEnabled, ANSI.bold, "How should this Capability change?"),
          styled(
            options.colorEnabled,
            ANSI.dim,
            "Describe the correction in natural language. Noesis will author a new exact revision and keep it pending for review.",
          ),
          "",
          ...screen.input.render(width),
        ];
      else if (screen.kind === "report") {
        const text = screen.lines.flatMap((line) => (line ? wrapTextWithAnsi(line, width) : [""]));
        scroll = Math.max(0, Math.min(scroll, text.length - bodyRows));
        body = text.slice(scroll, scroll + bodyRows);
      } else {
        const records = visibleRecords();
        const scoped = scopedRecords();
        const routineCount = scoped.filter(isRoutine).length;
        const updated = formatRelativeTime(snapshot.generatedAt, clock);
        const stats = headlineStats(scoped, options.colorEnabled);
        const overview = wrapDocument(
          [
            ...(stats.length > 0 ? [stats] : []),
            filterChips(filter, options.colorEnabled, chipCounts(scoped)),
            styled(
              options.colorEnabled,
              ANSI.dim,
              elideText(reflectionLine(snapshot.reflection, clock), width),
            ),
            styled(
              options.colorEnabled,
              ANSI.dim,
              `${currentSessionOnly ? "current session" : "all sessions"}${options.activeOnly && filter === "capabilities" ? " · active only" : ""} · ${String(records.length)} visible${updated ? ` · updated ${updated}` : ""}`,
            ),
            "",
          ],
          width,
        );
        if (wideLayout) {
          const paneRows = Math.max(1, bodyRows - overview.length);
          const leftWidth = Math.min(52, Math.max(36, Math.floor(width * 0.38)));
          const rightWidth = Math.max(24, width - leftWidth - 3);
          const empty =
            options.activeOnly && filter === "capabilities" && records.length === 0
              ? "No active Capabilities. Press a to inspect all activity."
              : emptyListMessage(filter, records.length, scoped.length, routineCount, failedCount());
          const leftPrefix = [
            paneRule(
              filter === "capabilities" ? "capabilities" : "activity",
              screen.kind === "list",
              leftWidth,
              options.colorEnabled,
            ),
            ...((filter === "capabilities" || filter === "noteworthy") && routineCount > 0
              ? [
                  styled(
                    options.colorEnabled,
                    ANSI.dim,
                    `${String(routineCount)} routine hidden · a shows all`,
                  ),
                ]
              : []),
            "",
          ];
          const left = [
            ...leftPrefix,
            ...listViewport(
              records,
              cursor,
              leftWidth,
              Math.max(1, paneRows - leftPrefix.length),
              options.colorEnabled,
              clock,
              empty,
              listOptions(),
            ),
          ];
          const selected = screen.kind === "detail" ? detailRecord() : records[cursor];
          let right: readonly string[];
          if (!selected)
            right = [
              paneRule("details", false, rightWidth, options.colorEnabled),
              styled(options.colorEnabled, ANSI.dim, empty ?? "Select a record."),
            ];
          else {
            const focused = screen.kind === "detail";
            const document = wrapDocument(
              [
                paneRule(detailPaneLabel(selected), focused, rightWidth, options.colorEnabled),
                ...(focused && screen.kind === "detail"
                  ? detailDocument(
                      selected,
                      screen.raw,
                      relationCursor,
                      rightWidth,
                      options.colorEnabled,
                      clock,
                      detailFocus,
                      evidenceExpanded,
                      inputsExpanded,
                    )
                  : previewDocument(selected, rightWidth, options.colorEnabled, clock)),
              ],
              rightWidth,
            );
            const maxScroll = Math.max(0, document.length - paneRows);
            if (focused) {
              scroll = Math.min(scroll, maxScroll);
              revealFocusedSection(document, paneRows);
            }
            const start = focused ? scroll : 0;
            right = document.slice(start, start + paneRows);
          }
          body = [
            ...overview,
            ...joinColumns(left, right, leftWidth, rightWidth, paneRows, options.colorEnabled),
          ];
        } else if (screen.kind === "list") {
          const empty =
            options.activeOnly && filter === "capabilities" && records.length === 0
              ? "No active Capabilities. Press a to inspect all activity."
              : emptyListMessage(filter, records.length, scoped.length, routineCount, failedCount());
          body = [
            ...overview,
            ...((filter === "capabilities" || filter === "noteworthy") && routineCount > 0
              ? [
                  styled(
                    options.colorEnabled,
                    ANSI.dim,
                    `${String(routineCount)} routine hidden · a shows all`,
                  ),
                  "",
                ]
              : []),
            ...listViewport(
              records,
              cursor,
              width,
              Math.max(
                1,
                bodyRows -
                  overview.length -
                  (routineCount > 0 && (filter === "capabilities" || filter === "noteworthy") ? 2 : 0),
              ),
              options.colorEnabled,
              clock,
              empty,
              listOptions(),
            ),
          ];
        } else {
          const record = detailRecord();
          if (!record)
            body = [styled(options.colorEnabled, ANSI.red, "This learning record is unavailable.")];
          else {
            const document = wrapDocument(
              detailDocument(
                record,
                screen.raw,
                relationCursor,
                width,
                options.colorEnabled,
                clock,
                detailFocus,
                evidenceExpanded,
                inputsExpanded,
              ),
              width,
            );
            const maxScroll = Math.max(0, document.length - bodyRows);
            scroll = Math.min(scroll, maxScroll);
            revealFocusedSection(document, bodyRows);
            body = document.slice(scroll, scroll + bodyRows);
          }
        }
      }
      const subtitle =
        screen.kind === "list"
          ? "capabilities"
          : screen.kind === "change"
            ? "change capability"
            : screen.kind === "report"
              ? "last reflection"
              : safeScalar(detailRecord()?.kind ?? "record").replaceAll("_", " ");
      const hint =
        screen.kind === "list"
          ? listHint()
          : screen.kind === "change"
            ? `${mutationHint("enter submit")}${navHint(" · esc back")}`
            : screen.kind === "report"
              ? navHint("↑/↓ space/b scroll · esc back")
              : detailHint(detailRecord());
      return [
        overlayRule(outerWidth, options.colorEnabled, "╭", "╮"),
        overlayRow(
          `${styled(options.colorEnabled, `${ANSI.bold}${ANSI.magenta}`, "✦ LEARNING")}${styled(options.colorEnabled, ANSI.dim, ` · ${subtitle}`)}`,
          outerWidth,
          options.colorEnabled,
        ),
        ...noticeRows.map((line) =>
          overlayRow(styled(options.colorEnabled, ANSI.yellow, line), outerWidth, options.colorEnabled),
        ),
        ...body.slice(0, bodyRows).map((line) => overlayRow(line, outerWidth, options.colorEnabled)),
        overlayRow(hint, outerWidth, options.colorEnabled),
        overlayRule(outerWidth, options.colorEnabled, "╰", "╯"),
      ];
    },
  };

  void refresh();
  return component;
}
