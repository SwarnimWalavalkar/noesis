import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { frontmatterValue, readFrontmatter } from "@noesis/domain";
import { Cron } from "croner";
import { z } from "zod";

/** The folder of trigger files under the home, made when it is missing. */
export async function prepareTriggersDirectory(home: string): Promise<string> {
  const directory = join(home, "triggers");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return await realpath(directory);
}

const PROMPT_CHARACTERS = 64_000;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

const isTimezone = (timezone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
};

/** What the frontmatter may say. Every value is text, because that is what a line of a file holds. */
const TriggerSettingsSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("cron"),
    schedule: z.string().min(1),
    timezone: z
      .string()
      .refine(isTimezone, "must be an IANA time zone such as Europe/Berlin")
      .default(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    /** `fresh` gives every run its own session. Any other name is one session that they share. */
    session: z.string().trim().min(1).max(100).default("fresh"),
    project: z.string().refine(isAbsolute, "must be an absolute directory").exactOptional(),
    enabled: z
      .enum(["true", "false"])
      .default("true")
      .transform((enabled) => enabled === "true"),
  }),
]);
export type TriggerSettings = z.output<typeof TriggerSettingsSchema>;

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

/**
 * The first due time after `after`. A five-field schedule is never due more than once a minute. When
 * the clocks go forward, the times they jump over are due once, at the end of the jump.
 */
export function nextDue(settings: TriggerSettings, after: Date): Date | undefined {
  const { schedule, timezone } = settings;
  const next = (zone: string, from: Date) =>
    new Cron(schedule, { mode: "5-part", timezone: zone, paused: true }).nextRun(from) ?? undefined;
  const due = next(timezone, after);
  const shown = next("UTC", new Date(after.getTime() + clockOffset(timezone, after.getTime())));
  if (!due || !shown || instantOf(timezone, shown.getTime()) !== undefined) return due;
  let end: number | undefined;
  for (let time = shown.getTime(); end === undefined; time += MINUTE_MS) end = instantOf(timezone, time);
  return new Date(end);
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

export function parseTriggerFile(path: string, text: string): TriggerFile {
  const name = basename(path, ".md");
  const invalid = (error: string): TriggerFile => Object.freeze({ name, path, ok: false, error });
  if (!NAME.test(name))
    return invalid("The file name may hold only lowercase letters, digits, - and _, up to 64 of them");
  const document = readFrontmatter(text);
  if (!document.ok) return invalid(document.error);
  const fields = Array.from(document.fields, ([key, value]) => [key, frontmatterValue(value)]);
  const parsed = TriggerSettingsSchema.safeParse(Object.fromEntries(fields));
  if (!parsed.success)
    return invalid(
      parsed.error.issues
        .map(({ path: field, message }) => (field.length > 0 ? `${field.join(".")}: ${message}` : message))
        .join("; "),
    );
  const prompt = document.body.trim();
  if (!prompt) return invalid("The prompt below the frontmatter is empty");
  if (prompt.length > PROMPT_CHARACTERS)
    return invalid(`The prompt is longer than ${PROMPT_CHARACTERS.toLocaleString("en")} characters`);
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
  /** Writes `enabled` in the file and leaves every other byte as it is. */
  const setEnabled = async (name: string, enabled: boolean): Promise<void> => {
    const trigger = (await read()).find((candidate) => candidate.name === name);
    if (!trigger) throw new Error(`There is no trigger ${name}.`);
    if (!trigger.ok) throw new Error(`${trigger.path} has an error: ${trigger.error}.`);
    const text = await readFile(trigger.path, "utf8");
    const close = text.search(/\r?\n---\r?\n/u);
    const head = text.slice(0, close);
    const line = `enabled: ${String(enabled)}`;
    const changed = /^enabled:.*$/mu.test(head)
      ? head.replace(/^enabled:.*?(\r?)$/mu, `${line}$1`)
      : `${head}\n${line}`;
    const temporary = `${trigger.path}.${String(process.pid)}.tmp`;
    await writeFile(temporary, changed + text.slice(close));
    await rename(temporary, trigger.path);
  };
  return Object.freeze({
    read,
    setEnabled,
  });
}
