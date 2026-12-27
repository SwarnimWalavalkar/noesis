import {
  Input,
  matchesKey,
  type Component,
  type OverlayHandle,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  type IntegrationChange,
  type IntegrationList,
  type IntegrationSetting,
  type IntegrationSettingValue,
  type IntegrationSummary,
  type NoesisClientPort,
  parseIntegrationSetting,
} from "@noesis/protocol";
import { mcpStatusColor, mcpStatusGlyph } from "./mcp-manager-model.ts";
import { pad } from "./overlay-frame.ts";
import { around, createPanelFrame, type PanelLayout } from "./panel-frame.ts";
import { errorMessage } from "./retry.ts";
import { ANSI, elideText } from "./theme.ts";
import { oneLine } from "./triggers.ts";

const REFRESH_MS = 2_000;

const valueInWords = ({ value }: IntegrationSetting): string => {
  if (value === null || value === "") return "not set";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "string" || typeof value === "number") return oneLine(String(value));
  return value.length === 0 ? "none" : value.map(oneLine).join(", ");
};

/** One line that can be selected: an installed integration, or one that comes with Noesis. */
type Entry =
  | { readonly key: string; readonly installed: IntegrationSummary; readonly waits: boolean }
  | { readonly key: string; readonly available: IntegrationList["available"][number] };

const entriesOf = ({ installed, available, project }: IntegrationList): readonly Entry[] => [
  ...["global", "project"].flatMap((scope) =>
    installed
      .filter((integration) => integration.scope === scope)
      .map((integration) => ({
        key: integration.directory,
        installed: integration,
        waits: scope === "project" && !project.trusted,
      })),
  ),
  ...available.map((offered) => ({ key: `available:${offered.name}`, available: offered })),
];

const plural = (count: number, noun: string): string => `${String(count)} ${noun}${count === 1 ? "" : "s"}`;

type ServerStatus = IntegrationSummary["servers"][number]["status"];
const STATUS_IN_WORDS: Readonly<Record<ServerStatus, string>> = Object.freeze({
  connected: "connected",
  connecting: "connecting",
  auth_required: "needs you to sign in",
  failed: "failed",
  disabled: "off",
  waiting: "connects with your next message",
  overridden: "not used, another server has its name",
});
const glyphOf = (status: ServerStatus): string =>
  mcpStatusGlyph(status === "waiting" ? "connecting" : status);
const colorOf = (status: ServerStatus): string =>
  mcpStatusColor(status === "waiting" ? "connecting" : status);
/** The status that says most about an integration comes first. */
const STATUS_ORDER = [
  "failed",
  "auth_required",
  "connecting",
  "waiting",
  "connected",
  "overridden",
  "disabled",
] as const satisfies readonly ServerStatus[];

/** How an integration does, in the few words that fit into its row. */
function stateOf(integration: IntegrationSummary, waits: boolean) {
  if (waits) return { glyph: "○", color: ANSI.dim, words: "off until you trust the project" };
  if (!integration.enabled) return { glyph: "○", color: ANSI.dim, words: "off" };
  if (integration.problem !== null)
    return { glyph: "×", color: ANSI.red, words: oneLine(integration.problem) };
  const status = STATUS_ORDER.find((candidate) =>
    integration.servers.some((server) => server.status === candidate),
  );
  if (status === undefined) return { glyph: "●", color: ANSI.green, words: "on" };
  const tools = integration.servers.reduce((sum, server) => sum + server.tools, 0);
  return {
    glyph: glyphOf(status),
    color: colorOf(status),
    words: status === "connected" ? `connected · ${plural(tools, "tool")}` : STATUS_IN_WORDS[status],
  };
}

export interface IntegrationsPanel {
  readonly list: IntegrationList;
  readonly selectedKey: string | undefined;
  /** What the last lines say above the keys. */
  readonly notes: readonly string[];
  readonly confirming: boolean;
  /** The setting that is selected, while the settings are on the screen in place of the details. */
  readonly settingIndex?: number | undefined;
  /** Whether the last line takes what the user types. */
  readonly editing?: boolean;
  /** Keeps the panel from shrinking while the selection moves. */
  readonly rows?: number;
}

