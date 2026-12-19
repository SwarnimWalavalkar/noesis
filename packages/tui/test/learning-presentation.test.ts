import type { LearningActivitySummary, TrailState } from "@noesis/protocol";
import { describe, expect, test, vi } from "vitest";
import {
  learningAuditFocusId,
  learningDiagnosticNotice,
  learningNoticeTone,
  reconcileSettledTurnPresentation,
  settledTurnPresentation,
  startLateLearningNoticeRefresh,
  learningActivityNoticeForTurn,
} from "../src/learning-presentation.ts";
import { initialTuiState, reduceTui } from "../src/state.ts";

function activity(status: LearningActivitySummary["status"], turnId = "turn-1"): LearningActivitySummary {
  return Object.freeze({
    jobId: `job-${status}`,
    stage: "reflection",
    status,
    summary: `${status} summary`,
    updatedAt: "2026-08-01T00:00:00.000Z",
    turnId,
  });
}

// SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
const settledTrail: TrailState = Object.freeze({
  trailId: "trail-1",
  title: "Trail 1",
  paneId: "pane-1",
  runtime: "test",
  provider: "test",
  model: "test",
  thinkingLevel: "high",
  status: "idle" as const,
  turns: Object.freeze([{ input: "hello", output: "hi" }]),
  capabilityVersions: Object.freeze({}),
  context: Object.freeze({
    schemaVersion: 1 as const,
    snapshotId: "context-1",
    createdAt: "2026-08-01T00:00:00.000Z",
    maxTokens: 1_000,
    usedTokens: 10,
    fragments: [],
    capabilityVersions: {},
  }),
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
});

const waitForAsyncPresentation = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

