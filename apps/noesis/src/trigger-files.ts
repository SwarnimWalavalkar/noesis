import { lstat, mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { frontmatterValue, type JsonValue, JsonValueSchema, readFrontmatter } from "@noesis/domain";
import { REFLECTION_TRIGGER } from "@noesis/workspace";
import { Cron } from "croner";
import { SecretNameSchema } from "./secrets.ts";
import { z } from "zod";

/** The folder of trigger files under the home, made when it is missing. */
export async function prepareTriggersDirectory(home: string): Promise<string> {
  const directory = join(home, "triggers");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return await realpath(directory);
}

const PROMPT_CHARACTERS = 64_000;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const NAME_RULE = "A trigger's name may hold only lowercase letters, digits, - and _, up to 64 of them";

const isTimezone = (timezone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
};

/** How a sender signs what it sends. */
export const WEBHOOK_SCHEMES = ["github", "slack", "standard"] as const;
export type WebhookScheme = (typeof WEBHOOK_SCHEMES)[number];

/**
 * Where to look in a delivery, and the values it may have there. A path goes into the JSON body, and one
 * that starts with `header.` names a header, in any case. It compares one value, so a list or an object
 * in the delivery never matches.
 */
const ConditionsSchema = z
  .record(
    z
      .string()
      .refine((path) => path.split(".").every(Boolean), "must be a path such as repository.full_name")
      .transform((path) => (/^header\./iu.test(path) ? path.toLowerCase() : path)),
    z.array(z.string(), "needs a value, or several as [opened, reopened]").min(1),
  )
  .refine((conditions) => Object.keys(conditions).length > 0, "needs an entry on its own line below it");
export type WebhookConditions = z.output<typeof ConditionsSchema>;

/** Which runs of a trigger make an unread result and a notice. */
export const TriggerNotifySchema = z.enum(["always", "failures", "never"]);
export const MAX_DESCRIPTION_CHARACTERS = 200;

/** The input of a Program, as JSON on one line. */
const ProgramInputSchema = z.string().transform((text, context): JsonValue => {
  try {
    return JsonValueSchema.parse(JSON.parse(text));
  } catch {
    context.addIssue({ code: "custom", message: 'must be JSON on one line, such as {"days": 7}' });
    return z.NEVER;
  }
});

const common = {
  /**
   * A workflow-mode Program that runs in place of the model. Only an output other than null starts the
   * model, with the prompt of the file.
   */
  program: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/u, "must be the name of a saved Program")
    .exactOptional(),
  input: ProgramInputSchema.exactOptional(),
  /** One line about what the trigger is for. */
  description: z.string().trim().exactOptional(),
  notify: TriggerNotifySchema.default("always"),
  /**
   * `fresh` gives every run its own session. The ID of a session that is there wakes that one. Any other
   * name is one session that the runs of this trigger share.
   */
  session: z.string().trim().min(1).max(100).default("fresh"),
  project: z.string().refine(isAbsolute, "must be an absolute directory").exactOptional(),
  /** Whether an action that needs the user waits for them, or is refused and the run goes on. */
  flagged: z.enum(["wait", "refuse"]).default("wait"),
  enabled: z
    .enum(["true", "false"])
    .default("true")
    .transform((enabled) => enabled === "true"),
};

const timezone = z
  .string()
  .refine(isTimezone, "must be an IANA time zone such as Europe/Berlin")
  .default(() => Intl.DateTimeFormat().resolvedOptions().timeZone);

/** What the frontmatter may say. Single values are text, because that is what a line of a file holds. */
const TriggerSettingsSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("cron"),
    schedule: z.string().min(1),
    timezone,
    /** What becomes of due times when Noesis did not run or was paused, or the computer slept. */
    missed: z.enum(["skip", "run-once"]).default("skip"),
    ...common,
  }),
  z.strictObject({ source: z.literal("once"), at: z.string(), timezone, ...common }),
  z.strictObject({
    source: z.literal("webhook"),
    scheme: z.enum(WEBHOOK_SCHEMES),
    secret: SecretNameSchema,
    /** A delivery starts a run only when every one of these matches. */
    filter: ConditionsSchema.exactOptional(),
    /** A delivery that matches any of these is dropped. */
    ignore: ConditionsSchema.exactOptional(),
    /** It takes one delivery and is done, like a trigger for one time after its time. */
    once: z
      .enum(["true", "false"])
      .default("false")
      .transform((once) => once === "true"),
    /** Until when it waits for that delivery. Then it runs once without one. */
    at: z.string().exactOptional(),
    timezone,
    /** A Program that goes on by itself. Its deliveries are signals to that run, and no turn starts. */
    run: z.string().min(1).max(100).exactOptional(),
    ...common,
  }),
]);
export type TriggerSettings = z.output<typeof TriggerSettingsSchema>;
export type CronSettings = Extract<TriggerSettings, { readonly source: "cron" }>;
export type OnceSettings = Extract<TriggerSettings, { readonly source: "once" }>;
export type WebhookSettings = Extract<TriggerSettings, { readonly source: "webhook" }>;