export function renderIntegrationsPanel(
  { list, selectedKey, notes, confirming, settingIndex, editing = false, ...panel }: IntegrationsPanel,
  layout: PanelLayout,
): readonly string[] {
  const frame = createPanelFrame(layout);
  const { inner, paint, dim, wrapped, field } = frame;
  const { project } = list;
  const entries = entriesOf(list);
  const selected = entries.find(({ key }) => key === selectedKey) ?? entries[0];
  const nameOf = (entry: Entry): string =>
    oneLine("installed" in entry ? entry.installed.name : entry.available.name);
  const nameWidth = Math.min(
    Math.max(8, Math.floor(inner / 3)),
    Math.max(0, ...entries.map((entry) => visibleWidth(nameOf(entry)))),
  );
  const row = (entry: Entry): string => {
    const isSelected = entry === selected;
    const state =
      "installed" in entry
        ? stateOf(entry.installed, entry.waits)
        : { glyph: "+", color: ANSI.dim, words: oneLine(entry.available.description) };
    const name = pad(elideText(nameOf(entry), nameWidth), nameWidth);
    const words = elideText(state.words, Math.max(0, inner - nameWidth - 6));
    return `${isSelected ? paint(`${ANSI.bold}${ANSI.cyan}`, "›") : " "} ${paint(state.color, state.glyph)} ${isSelected ? paint(ANSI.bold, name) : name}  ${paint(state.color === ANSI.green ? "" : state.color, words)}`;
  };
  const section = (title: string, of: readonly Entry[], empty: string) => [
    { line: dim(title), key: undefined },
    ...(of.length === 0 ? [{ line: dim(`    ${empty}`), key: undefined }] : []),
    ...of.map((entry) => ({ line: row(entry), key: entry.key })),
  ];
  const inScope = (scope: string): readonly Entry[] =>
    entries.filter((entry) => "installed" in entry && entry.installed.scope === scope);
  const offered = entries.filter((entry) => "available" in entry);
  const rows = [
    ...section("Global, in every project", inScope("global"), "none installed"),
    ...section(
      elideText(`Project, only in ${oneLine(project.directory)}`, inner),
      inScope("project"),
      "none",
    ),
    ...(offered.length === 0 ? [] : section("Comes with Noesis, not installed", offered, "")),
  ];

  const details = (integration: IntegrationSummary, waits: boolean): readonly string[] => [
    ...(waits
      ? field(
          "trust",
          "Nothing in it is used until you trust this project. Start Noesis here with --trust-workspace.",
          2,
        )
      : []),
    ...(integration.problem === null
      ? []
      : field("problem", paint(ANSI.red, oneLine(integration.problem)), 3)),
    ...field("about", oneLine(integration.description), 2),
    ...integration.servers.flatMap(({ name, runs, status, tools, lastError }) => [
      ...field(
        "server",
        [
          oneLine(name),
          `${paint(colorOf(status), STATUS_IN_WORDS[status])}${status === "connected" ? `, ${plural(tools, "tool")}` : ""}`,
          dim(oneLine(runs)),
        ].join(" · "),
        2,
      ),
      ...(lastError === null || waits || status === "auth_required" ? [] : field("", oneLine(lastError), 2)),
      ...(status === "auth_required" ? field("", "Sign in with /mcp, or ask Noesis to do it.") : []),
    ]),
    ...(integration.skills.length === 0
      ? []
      : field("skills", integration.skills.map(oneLine).join(", "), 2)),
    ...(integration.programs.length === 0
      ? []
      : field("programs", integration.programs.map(oneLine).join(", "), 2)),
    ...integration.settings.flatMap((setting, index) =>
      field(index === 0 ? "settings" : "", `${oneLine(setting.key)}: ${valueInWords(setting)}`, 2),
    ),
    ...field("folder", oneLine(integration.directory), 2),
  ];
  const settingRows = ({ settings }: IntegrationSummary, chosen: number): readonly string[] =>
    settings.flatMap((setting, index) => {
      const isSelected = index === chosen;
      const key = oneLine(setting.key);
      const value = `${valueInWords(setting)}${setting.isSet || setting.value === null ? "" : " (default)"}`;
      return [
        `${isSelected ? paint(`${ANSI.bold}${ANSI.cyan}`, "›") : " "} ${isSelected ? paint(ANSI.bold, key) : key}: ${elideText(value, Math.max(4, inner - visibleWidth(key) - 4))}`,
        ...(isSelected
          ? wrapped(oneLine(setting.description), inner - 4, 4).map((line) => `    ${dim(line)}`)
          : []),
      ];
    });
  const detail =
    selected === undefined
      ? []
      : "installed" in selected
        ? settingIndex === undefined
          ? details(selected.installed, selected.waits)
          : settingRows(selected.installed, settingIndex)
        : [
            ...field("about", oneLine(selected.available.description), 3),
            ...field("install", "Adds its skills and connects its servers, in every project.", 2),
          ];

  const on = list.installed.filter(
    ({ enabled, scope }) => enabled && (scope === "global" || project.trusted),
  ).length;
  const header = [
    paint(`${ANSI.bold}${ANSI.cyan}`, "Integrations"),
    `${String(on)} on`,
    `${String(list.installed.length - on)} off`,
  ].join(dim(" · "));
  const keys = frame.hints(
    editing
      ? ["enter save", "empty goes back to the default", "esc cancel"]
      : settingIndex !== undefined
        ? [
            "↑/↓ move",
            "enter change",
            ...(selected && "installed" in selected && selected.installed.settings[settingIndex]?.isSet
              ? ["d default"]
              : []),
            "esc back",
          ]
        : confirming
          ? ["y remove", "any other key keeps it"]
          : [
              ...(selected ? ["↑/↓ move"] : []),
              ...(selected && "available" in selected ? ["enter install"] : []),
              ...(selected && "installed" in selected && !selected.waits
                ? [
                    `space turn ${selected.installed.enabled ? "off" : "on"}`,
                    ...(selected.installed.settings.length === 0 ? [] : ["s settings"]),
                    ...(selected.installed.scope === "project" ? [] : ["x remove"]),
                  ]
                : []),
              "esc close",
            ],
  );
  // Both borders and the three rules, with the header.
  const fixed = 6 + notes.length + keys.length;
  const body = Math.max(4, frame.limit - fixed);
  const shownDetail = around(detail, settingIndex ?? 0, Math.max(1, body - Math.min(rows.length, 5)));
  const position = Math.max(
    0,
    rows.findIndex(({ key }) => key !== undefined && key === selected?.key),
  );
  const listed = around(rows, position, Math.max(1, body - shownDetail.length)).map(({ line }) => line);
  const taken = fixed + listed.length + shownDetail.length;
  const spare = Array.from({ length: Math.max(0, Math.min(frame.limit, panel.rows ?? 0) - taken) }, () => "");
  return frame.draw([
    [header],
    listed,
    [...shownDetail, ...spare],
    [...notes.flatMap((note) => wrapped(note, inner, 3)), ...keys],
  ]);
}

