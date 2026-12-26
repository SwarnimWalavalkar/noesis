import { expect, test } from "vitest";
import { nextDue, parseTriggerFile, scheduleInWords } from "../src/trigger-files.ts";

test("a schedule keeps its local time across a change to summer time, and never comes twice", () => {
  const due = (schedule: string, after: string, count: number): readonly (string | undefined)[] => {
    const file = `---\nsource: cron\nschedule: "${schedule}"\ntimezone: America/New_York\n---\nGo.`;
    const trigger = parseTriggerFile("/triggers/daily.md", file);
    if (!trigger.ok) throw new Error(trigger.error);
    let from: Date | undefined = new Date(after);
    return Array.from({ length: count }, () => {
      from = from && nextDue(trigger.settings, from);
      return from?.toISOString();
    });
  };
  // 09:00 in New York is an hour earlier in UTC once summer time starts on March 8.
  expect(due("0 9 * * *", "2026-03-07T00:00:00Z", 3)).toEqual([
    "2026-03-07T14:00:00.000Z",
    "2026-03-08T13:00:00.000Z",
    "2026-03-09T13:00:00.000Z",
  ]);
  // 02:30 does not exist on March 8, and 01:30 comes twice on November 1. Both run once.
  expect(due("30 2 * * *", "2026-03-08T00:00:00Z", 2)).toEqual([
    "2026-03-08T07:00:00.000Z",
    "2026-03-09T06:30:00.000Z",
  ]);
  expect(due("15,45 2 * * *", "2026-03-08T00:00:00Z", 2)).toEqual([
    "2026-03-08T07:00:00.000Z",
    "2026-03-09T06:15:00.000Z",
  ]);
  expect(due("30 1 * * *", "2026-11-01T00:00:00Z", 2)).toEqual([
    "2026-11-01T05:30:00.000Z",
    "2026-11-02T06:30:00.000Z",
  ]);
  expect(["*/15 * * * *", "0 9 * * 1-5", "5 8,18 * * 0", "0 0 1 * *"].map(scheduleInWords)).toEqual([
    "every 15 minutes",
    "every weekday at 09:00",
    "every Sunday at 08:05 and 18:05",
    "0 0 1 * *",
  ]);
});
