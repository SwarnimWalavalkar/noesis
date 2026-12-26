import type {
  ActionApprovalRequest,
  ClientRequest,
  TriggerCheckStep,
  TriggerRun,
  TriggerSummary,
  UnattendedState,
  UnreadResult,
} from "@noesis/protocol";
import { safeTerminalText } from "./theme.ts";

/** A time on the clock of the computer that shows it. */
export const localTime = (iso: string): string =>
  new Date(iso).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
export const oneLine = (text: string): string => safeTerminalText(text).replace(/\s+/gu, " ").trim();

const UNITS = [
  ["d", "day", 24 * 60 * 60],
  ["h", "hour", 60 * 60],
  ["m", "minute", 60],
  ["s", "second", 1],
] as const;
/** A length of time in its largest unit that leaves at least two of it, or one of the smallest. */
function largestUnit(milliseconds: number): readonly [(typeof UNITS)[number], number] {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const unit = UNITS.find(([letter, , size]) => seconds >= (letter === "d" ? 2 : 1) * size) ?? UNITS[3];
  return [unit, Math.round(seconds / unit[2])];
}
export function distance(milliseconds: number): string {
  const [[letter], count] = largestUnit(milliseconds);
  return `${String(count)}${letter}`;
}
export function durationInWords(milliseconds: number): string {
  if (milliseconds < 1000) return "less than a second";
  const [[, word], count] = largestUnit(milliseconds);
  return `${String(count)} ${word}${count === 1 ? "" : "s"}`;
}
export const since = (iso: string, now: number): string => `${distance(now - Date.parse(iso))} ago`;

const triggerStatus = ({ error, enabled, once }: TriggerSummary): string =>
  error !== undefined ? "error" : once?.done ? "done" : enabled ? "on" : "off";

/** How a webhook that runs once says so, after what it is. */
export const onceInWords = (once: TriggerSummary["once"]): string =>
  once === undefined ? "" : once.at === undefined ? ", once" : `, once, or at ${localTime(once.at)}`;
/** The session a trigger wakes, by its title when it is still there. */
export const wakesInWords = ({ sessionId, title }: NonNullable<TriggerSummary["wakes"]>): string =>
  title === undefined
    ? `${sessionId}, which is gone, so a run gets a new session`
    : `“${oneLine(title)}” (${sessionId})`;

const triggerStart = ({ schedule, once, webhook }: TriggerSummary): string =>
  schedule
    ? `${oneLine(schedule.words)} (${schedule.timezone})`
    : webhook
      ? `${webhook.scheme} webhook${onceInWords(once)}`
      : once?.at !== undefined
        ? `once at ${localTime(once.at)}`
        : "";

const REFUSALS = {
  signature: "wrong signature",
  timestamp: "its time is missing or more than five minutes off",
  id: "no usable delivery id",
  size: "the body is too large",
  secrets: "the server could not read its secrets, so it answered 503",
} as const satisfies Record<NonNullable<TriggerSummary["refused"]>["reason"], string>;

/** The last request to a webhook that was not taken, so that its sender can be set right. */
export const refusalInWords = (
  { at, reason, count }: NonNullable<TriggerSummary["refused"]>,
  now: number,
): string => `${since(at, now)}, ${REFUSALS[reason]}${count > 1 ? ` (${String(count)} times)` : ""}`;

const NOTIFY = {
  always: "after every run that has something to say",
  failures: "only when a run fails or waits for you",
  never: "never",
} as const;
export const notifyInWords = ({ notify }: Pick<TriggerSummary, "notify">): string =>
  NOTIFY[notify ?? "always"];

export const MAKES_UP_FOR_MISSED = "runs once for the times it missed";
export const REFUSES_FLAGGED = "an action that needs you is refused, and the run goes on";

/** Everything there is to say about one trigger, as `noesis triggers` prints it. */
export function describeTrigger(trigger: TriggerSummary, now = Date.now()): readonly string[] {
  const { error, webhook, project, session, wakes, nextRun, lastRun, skipped, refused, deleted } = trigger;
  const start = triggerStart(trigger);
  const fact = (name: string, value: string | undefined): readonly string[] =>
    value === undefined ? [] : [`  ${name.padEnd(8)} ${oneLine(value)}`];
  return [
    [
      trigger.name,
      deleted ? "deleted" : triggerStatus(trigger),
      ...(start ? [start] : []),
      ...(trigger.builtIn ? ["built in"] : []),
    ].join(" · "),
    ...fact("about", trigger.description),
    ...fact("error", error),
    ...fact(
      "webhook",
      webhook &&
        `${webhook.path} · secret ${webhook.secret} ${webhook.secretIsSet ? "is set" : "is not set"}`,
    ),
    ...fact("refused", refused && `last ${refusalInWords(refused, now)}`),
    ...fact("next", nextRun && localTime(nextRun)),
    ...fact(
      "last",
      lastRun &&
        [localTime(lastRun.at), lastRun.state, ...(lastRun.detail ? [lastRun.detail] : [])].join(" · "),
    ),
    ...fact("skipped", skipped && `${localTime(skipped.at)} · ${skipped.reason}`),
    ...fact("alerts", trigger.notify && notifyInWords(trigger)),
    ...fact("missed", trigger.makesUpForMissed && MAKES_UP_FOR_MISSED),
    ...fact("flagged", trigger.refusesFlagged && REFUSES_FLAGGED),
    ...fact("project", project),
    ...fact("session", session),
    ...fact("wakes", wakes && wakesInWords(wakes)),
    ...(deleted ? [] : fact("file", trigger.path)),
  ];
}

