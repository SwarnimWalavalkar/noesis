import {
  matchesKey,
  type Component,
  type OverlayHandle,
  type TUI,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { NoesisClientPort, TriggerSummary, UnattendedState, UnreadResult } from "@noesis/protocol";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";

const REFRESH_MS = 2_000;

/** A time on the clock of the computer that shows it. */
const localTime = (iso: string): string =>
  new Date(iso).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
const oneLine = (text: string): string => safeTerminalText(text).replace(/\s+/gu, " ").trim();

const triggerStatus = ({ error, enabled }: TriggerSummary): string =>
  error !== undefined ? "error" : enabled ? "on" : "off";

const triggerStart = ({ schedule, webhook }: TriggerSummary): string =>
  schedule ? `${oneLine(schedule.words)} (${schedule.timezone})` : webhook ? `${webhook.scheme} webhook` : "";

/** Everything there is to say about one trigger, as `noesis triggers` prints it. */
export function describeTrigger(trigger: TriggerSummary): readonly string[] {
  const { error, webhook, project, session, nextRun, lastRun, skipped } = trigger;
  const start = triggerStart(trigger);
  const fact = (name: string, value: string | undefined): readonly string[] =>
    value === undefined ? [] : [`  ${name.padEnd(8)} ${oneLine(value)}`];
  return [
    `${trigger.name} · ${triggerStatus(trigger)}${start ? ` · ${start}` : ""}`,
    ...fact("error", error),
    ...fact(
      "webhook",
      webhook &&
        `${webhook.path} · secret ${webhook.secret} ${webhook.secretIsSet ? "is set" : "is not set"}`,
    ),
    ...fact("next", nextRun && localTime(nextRun)),
    ...fact(
      "last",
      lastRun &&
        [localTime(lastRun.at), lastRun.state, ...(lastRun.detail ? [lastRun.detail] : [])].join(" · "),
    ),
    ...fact("skipped", skipped && `${localTime(skipped.at)} · ${skipped.reason}`),
    ...fact("project", project),
    ...fact("session", session),
    ...fact("file", trigger.path),
  ];
}

const unreadInWords = ({ trigger, sessionTitle, outcome, preview }: UnreadResult): string => {
  const said = oneLine(preview);
  const session = oneLine(sessionTitle ?? "a session");
  if (outcome === "approval") return `${trigger ?? session} needs your decision: ${said}`;
  if (outcome === "message") return `${trigger ?? "another session"} wrote to “${session}”: ${said}`;
  return `${trigger ?? session}${outcome === "failed" ? " failed" : ""}: ${said}`;
};

/** The lines that stay above the composer while something needs the user's attention. */
export function unattendedNotices({ paused, unread }: UnattendedState): readonly string[] {
  const [newest] = unread;
  return [
    ...(paused ? [`Triggers are paused · /unpause to resume · ${oneLine(paused.reason)}`] : []),
    ...(newest
      ? [
          [
            ...(unread.length > 1 ? [`${String(unread.length)} unread`] : []),
            // The session of a trigger opens from its trigger, and any other one from the list of sessions.
            newest.trigger !== undefined && newest.outcome !== "message" ? "/triggers" : "/resume",
            unreadInWords(newest),
          ].join(" · "),
        ]
      : []),
  ];
}

/** The list of triggers. Resolves with the session the user chose to open, if any. */
export function createTuiTriggersOrchestration(input: {
  readonly runtime: Pick<
    NoesisClientPort,
    "listTriggers" | "setTriggerEnabled" | "pauseUnattended" | "resumeUnattended" | "followUnattended"
  >;
  readonly tui: TUI;
  readonly colorEnabled: boolean;
  readonly height: () => number;
}) {
  const { runtime, tui, colorEnabled } = input;
  let handle: OverlayHandle | undefined;
  let close: ((sessionId?: string) => void) | undefined;

  const open = async (): Promise<string | undefined> => {
    let triggers = await runtime.listTriggers();
    let paused: UnattendedState["paused"];
    let selectedName = triggers[0]?.name;
    let notice: string | undefined;
    const result = Promise.withResolvers<string | undefined>();
    const refresh = async (): Promise<void> => {
      triggers = await runtime.listTriggers();
      tui.requestRender();
    };
    const attempt = (work: () => Promise<void>): void => {
      notice = undefined;
      void work().catch((cause: unknown) => {
        notice = oneLine(cause instanceof Error ? cause.message : String(cause));
        tui.requestRender();
      });
    };
    const timer = setInterval(() => attempt(refresh), REFRESH_MS);
    timer.unref();
    const unfollow = runtime.followUnattended((state) => {
      paused = state.paused;
      attempt(refresh);
    });
    close = (sessionId) => {
      close = undefined;
      clearInterval(timer);
      unfollow();
      handle?.hide();
      handle = undefined;
      tui.requestRender();
      result.resolve(sessionId);
    };
    const selectedIndex = (): number =>
      Math.max(
        0,
        triggers.findIndex(({ name }) => name === selectedName),
      );
    const overlay: Component = {
      invalidate() {},
      handleInput(data) {
        const index = selectedIndex();
        const selected = triggers[index];
        if (matchesKey(data, "escape")) return close?.();
        if (matchesKey(data, "up")) selectedName = triggers[Math.max(0, index - 1)]?.name;
        else if (matchesKey(data, "down"))
          selectedName = triggers[Math.min(triggers.length - 1, index + 1)]?.name;
        else if (matchesKey(data, "enter")) {
          const sessionId = selected?.lastRun?.sessionId;
          if (sessionId !== undefined) return close?.(sessionId);
          notice = "It has not run yet, so it has no session.";
        } else if (data === "t" && selected)
          attempt(async () => {
            await runtime.setTriggerEnabled(selected.name, !selected.enabled);
            await refresh();
          });
        else if (data === "p")
          attempt(async () => {
            await (paused ? runtime.resumeUnattended() : runtime.pauseUnattended());
            await refresh();
          });
        else return;
        tui.requestRender();
      },
      render(width) {
        const dim = (text: string): string => styled(colorEnabled, ANSI.dim, text);
        const index = selectedIndex();
        const selected = triggers[index];
        // Wrapped, because the path is there to be copied.
        const detail = (selected ? describeTrigger(selected).slice(1) : []).flatMap((line) =>
          wrapTextWithAnsi(line, Math.max(1, width)),
        );
        const room = Math.max(1, Math.floor(input.height() * 0.9) - detail.length - 7);
        const first = Math.max(0, Math.min(index - Math.floor(room / 2), triggers.length - room));
        const rows = triggers.slice(first, first + room).map((trigger) => {
          const words = trigger.schedule?.words ?? triggerStart(trigger);
          const line = `${trigger === selected ? "›" : " "} ${trigger.name.padEnd(20)} ${triggerStatus(trigger).padEnd(6)} ${oneLine(words)}`;
          return trigger === selected ? styled(colorEnabled, ANSI.bold, line) : line;
        });
        return [
          `${styled(colorEnabled, `${ANSI.bold}${ANSI.cyan}`, "NOESIS")}  ${dim(`triggers · ${String(triggers.length)}`)}`,
          ...(paused
            ? [styled(colorEnabled, ANSI.yellow, `All of them are paused. ${oneLine(paused.reason)}`)]
            : []),
          ...(rows.length > 0
            ? rows
            : ["There are no triggers. Ask Noesis to do something on a schedule or when a webhook arrives."]),
          "",
          ...detail,
          ...(notice === undefined ? [] : [styled(colorEnabled, ANSI.yellow, notice)]),
          dim(
            `↑/↓ move · enter open its session · t turn on or off · p ${paused ? "resume" : "pause"} all · esc close`,
          ),
        ].map((line) => elideText(line, width));
      },
    };
    handle = tui.showOverlay(overlay, { anchor: "center", width: "92%", maxHeight: "90%", margin: 1 });
    handle.focus();
    return await result.promise;
  };
  return Object.freeze({
    open,
    ownsKeyboardFocus: () => Boolean(handle?.isFocused()),
    dispose: () => close?.(),
  });
}