/** The panel that shows the integrations, turns them on and off, and installs those that come with Noesis. */
export function createTuiIntegrationsOrchestration(input: {
  readonly runtime: Pick<NoesisClientPort, "listIntegrations" | "changeIntegration">;
  readonly tui: TUI;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  /** A change connects or closes servers, so it waits until Noesis does not use them in this session. */
  readonly mutationsEnabled: () => boolean;
}) {
  const { runtime, tui, colorEnabled } = input;
  let handle: OverlayHandle | undefined;
  let close: (() => void) | undefined;
  let openings = 0;

  const open = async (sessionId: string): Promise<void> => {
    close?.();
    openings += 1;
    const opening = openings;
    let list = await runtime.listIntegrations(sessionId);
    // It was opened again or disposed of meanwhile.
    if (opening !== openings) return;
    let selectedKey = entriesOf(list)[0]?.key;
    let note: { readonly text: string; readonly tone: "info" | "attention" } | undefined;
    let confirming = false;
    let settingIndex: number | undefined;
    let editor: { readonly label: string; readonly field: Input } | undefined;
    let busy = false;
    let reading = false;
    let rows = 0;
    let isOpen = true;
    const complain = (cause: unknown): void => {
      note = { text: oneLine(errorMessage(cause)), tone: "attention" };
    };
    const read = async (): Promise<void> => {
      const position = entriesOf(list).findIndex(({ key }) => key === selectedKey);
      list = await runtime.listIntegrations(sessionId);
      const entries = entriesOf(list);
      if (entries.some(({ key }) => key === selectedKey)) return;
      settingIndex = undefined;
      editor = undefined;
      if (confirming) {
        confirming = false;
        note = undefined;
      }
      selectedKey = entries[Math.min(Math.max(0, position), entries.length - 1)]?.key;
    };
    const refresh = async (): Promise<void> => {
      if (busy || reading) return;
      reading = true;
      try {
        await read();
      } catch (cause) {
        complain(cause);
      } finally {
        reading = false;
        if (isOpen) tui.requestRender();
      }
    };
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    timer.unref();
    const change = async (doing: string, wanted: IntegrationChange): Promise<void> => {
      if (busy) return;
      if (!input.mutationsEnabled()) {
        note = { text: "Noesis is working in this session. Change this when it is done.", tone: "attention" };
        return;
      }
      busy = true;
      note = { text: doing, tone: "info" };
      try {
        const { message } = await runtime.changeIntegration(sessionId, wanted);
        note = { text: message, tone: "info" };
        await read();
        if (wanted.type === "install")
          selectedKey =
            list.installed.find(({ name, scope }) => name === wanted.name && scope === "global")?.directory ??
            selectedKey;
      } catch (cause) {
        complain(cause);
      } finally {
        busy = false;
        if (isOpen) tui.requestRender();
      }
    };
    close = () => {
      close = undefined;
      isOpen = false;
      clearInterval(timer);
      handle?.hide();
      handle = undefined;
      tui.requestRender();
    };
    const save = (
      { directory }: IntegrationSummary,
      { key }: IntegrationSetting,
      value: IntegrationSettingValue | null,
    ): void => void change(`Changing ${key}…`, { type: "configure", directory, settings: { [key]: value } });
    const edit = (integration: IntegrationSummary, setting: IntegrationSetting): void => {
      const { key, type, value } = setting;
      if (type === "boolean") return save(integration, setting, value !== true);
      const field = new Input();
      field.setValue(value === null ? "" : typeof value === "object" ? value.join(", ") : String(value));
      // To the end of what is there, so that typing goes on from it.
      field.handleInput("\u0005");
      field.focused = true;
      field.onEscape = () => {
        editor = undefined;
      };
      field.onSubmit = (text) => {
        editor = undefined;
        try {
          save(integration, setting, text.trim().length === 0 ? null : parseIntegrationSetting(type, text));
        } catch (cause) {
          complain(cause);
        }
      };
      note = undefined;
      editor = { label: type === "string[]" ? `${key}, separated by commas` : key, field };
    };
    const handleSettings = (data: string, integration: IntegrationSummary, index: number): void => {
      const { settings } = integration;
      const setting = settings[index];
      if (matchesKey(data, "escape")) settingIndex = undefined;
      else if (matchesKey(data, "up")) settingIndex = Math.max(0, index - 1);
      else if (matchesKey(data, "down")) settingIndex = Math.min(settings.length - 1, index + 1);
      else if (!setting || busy) return;
      else if (matchesKey(data, "enter") || matchesKey(data, "space")) edit(integration, setting);
      else if (data === "d" && setting.isSet) save(integration, setting, null);
    };
    const handleKey = (data: string): void => {
      if (editor) return editor.field.handleInput(data);
      const entries = entriesOf(list);
      const index = entries.findIndex(({ key }) => key === selectedKey);
      const selected = entries[index];
      if (confirming) {
        confirming = false;
        note = undefined;
        if (data === "y" && selected && "installed" in selected)
          void change(`Removing ${selected.installed.name}…`, {
            type: "remove",
            directory: selected.installed.directory,
          });
        return;
      }
      if (settingIndex !== undefined && selected && "installed" in selected)
        return handleSettings(data, selected.installed, settingIndex);
      if (matchesKey(data, "escape")) return close?.();
      if (matchesKey(data, "up") || matchesKey(data, "down")) {
        if (!busy) note = undefined;
        const next = index + (matchesKey(data, "up") ? -1 : 1);
        selectedKey = entries[Math.max(0, Math.min(entries.length - 1, next))]?.key;
        return;
      }
      if (!selected || busy) return;
      if ("available" in selected) {
        if (matchesKey(data, "enter") || data === "i")
          void change(`Installing ${selected.available.name}…`, {
            type: "install",
            name: selected.available.name,
          });
        return;
      }
      const { name, directory, enabled, scope, settings } = selected.installed;
      if (matchesKey(data, "space")) {
        if (selected.waits)
          note = {
            text: "Trust this project first: start Noesis here with --trust-workspace.",
            tone: "attention",
          };
        else
          void change(`Turning ${name} ${enabled ? "off" : "on"}…`, {
            type: "configure",
            directory,
            enabled: !enabled,
          });
      } else if (data === "s" && !selected.waits && settings.length > 0) {
        note = undefined;
        settingIndex = 0;
      } else if (data === "x" && !selected.waits) {
        if (scope === "project")
          note = {
            text: `It belongs to the project's files. Delete ${directory} to remove it.`,
            tone: "info",
          };
        else {
          confirming = true;
          note = {
            text: `Delete ${name} with its settings and your changes to its files, and forget how it was signed in? Turn it off instead to keep them.`,
            tone: "attention",
          };
        }
      }
    };
    const overlay: Component = {
      invalidate() {},
      handleInput(data) {
        handleKey(data);
        tui.requestRender();
      },
      render(width) {
        const { inner } = createPanelFrame({ width, height: input.height(), colorEnabled });
        const lines = renderIntegrationsPanel(
          {
            list,
            selectedKey,
            confirming,
            settingIndex,
            editing: editor !== undefined,
            notes: editor
              ? [
                  `${editor.label} ${editor.field.render(Math.max(8, inner - editor.label.length - 1)).join("")}`,
                ]
              : note
                ? [
                    note.tone === "attention" && colorEnabled
                      ? `${ANSI.yellow}${oneLine(note.text)}${ANSI.reset}`
                      : oneLine(note.text),
                  ]
                : [],
            rows,
          },
          { width, height: input.height(), colorEnabled },
        );
        rows = lines.length;
        return [...lines];
      },
    };
    // As wide as the terminal, so that no transcript stays visible beside the frame.
    handle = tui.showOverlay(overlay, { anchor: "center", width: "100%", margin: 0 });
    handle.focus();
  };
  return Object.freeze({
    open,
    ownsKeyboardFocus: () => Boolean(handle?.isFocused()),
    dispose: () => {
      openings += 1;
      close?.();
    },
  });
}