describe("learning notice presentation", () => {
  test("derives notification tone from structured activity status", () => {
    expect(learningNoticeTone(activity("pending"))).toBe("attention");
    expect(learningNoticeTone(activity("activated"))).toBe("learning");
  });

  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  test.each([
    ["activated", "Capability active · activated summary"],
    ["revised", "Capability updated · revised summary"],
    ["paused", "Capability paused · paused summary"],
    ["stale", "unchanged · stale summary"],
    ["program_promoted", "Program now global · program_promoted summary"],
  ] as const)("presents %s outcomes", (status, expected) => {
    expect(learningActivityNoticeForTurn([activity(status)], "turn-1")).toBe(expected);
  });

  test("ignores unrelated turns and quiet learning outcomes", () => {
    expect(
      learningActivityNoticeForTurn([activity("activated", "other-turn"), activity("no_change")], "turn-1"),
    ).toBeUndefined();
  });

  test("names the audit record a later /learning command should open", () => {
    expect(learningAuditFocusId(activity("stale"))).toBe("reflection:job-stale");
    expect(
      learningAuditFocusId(Object.freeze({ ...activity("activated"), capabilityId: "capability-1" })),
    ).toBe("capability:capability-1");
  });

  test("tracks a running reflection without a transcript placeholder", async () => {
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    const presentation = await settledTurnPresentation(
      {
        getTranscript: async () => Object.freeze([]),
        getTrail: async () =>
          Object.freeze({
            trailId: "trail-1",
            title: "Trail 1",
            paneId: "pane-1",
            runtime: "test",
            provider: "test",
            model: "test",
            thinkingLevel: "high",
            status: "idle" as const,
            turns: Object.freeze([]),
            capabilityVersions: Object.freeze({}),
            createdAt: "2026-08-01T00:00:00.000Z",
            updatedAt: "2026-08-01T00:00:00.000Z",
          }),
        listLearningActivity: async () =>
          Object.freeze([
            // This turn's own reflection waits for the user's reply, so the TUI does not wait on it.
            Object.freeze({ ...activity("queued"), jobId: "job-held", turnId: "turn-2" }),
            // This turn's message released the previous turn's reflection.
            Object.freeze({ ...activity("running"), turnId: "turn-1", reactionTurnId: "turn-2" }),
          ]),
      },
      {
        trailId: "trail-1",
        turnId: "turn-2",
        outcome: "completed",
        contextUsage: undefined,
      },
    );
    expect(presentation.pendingReflectionJobId).toBe("job-running");
    // The session owns its title and reasoning level, which the agent may change during the turn.
    expect(presentation.actions).toContainEqual({
      type: "session-settings-synced",
      title: "Trail 1",
      reasoningLevel: "high",
    });
    expect(presentation.actions).not.toContainEqual(
      expect.objectContaining({ type: "system-message", text: expect.stringContaining("reviewing") }),
    );
  });

  // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
  test.each(["idle", "thinking"] as const)(
    "keeps a %s foreground state intact while surfacing an auxiliary learning read failure",
    async (foregroundState) => {
      const failure = new Error("learning read failed\u001b[31m\nplease retry");
      let state = initialTuiState("test", {
        provider: "test",
        model: "test",
        reasoningLevel: "off",
        colorEnabled: false,
      });
      state = reduceTui(state, { type: "trail-selected", trail: settledTrail });
      if (foregroundState === "thinking")
        state = reduceTui(state, { type: "prompt-submitted", text: "newer" });
      const reported: unknown[] = [];
      // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
      reconcileSettledTurnPresentation(
        {
          getTranscript: async () =>
            Object.freeze([
              Object.freeze({
                kind: "message" as const,
                messageId: "message-1",
                role: "assistant" as const,
                text: "hi",
                createdAt: "2026-08-01T00:00:00.000Z",
              }),
            ]),
          getTrail: async () => settledTrail,
          listLearningActivity: async () => await Promise.reject(failure),
          waitForLearningActivity: async () => undefined,
        },
        {
          trailId: "trail-1",
          turnId: "turn-1",
          outcome: "completed",
          contextUsage: undefined,
        },
        {
          isTrailCurrent: () => true,
          canApplySettledState: () => foregroundState === "idle",
          dispatch: (action) => {
            state = reduceTui(state, action);
          },
          requestRender: () => undefined,
          reportDiagnostic: (error) => {
            state = reduceTui(state, { type: "system-message", text: learningDiagnosticNotice(error) });
          },
          reportFailure: (error) => reported.push(error),
        },
      );

      await waitForAsyncPresentation();

      expect(state.execution).toBe(foregroundState);
      expect(state.error).toBeUndefined();
      expect(state.timeline.at(-1)).toMatchObject({
        kind: "message",
        role: "system",
        text: "learning · unavailable · learning read failed [31m please retry",
      });
      expect(reported).toEqual([]);
    },
  );

  test.each([
    Object.create(null),
    Object.freeze({
      [Symbol.toPrimitive]: () => {
        throw new Error("conversion failed");
      },
    }),
  ])("keeps unstringifiable learning failures nonfatal", (failure) => {
    expect(learningDiagnosticNotice(failure)).toBe("learning · unavailable");
  });

  test("names how many more learning changes /learning holds for one turn", async () => {
    // SAFETY: This test fixture intentionally supplies a controlled representation at this boundary.
    const presentation = await settledTurnPresentation(
      {
        getTranscript: async () => Object.freeze([]),
        getTrail: async () =>
          Object.freeze({
            trailId: "trail-1",
            title: "Trail 1",
            paneId: "pane-1",
            runtime: "test",
            provider: "test",
            model: "test",
            thinkingLevel: "high",
            status: "idle" as const,
            turns: Object.freeze([]),
            capabilityVersions: Object.freeze({}),
            createdAt: "2026-08-01T00:00:00.000Z",
            updatedAt: "2026-08-01T00:00:00.000Z",
          }),
        listLearningActivity: async () =>
          Object.freeze([
            Object.freeze({ ...activity("activated"), turnId: "turn-1", reactionTurnId: "turn-2" }),
            Object.freeze({ ...activity("paused"), jobId: "job-review", reactionTurnId: "turn-2" }),
          ]),
      },
      { trailId: "trail-1", turnId: "turn-2", outcome: "completed", contextUsage: undefined },
    );
    expect(presentation.actions).toContainEqual(
      expect.objectContaining({
        type: "notification-shown",
        text: "Capability active · activated summary · 1 more in /learning",
      }),
    );
  });

  test("counts changes already announced when a late learning result arrives", async () => {
    const notices: string[] = [];
    startLateLearningNoticeRefresh(
      { waitForLearningActivity: async () => activity("revised") },
      {
        trailId: "trail-1",
        jobId: "job-revised",
        earlierNotices: 1,
        onNotice: (notice) => notices.push(notice),
        onFailure: () => undefined,
        onError: () => undefined,
      },
    );
    await vi.waitFor(() =>
      expect(notices).toEqual(["Capability updated · revised summary · 1 more in /learning"]),
    );
  });

  test("reports errors thrown while applying a fulfilled settled presentation", async () => {
    const failure = new Error("dispatch failed");
    const reported: unknown[] = [];
    reconcileSettledTurnPresentation(
      {
        getTranscript: async () => Object.freeze([]),
        getTrail: async () => settledTrail,
        listLearningActivity: async () => Object.freeze([]),
        waitForLearningActivity: async () => undefined,
      },
      {
        trailId: "trail-1",
        turnId: "turn-1",
        outcome: "completed",
        contextUsage: undefined,
      },
      {
        isTrailCurrent: () => true,
        canApplySettledState: () => true,
        dispatch: () => {
          throw failure;
        },
        requestRender: () => undefined,
        reportDiagnostic: () => undefined,
        reportFailure: (error) => reported.push(error),
      },
    );

    await waitForAsyncPresentation();

    expect(reported).toEqual([failure]);
  });

  test("reports errors thrown by the late notice fulfillment handler", async () => {
    const failure = new Error("notice failed");
    const reported: unknown[] = [];
    startLateLearningNoticeRefresh(
      {
        waitForLearningActivity: async () => activity("activated"),
      },
      {
        trailId: "trail-1",
        jobId: "job-activated",
        onNotice: () => {
          throw failure;
        },
        onFailure: (error) => reported.push(error),
        onError: (error) => reported.push(error),
      },
    );

    await waitForAsyncPresentation();

    expect(reported).toEqual([failure]);
  });

  test("surfaces a late learning read rejection through the nonfatal callback", async () => {
    const failure = new Error("late learning unavailable");
    const diagnostics: unknown[] = [];
    const fatal: unknown[] = [];
    startLateLearningNoticeRefresh(
      {
        waitForLearningActivity: async () => await Promise.reject(failure),
      },
      {
        trailId: "trail-1",
        jobId: "job-activated",
        onNotice: () => undefined,
        onFailure: (error) => diagnostics.push(error),
        onError: (error) => fatal.push(error),
      },
    );

    await waitForAsyncPresentation();

    expect(diagnostics).toEqual([failure]);
    expect(fatal).toEqual([]);
  });
});