/** What Noesis calls a session. No other value of `session` has this form, so it is never a name. */
const SESSION_ID = /^trail_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
/** The session that a trigger wakes, when its file names one by its ID. */
export const wokenSession = ({ session }: Pick<TriggerSettings, "session">): string | undefined =>
  SESSION_ID.test(session) ? session : undefined;

export type TriggerFile = {
  readonly name: string;
  readonly path: string;
  /** When the file was last written, by the clock of its disk. */
  readonly changedAt?: Date;
} & (
  | { readonly ok: true; readonly settings: TriggerSettings; readonly prompt: string }
  | { readonly ok: false; readonly error: string }
);

const MINUTE_MS = 60_000;
/** How far the clock of a time zone is ahead of UTC at an instant. */
function clockOffset(timezone: string, instant: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((candidate) => candidate.type === type)?.value);
  const shown = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return shown - Math.floor(instant / 1_000) * 1_000;
}
/** When a clock shows a time, given as if it were UTC. Undefined when the clock jumps over that time. */
function instantOf(timezone: string, shown: number): number | undefined {
  const guess = shown - clockOffset(timezone, shown);
  return [guess, shown - clockOffset(timezone, guess)].find(
    (instant) => instant + clockOffset(timezone, instant) === shown,
  );
}

/** The same, and the end of the jump for a time that the clock jumps over. */
function instantOrJumpEnd(timezone: string, shown: number): number {
  for (let time = shown; ; time += MINUTE_MS) {
    const instant = instantOf(timezone, time);
    if (instant !== undefined) return instant;
  }
}

/**
 * The first due time after `after`. A five-field schedule is never due more than once a minute. When
 * the clocks go forward, the times they jump over are due once, at the end of the jump.
 */
export function nextDue(settings: CronSettings, after: Date): Date | undefined {
  const { schedule, timezone } = settings;
  const next = (zone: string, from: Date) =>
    new Cron(schedule, { mode: "5-part", timezone: zone, paused: true }).nextRun(from) ?? undefined;
  const due = next(timezone, after);
  const shown = next("UTC", new Date(after.getTime() + clockOffset(timezone, after.getTime())));
  if (!due || !shown || instantOf(timezone, shown.getTime()) !== undefined) return due;
  return new Date(instantOrJumpEnd(timezone, shown.getTime()));
}

/**
 * The last due time after `after` and not after `until`. It looks back a longer time only when a shorter
 * one has none, because a schedule may have been due very often since a time long ago.
 */
export function lastDue(settings: CronSettings, after: Date, until: Date): Date | undefined {
  for (let span = 60 * 60_000; ; span *= 8) {
    const start = until.getTime() - span;
    const from = start > after.getTime() ? new Date(start) : after;
    let last: Date | undefined;
    for (let due = nextDue(settings, from); due && due <= until; due = nextDue(settings, due)) last = due;
    if (last || from === after) return last;
  }
}