const STARTED_BY = {
  schedule: "on schedule",
  webhook: "webhook delivery",
  user: "started by hand",
} as const satisfies Record<TriggerRun["startedBy"], string>;
export const startedByInWords = ({ startedBy }: TriggerRun): string => STARTED_BY[startedBy];
export const runStateInWords = ({ state }: TriggerRun): string =>
  state === "approval" ? "waits for your approval" : state === "queued" ? "waiting" : state;

/** How long a run took, or goes on for. Undefined for one that never began. */
export function runDuration(
  { state, at, startedAt, finishedAt }: TriggerRun,
  now: number,
): number | undefined {
  if (state === "queued" || state === "skipped") return undefined;
  const end = finishedAt ?? (state === "running" || state === "approval" ? undefined : startedAt);
  if (end === undefined && state !== "running" && state !== "approval") return undefined;
  return (end === undefined ? now : Date.parse(end)) - Date.parse(startedAt ?? at);
}

/** One run with its whole text, as `noesis triggers runs` prints it. */
export function describeTriggerRun(run: TriggerRun, now = Date.now()): readonly string[] {
  const took = runDuration(run, now);
  return [
    [
      `${localTime(run.at)} (${since(run.at, now)})`,
      startedByInWords(run),
      runStateInWords(run),
      ...(took === undefined ? [] : [`took ${durationInWords(took)}`]),
    ].join(" · "),
    ...(run.text === undefined ? [] : safeTerminalText(run.text).split("\n")).map((line) =>
      line ? `  ${line}` : "",
    ),
  ];
}

/** One line for each step of a check, with what puts right the one that failed. */
export const describeCheck = (steps: readonly TriggerCheckStep[]): readonly string[] =>
  steps.flatMap(({ ok, text, fix }) => [
    `${ok ? "✓" : "✗"} ${oneLine(text)}`,
    ...(fix === undefined ? [] : [`  To fix it: ${oneLine(fix)}`]),
  ]);

const unreadInWords = ({ trigger, sessionTitle, outcome, preview }: UnreadResult): string => {
  const said = oneLine(preview);
  const session = oneLine(sessionTitle ?? "a session");
  if (outcome === "message") return `${trigger ?? "another session"} wrote to “${session}”: ${said}`;
  return `${trigger ?? session}${outcome === "failed" ? " failed" : ""}: ${said}`;
};

/** One line above the composer. Only what needs the user warns. */
export interface UnattendedNotice {
  readonly tone: "attention" | "info";
  readonly text: string;
}

/**
 * The lines that stay above the composer while something waits for the user or is new: whether triggers
 * are paused, and at most one for what is unread. `approvals` are the sessions with an action that
 * waits, which have a line of their own.
 */
export function unattendedNotices(
  { paused, unread }: UnattendedState,
  approvals: ReadonlySet<string | undefined> = new Set(),
): readonly UnattendedNotice[] {
  const shown = unread.filter(
    ({ outcome, sessionId }) => outcome !== "approval" || !approvals.has(sessionId),
  );
  const urgent = shown.find(({ outcome }) => outcome === "failed" || outcome === "approval");
  const newest = urgent ?? shown[0];
  const isResult = ({ trigger, outcome }: UnreadResult): boolean =>
    trigger !== undefined && outcome !== "message";
  const count = shown.length;
  const counted = shown.every(isResult)
    ? `${String(count)} new trigger ${count === 1 ? "result" : "results"}`
    : `${String(count)} unread`;
  return [
    ...(paused
      ? [
          {
            tone: "attention" as const,
            text: `Triggers are paused · /unpause to resume · ${oneLine(paused.reason)}`,
          },
        ]
      : []),
    ...(newest
      ? [
          {
            tone: urgent ? ("attention" as const) : ("info" as const),
            text: [
              ...(count === 1 && (urgent || !isResult(newest)) ? [] : [counted]),
              isResult(newest) ? "/triggers" : "/resume",
              unreadInWords(newest),
            ].join(" · "),
          },
        ]
      : []),
  ];
}

/** What to call the session a request came from, with the trigger whose work it is. */
export function requestSession(
  request: Pick<ClientRequest, "sessionId" | "sessionTitle" | "trigger">,
  currentSessionId: string | undefined,
): string | undefined {
  const { sessionId, sessionTitle, trigger } = request;
  if (sessionId === undefined) return undefined;
  if (trigger !== undefined) {
    const of = `trigger ${oneLine(trigger)}`;
    const named = sessionTitle === undefined || sessionTitle === trigger;
    return named ? of : `${of}, “${oneLine(sessionTitle)}”`;
  }
  if (sessionId === currentSessionId) return "this session";
  return sessionTitle === undefined ? "another session" : `“${oneLine(sessionTitle)}”`;
}

/** The line that stays above the composer while actions wait. Undefined when none does. */
export function waitingActionsNotice(
  actions: readonly (Pick<ClientRequest, "sessionId" | "sessionTitle" | "trigger"> & {
    readonly action?: ActionApprovalRequest;
  })[],
  currentSessionId: string | undefined,
): string | undefined {
  const [oldest] = actions;
  if (!oldest) return undefined;
  const origins = new Set(actions.map((action) => requestSession(action, currentSessionId)));
  const [origin] = origins;
  const one = actions.length === 1;
  const from = origins.size === 1 && origin !== undefined ? ` from ${origin}` : "";
  return [
    `${String(actions.length)} ${one ? "action" : "actions"}${from} ${one ? "waits" : "wait"} for your approval`,
    "ctrl+r review",
    ...(origins.size > 1 && origin !== undefined ? [`oldest from ${origin}`] : []),
  ].join(" · ");
}
