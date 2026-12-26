import type { EvidenceRef } from "@noesis/domain";

export interface LearningActivitySummary {
  readonly jobId: string;
  readonly stage: "reflection";
  readonly status:
    | "queued"
    | "running"
    | "completed"
    | "no_change"
    | "activated"
    | "revised"
    | "pending"
    | "paused"
    | "restored"
    | "binding_changed"
    | "program_promoted"
    | "stale"
    | "failed";
  readonly summary: string;
  readonly updatedAt: string;
  readonly turnId?: string;
  /** The later turn whose user message reacted to `turnId` and released its reflection. */
  readonly reactionTurnId?: string;
  readonly capabilityId?: string;
  readonly capabilityRevisionId?: string;
  readonly capabilityBundleDigest?: string;
  readonly projectId?: string;
  readonly evidenceRefs?: readonly EvidenceRef[];
  readonly failure?: string;
}

export interface LearningInspection {
  readonly activity: readonly LearningActivitySummary[];
}

export type LearningPrimitiveKind =
  | "capability"
  | "capability_feedback"
  | "capability_gate"
  | "reflection"
  | "capability_revision";

export type LearningPrimitiveGroup = "capabilities" | "reflection" | "history" | "activation" | "feedback";

/** Exact mechanisms produced by the current Capability revision. */
export type CapabilityFacet = "instruction" | "program";

export interface LearningRelation {
  readonly label: string;
  readonly targetId: string;
  readonly targetTitle?: string;
}

export interface LearningDetailEntry {
  readonly label?: string;
  readonly value: string;
}

export interface LearningDetailSection {
  readonly title: string;
  readonly entries: readonly LearningDetailEntry[];
}

export interface LearningEvidencePreview {
  readonly identity: string;
  readonly label: string;
  readonly excerpt: string;
  readonly occurredAt?: string;
  readonly redacted: boolean;
}

export interface LearningPrimitive {
  readonly id: string;
  readonly kind: LearningPrimitiveKind;
  readonly group: LearningPrimitiveGroup;
  readonly status: string;
  readonly tone: "neutral" | "positive" | "active" | "pending" | "negative";
  readonly title: string;
  readonly summary: string;
  readonly occurredAt?: string;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly capabilityId?: string;
  readonly capabilityRevisionId?: string;
  readonly capabilityBundleDigest?: string;
  readonly capabilityBindingRevision?: number;
  readonly capabilityFacets?: readonly CapabilityFacet[];
  readonly capabilityState?: "active" | "paused";
  readonly capabilityActivationMode?: "relevant" | "always";
  readonly capabilityScope?: "global" | "project" | "session";
  readonly gateRequestId?: string;
  readonly evidence: readonly string[];
  readonly evidencePreviews: readonly LearningEvidencePreview[];
  readonly consideredEvidenceCount: number;
  readonly consideredEvidencePreviews: readonly LearningEvidencePreview[];
  readonly relations: readonly LearningRelation[];
  readonly detailSections: readonly LearningDetailSection[];
  /** Bounded, sensitivity-aware projection of the authoritative record. */
  readonly rawJson: string;
}

export interface LearningAuditSnapshot {
  readonly projectId: string;
  readonly sessionId: string;
  readonly generatedAt: string;
  readonly primitives: readonly LearningPrimitive[];
  readonly reflection: ReflectionStatus;
}

/** When reflection looks at turns, and what its last pass did. */
export interface ReflectionStatus {
  readonly mode: "scheduled" | "per-turn";
  /** Settled turns that no completed pass covered yet. */
  readonly newTurns: number;
  /** Missing while its trigger is off or gone, and while triggers are paused. */
  readonly nextRun?: string;
  readonly lastPass?: {
    readonly finishedAt: string;
    /** How many turns it covered. */
    readonly turns: number;
    readonly sessionId: string;
    /** What it said it changed. Missing when it changed nothing. */
    readonly report?: string;
  };
}

/** A started pass works in a session of its own. */
export type ReflectResult =
  | { readonly status: "nothing_new" }
  | { readonly status: "started"; readonly sessionId: string; readonly turns: number };

export type CapabilityManagementIntent =
  | { readonly type: "pause"; readonly capabilityId: string; readonly expectedBindingRevision: number }
  | { readonly type: "resume"; readonly capabilityId: string; readonly expectedBindingRevision: number }
  | {
      readonly type: "set-activation-mode";
      readonly capabilityId: string;
      readonly mode: "relevant" | "always";
      readonly expectedBindingRevision: number;
    }
  | {
      readonly type: "set-scope";
      readonly capabilityId: string;
      readonly scope: "global";
      readonly expectedBindingRevision: number;
    }
  | {
      readonly type: "set-scope";
      readonly capabilityId: string;
      /** Only this session, or every session of its project. */
      readonly scope: "session" | "project";
      readonly sessionId: string;
      readonly expectedBindingRevision: number;
    }
  | {
      readonly type: "restore";
      readonly capabilityId: string;
      readonly target: {
        readonly kind: "capability_revision";
        readonly capabilityId: string;
        readonly capabilityRevisionId: string;
        readonly bundleDigest: string;
      };
      readonly expectedBindingRevision: number;
    }
  | { readonly type: "approve"; readonly gateRequestId: string }
  | { readonly type: "deny"; readonly gateRequestId: string }
  | { readonly type: "change"; readonly gateRequestId: string; readonly instruction: string };

export interface CapabilityManagementResult {
  readonly status: "activated" | "revised" | "pending" | "paused" | "restored" | "binding_changed" | "stale";
  readonly capabilityId: string;
  readonly message: string;
}
