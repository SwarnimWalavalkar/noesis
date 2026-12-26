import type { CapabilityOutcome } from "@noesis/domain";
import type { CapabilityLifecycleStore } from "@noesis/workspace";

/** Uses that hurt, with none that helped, after which a revision is paused by itself. */
const AUTOMATIC_PAUSE_HURT_COUNT = 2;

export interface AutomaticPause {
  readonly capabilityId: string;
  readonly message: string;
}

/**
 * Records judgments about how Capabilities served the turns that used them, and then pauses a revision
 * that has hurt twice and never helped. The first judgment of a revision in a turn is the one that stays.
 */
export async function recordCapabilityOutcomes(
  options: {
    readonly store: Pick<
      CapabilityLifecycleStore,
      "recordOutcomes" | "trackRecords" | "getBinding" | "getDefinition" | "updateBindingWithFeedback"
    >;
    readonly nextId: (prefix: string) => string;
    readonly now: () => string;
  },
  judgments: readonly Omit<CapabilityOutcome, "outcomeId" | "createdAt">[],
  /** A Capability that the same decision changes, so its lifecycle is left to that. */
  decidedCapabilityId?: string,
): Promise<{
  /** What is recorded for each judgment, and whether that is this one. */
  readonly outcomes: readonly { readonly outcome: CapabilityOutcome; readonly recorded: boolean }[];
  readonly paused: readonly AutomaticPause[];
}> {
  const { store, nextId, now } = options;
  const judged = judgments.map((judgment) =>
    Object.freeze({ ...judgment, outcomeId: nextId("capability_outcome"), createdAt: now() }),
  );
  const stored = await store.recordOutcomes(judged);
  const hurt = judged.filter(
    ({ result, capabilityId }) => result === "hurt" && capabilityId !== decidedCapabilityId,
  );
  const records = await store.trackRecords(hurt.map(({ capabilityRevisionId }) => capabilityRevisionId));
  const paused: AutomaticPause[] = [];
  for (const { capabilityId, capabilityRevisionId, reason, evidenceRefs } of hurt) {
    const binding = await store.getBinding(capabilityId);
    if (binding?.state !== "active" || binding.revision.capabilityRevisionId !== capabilityRevisionId)
      continue;
    const record = records.get(capabilityRevisionId);
    if (!record || record.hurt < AUTOMATIC_PAUSE_HURT_COUNT || record.helped > 0) continue;
    const updated = await store.updateBindingWithFeedback({
      capabilityId,
      expectedRevisionNumber: binding.revisionNumber,
      state: "paused",
      feedback: Object.freeze({
        feedbackId: nextId("capability_feedback"),
        capabilityId,
        revision: binding.revision,
        evidenceRefs,
        interpretation: `Paused automatically after ${String(record.hurt)} uses that caused problems and none that helped. Latest: ${reason}`,
        disposition: "regression" as const,
        createdAt: now(),
      }),
    });
    if (updated.status !== "updated") continue;
    const name = (await store.getDefinition(capabilityId))?.name ?? capabilityId;
    paused.push(
      Object.freeze({
        capabilityId,
        message: `Paused "${name}" after ${String(record.hurt)} uses that caused problems`,
      }),
    );
  }
  return Object.freeze({
    outcomes: Object.freeze(
      stored.map((outcome, index) => ({ outcome, recorded: outcome.outcomeId === judged[index]?.outcomeId })),
    ),
    paused: Object.freeze(paused),
  });
}