/** Seconds may follow the minute, because a time that was counted from now often has them. */
const AT = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(Z|[+-]\d{2}:\d{2})?$/u;
/** The one time a trigger is due. Undefined when `at` is no time. Without an offset it is local time. */
export function onceDue({ at, timezone }: Pick<OnceSettings, "at" | "timezone">): Date | undefined {
  const [, day, time, offset] = AT.exec(at) ?? [];
  if (day === undefined || time === undefined) return undefined;
  const shown = new Date(`${day}T${time}Z`);
  // JavaScript takes February 30 for a day in March.
  if (Number.isNaN(shown.getTime()) || !shown.toISOString().startsWith(`${day}T${time}`)) return undefined;
  if (offset === undefined) return new Date(instantOrJumpEnd(timezone, shown.getTime()));
  const due = new Date(`${day}T${time}${offset}`);
  return Number.isNaN(due.getTime()) ? undefined : due;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const isNumber = (field: string | undefined): field is string => field !== undefined && /^\d+$/u.test(field);

const daysInWords = (field: string | undefined): string | undefined => {
  if (field === "*") return "every day";
  if (field === "1-5") return "every weekday";
  const days = field?.split(",") ?? [];
  return days.every(isNumber) ? `every ${days.map((day) => DAYS[Number(day)]).join(" and ")}` : undefined;
};

/** The common schedules in words, and any other one as it is written. */
export function scheduleInWords(expression: string): string {
  const [minute, hour, dayOfMonth, month, dayOfWeek] = expression.trim().split(/\s+/u);
  if (dayOfMonth !== "*" || month !== "*") return expression;
  if (hour === "*" && dayOfWeek === "*") {
    if (minute === "*") return "every minute";
    const every = /^\*\/(\d+)$/u.exec(minute ?? "")?.[1];
    if (every && 60 % Number(every) === 0) return `every ${every} minutes`;
    if (isNumber(minute)) return `every hour at :${minute.padStart(2, "0")}`;
  }
  const days = daysInWords(dayOfWeek);
  const hours = hour?.split(",") ?? [];
  if (!days || !isNumber(minute) || !hours.every(isNumber)) return expression;
  return `${days} at ${hours.map((value) => `${value.padStart(2, "0")}:${minute.padStart(2, "0")}`).join(" and ")}`;
}

const LIST_ITEM = /\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"',[\]][^,[\]]*)\s*(,|$)/uy;
/** One value, or several as `[one, two]`. Undefined when the quotes or the commas do not fit. */
function valuesOf(text: string): readonly (string | undefined)[] | undefined {
  if (!text.startsWith("[")) return text ? [frontmatterValue(text)] : undefined;
  if (!text.endsWith("]")) return undefined;
  const items = text.slice(1, -1);
  const values: (string | undefined)[] = [];
  LIST_ITEM.lastIndex = 0;
  while (LIST_ITEM.lastIndex < items.length) {
    const match = LIST_ITEM.exec(items);
    if (!match?.[1]) return undefined;
    values.push(frontmatterValue(match[1].trim()));
  }
  return values;
}

/** These mean something else to JavaScript, so a condition on one would get lost. */
const RESERVED = /(?:^|[."'])(__proto__|constructor|prototype)(?:$|[."'])/u;
const GROUP = /^(filter|ignore)$/u;
const CONDITION = /^(filter|ignore)\.(.+)$/u;
/** Puts the indented lines below `filter` and `ignore` together, and takes the quotes off the rest. */
function settingsOf(fields: ReadonlyMap<string, string>) {
  const settings = new Map<string, string | undefined>();
  const conditions = new Map<string, Map<string, ReturnType<typeof valuesOf>>>();
  for (const [key, value] of fields) {
    const [, group, path] = CONDITION.exec(key) ?? (value === "" ? (GROUP.exec(key) ?? []) : []);
    if (group === undefined) settings.set(key, frontmatterValue(value));
    else {
      const entries = conditions.get(group) ?? new Map<string, ReturnType<typeof valuesOf>>();
      conditions.set(group, entries);
      if (path !== undefined) entries.set(frontmatterValue(path) ?? path, valuesOf(value));
    }
  }
  return {
    ...Object.fromEntries(settings),
    ...Object.fromEntries(Array.from(conditions, ([group, entries]) => [group, Object.fromEntries(entries)])),
  };
}

export function parseTriggerFile(path: string, text: string): TriggerFile {
  const name = basename(path, ".md");
  const invalid = (error: string): TriggerFile => Object.freeze({ name, path, ok: false, error });
  if (!NAME.test(name)) return invalid(NAME_RULE);
  const document = readFrontmatter(text);
  if (!document.ok) return invalid(document.error);
  if (document.repeated !== undefined)
    return invalid(`${document.repeated}: it is there twice, so keep only one of the lines`);
  for (const [field, value] of document.fields) {
    if (RESERVED.test(field)) return invalid(`${field}: this name cannot be used`);
    // Without this, a setting such as `enabled: "false` would count as left out and get its default.
    if (frontmatterValue(value) === undefined)
      return invalid(`${field}: the quotes of its value do not match`);
  }
  const written = settingsOf(document.fields);
  // The file of a home from before these two settings has neither.
  const parsed = TriggerSettingsSchema.safeParse(
    name === REFLECTION_TRIGGER
      ? {
          flagged: "refuse",
          ...(written["source"] === "cron" ? { missed: "run-once" } : undefined),
          ...written,
        }
      : written,
  );
  if (!parsed.success)
    return invalid(
      parsed.error.issues
        .map(({ path: field, message }) => (field.length > 0 ? `${field.join(".")}: ${message}` : message))
        .join("; "),
    );
  const prompt = document.body.trim();
  const { program, input } = parsed.data;
  const run = parsed.data.source === "webhook" ? parsed.data.run : undefined;
  if (input !== undefined && program === undefined) return invalid("input: only a program has one");
  if (run !== undefined && (program !== undefined || (parsed.data.source === "webhook" && parsed.data.once)))
    return invalid("run: a webhook that signals a run has no program and no once");
  if (program !== undefined && name === REFLECTION_TRIGGER)
    return invalid("program: reflection is work for the model");
  if (!prompt && program === undefined && run === undefined)
    return invalid("The prompt below the frontmatter is empty");
  if (prompt.length > PROMPT_CHARACTERS)
    return invalid(`The prompt is longer than ${PROMPT_CHARACTERS.toLocaleString("en")} characters`);
  if (name === REFLECTION_TRIGGER && parsed.data.source !== "cron")
    return invalid("source: reflection runs on a schedule");
  const at = parsed.data.source === "cron" ? undefined : parsed.data.at;
  if (at !== undefined && !onceDue({ at, timezone: parsed.data.timezone }))
    return invalid(
      "at: must be a day and a time such as 2027-03-31 09:00, with an offset such as +02:00 or Z if it is not local time",
    );
  if (parsed.data.source === "webhook" && at !== undefined && !parsed.data.once)
    return invalid("at: only a webhook with once: true waits until a time");
  if (parsed.data.source === "cron")
    try {
      if (!nextDue(parsed.data, new Date())) return invalid("schedule: no such time ever comes");
    } catch (cause) {
      return invalid(`schedule: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  return Object.freeze({ name, path, ok: true, settings: parsed.data, prompt });
}

/** Reads the folder, and only the files in it that changed since the last time. */
export function createTriggerFolder(directory: string) {
  let known = new Map<string, { readonly version: string; readonly file: TriggerFile }>();
  const read = async (): Promise<readonly TriggerFile[]> => {
    const entries = (await readdir(directory).catch(() => [])).filter((entry) => entry.endsWith(".md"));
    const next: typeof known = new Map();
    for (const entry of entries.sort()) {
      const path = join(directory, entry);
      try {
        const { ino, mtime, mtimeMs, size } = await stat(path);
        const version = [ino, mtimeMs, size].join(":");
        const current = known.get(path);
        next.set(
          path,
          current?.version === version
            ? current
            : {
                version,
                file: { ...parseTriggerFile(path, await readFile(path, "utf8")), changedAt: mtime },
              },
        );
      } catch {
        // It was removed or replaced while the folder was read. The next read sees how that ended.
      }
    }
    known = next;
    return Array.from(next.values(), ({ file }) => file);
  };
  const readOne = async (name: string): Promise<Extract<TriggerFile, { readonly ok: true }>> => {
    const trigger = (await read()).find((candidate) => candidate.name === name);
    if (!trigger) throw new Error(`There is no trigger ${name}.`);
    if (!trigger.ok) throw new Error(`${trigger.path} has an error: ${trigger.error}.`);
    return trigger;
  };
  /** Writes one setting in the file, or takes it out, and leaves every other line as it is. */
  const setSetting = async (
    name: string,
    setting: "enabled" | "description" | "notify",
    value: string | undefined,
  ): Promise<void> => {
    const trigger = await readOne(name);
    const text = await readFile(trigger.path, "utf8");
    const close = text.search(/\r?\n---\r?\n/u);
    const end = text.startsWith("---\r\n") ? "\r\n" : "\n";
    const lines = text.slice(0, close).split(end);
    const at = lines.findIndex((line) => !/^\s/u.test(line) && line.split(":", 1)[0]?.trim() === setting);
    const written = value === undefined ? [] : [`${setting}: ${value}`];
    lines.splice(at < 0 ? lines.length : at, at < 0 ? 0 : 1, ...written);
    const temporary = `${trigger.path}.${String(process.pid)}.tmp`;
    await writeFile(temporary, lines.join(end) + text.slice(close));
    await rename(temporary, trigger.path);
  };
  /** Gives the file another name, also one with a mistake in it. */
  const renameFile = async (name: string, to: string): Promise<void> => {
    const files = await read();
    const file = files.find((candidate) => candidate.name === name);
    if (!file) throw new Error(`There is no trigger ${name}.`);
    if (name === REFLECTION_TRIGGER || to === REFLECTION_TRIGGER)
      throw new Error(
        `${REFLECTION_TRIGGER} is the trigger that Noesis made, and only that one has the name.`,
      );
    if (!NAME.test(to)) throw new Error(NAME_RULE);
    const path = join(directory, `${to}.md`);
    const taken = await lstat(path).then(
      () => true,
      () => false,
    );
    if (taken) throw new Error(`There is already a trigger ${to}.`);
    await rename(file.path, path);
  };
  return Object.freeze({
    read,
    /** Throws when there is no such file, and when it has an error. */
    readOne,
    setSetting,
    rename: renameFile,
  });
}
