import { expect, test } from "vitest";
import { nextDue, onceDue, parseTriggerFile, scheduleInWords } from "../src/trigger-files.ts";
import { refusalOf } from "../src/webhooks.ts";

test("signatures match the examples that GitHub, Slack, and Standard Webhooks publish", () => {
  const check = (
    scheme: Parameters<typeof refusalOf>[0],
    secret: string,
    at: number,
    text: string,
    headers: Record<string, string>,
  ) =>
    [text, `${text} `].map(
      (body) =>
        refusalOf(scheme, { headers, body: Buffer.from(body) }, secret, new Date(at * 1_000)) === undefined,
    );
  expect(
    check("github", "It's a Secret to Everybody", 0, "Hello, World!", {
      "x-hub-signature-256": "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    }),
  ).toEqual([true, false]);
  const command =
    "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
  const slack = (at: number) =>
    check("slack", "8f742231b10e8888abcd99yyyzzz85a5", at, command, {
      "x-slack-request-timestamp": "1531420618",
      "x-slack-signature": "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503",
    });
  expect(slack(1531420618 + 300)).toEqual([true, false]);
  expect(slack(1531420618 + 301)).toEqual([false, false]);
  const standard = (secret: string) =>
    check("standard", secret, 1614265330, '{"test": 2432232314}', {
      "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
      "webhook-timestamp": "1614265330",
      "webhook-signature": "v1,b2xk v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    });
  expect(standard("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw")).toEqual([true, false]);
  expect(standard("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw")).toEqual([true, false]);
  expect(standard("whsec_")).toEqual([false, false]);
});

test("a schedule keeps its local time across a change to summer time, and never comes twice", () => {
  const due = (schedule: string, after: string, count: number): readonly (string | undefined)[] => {
    const file = `---\nsource: cron\nschedule: "${schedule}"\ntimezone: America/New_York\n---\nGo.`;
    const trigger = parseTriggerFile("/triggers/daily.md", file);
    if (!trigger.ok || trigger.settings.source !== "cron") throw new Error("Expected a schedule");
    const { settings } = trigger;
    let from: Date | undefined = new Date(after);
    return Array.from({ length: count }, () => {
      from = from && nextDue(settings, from);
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

test("one time is local without an offset, and anything that is no time is an error", () => {
  const due = (at: string) => {
    const file = `---\nsource: once\nat: ${at}\ntimezone: America/New_York\n---\nGo.`;
    const trigger = parseTriggerFile("/triggers/later.md", file);
    if (!trigger.ok) return trigger.error;
    return trigger.settings.source === "once" && onceDue(trigger.settings)?.toISOString();
  };
  expect(
    ["2026-03-07 09:00", "2026-03-08T09:00", "2026-03-08 09:00+02:00", "2026-03-08T09:00Z"].map(due),
  ).toEqual([
    "2026-03-07T14:00:00.000Z",
    "2026-03-08T13:00:00.000Z",
    "2026-03-08T07:00:00.000Z",
    "2026-03-08T09:00:00.000Z",
  ]);
  // The clock jumps from 02:00 to 03:00 there.
  expect(due("2026-03-08 02:30")).toBe("2026-03-08T07:00:00.000Z");
  // A time that was counted from now may have seconds.
  expect(due("2026-03-08T09:00:30-04:00")).toBe("2026-03-08T13:00:30.000Z");
  for (const at of ["tomorrow at 9", "2026-02-30 09:00", "2026-03-08", "2026-03-08 24:30", "09:00"])
    expect(due(at)).toContain("at: must be a day and a time");
});

test("a setting that is there twice is an error, because only one of the two can be meant", () => {
  const file = '---\nsource: cron\nschedule: "* * * * *"\nenabled: false\nenabled: true\n---\nGo.';
  expect(parseTriggerFile("/triggers/twice.md", file)).toMatchObject({
    ok: false,
    error: expect.stringContaining("enabled: it is there twice"),
  });
  // A value with a broken quote is not taken for one that was left out.
  const broken = '---\nsource: cron\nschedule: "* * * * *"\nenabled: "false\n---\nGo.';
  expect(parseTriggerFile("/triggers/off.md", broken)).toMatchObject({
    ok: false,
    error: expect.stringContaining("enabled: the quotes"),
  });
});
