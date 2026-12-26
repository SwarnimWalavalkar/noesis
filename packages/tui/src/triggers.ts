import type { TriggerSummary, UnattendedState, UnreadResult } from "@noesis/protocol";
import { safeTerminalText } from "./theme.ts";

/** A time on the clock of the computer that shows it. */
export const localTime = (iso: string): string =>
  new Date(iso).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
export const oneLine = (text: string): string => safeTerminalText(text).replace(/\s+/gu, " ").trim();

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

/** One line above the composer. Only what needs the user warns. */
export interface UnattendedNotice {
  readonly tone: "attention" | "info";
  readonly text: string;
}

/** Whether `/triggers` shows it. Everything else is found from the list of sessions. */
const isTriggerResult = ({ trigger, outcome }: UnreadResult): boolean =>
  trigger !== undefined && outcome !== "message";

const unreadNotice = (
  tone: UnattendedNotice["tone"],
  unread: readonly UnreadResult[],
  count: string | undefined,
): readonly UnattendedNotice[] => {
  const [newest] = unread;
  if (!newest) return [];
  const where = isTriggerResult(newest) ? "/triggers" : "/resume";
  return [{ tone, text: [...(count ? [count] : []), where, unreadInWords(newest)].join(" · ") }];
};

/** The lines that stay above the composer while something waits for the user or is new. */
export function unattendedNotices({ paused, unread }: UnattendedState): readonly UnattendedNotice[] {
  const urgent = unread.filter(({ outcome }) => outcome === "failed" || outcome === "approval");
  const calm = unread.filter((result) => !urgent.includes(result));
  const count = calm.length;
  return [
    ...(paused
      ? [
          {
            tone: "attention" as const,
            text: `Triggers are paused · /unpause to resume · ${oneLine(paused.reason)}`,
          },
        ]
      : []),
    ...unreadNotice("attention", urgent, urgent.length > 1 ? `${String(urgent.length)} unread` : undefined),
    ...unreadNotice(
      "info",
      calm,
      calm.every(isTriggerResult)
        ? `${String(count)} new trigger ${count === 1 ? "result" : "results"}`
        : count > 1
          ? `${String(count)} unread`
          : undefined,
    ),
  ];
}
