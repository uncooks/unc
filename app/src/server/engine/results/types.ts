import type { JsonValue } from "@/lib/json-value";
import { z } from "zod";
import type {
  ResultAttemptState,
  ResultItemRole,
  ResultItemType,
  TaskDeliveryCode,
  TaskResultRequirement,
  FindingDecision,
  FindingDecisionActorKind,
  ValidationFindingDecision,
  ValidationFindingClosedReason,
  ValidationFindingDecisionStatus,
  ValidationFindingStatus,
  ValidationRoundStatus,
  ValidationStatus,
} from "@/server/db/schema";

export type ResultPrimaryKind = "repository" | "goal_child" | "explicit" | "itemless";

export interface ResultPolicy {
  requirement: TaskResultRequirement;
  /** Effective memory routing, including unsettled overlay heads. */
  stagesMemory?: boolean;
  /** A lease-owned repair cycle requires neither a Result nor another merge. */
  memoryRepairOnly?: boolean;
  deliveryCode: TaskDeliveryCode;
  primaryKind: ResultPrimaryKind;
  autonomous: boolean;
  conversation: boolean;
  goalParent: boolean;
  validationRequired: boolean;
  validationDispatchable: boolean;
}

export interface ResultSubmissionRequest {
  commandId: string;
  summary: string;
  include: readonly string[];
  /** Documents of the previous attempt to leave out of a resubmission. */
  exclude?: readonly string[];
}

export interface RepositoryResultObservation {
  kind: "repository_snapshot" | "goal_child_snapshot";
  sourceArtifactId?: string;
  branch: string;
  headSha: string;
  provider: string | null;
  prNumber: number | null;
  prUrl: string | null;
  mergeCommitSha: string | null;
  providerReceipt: Readonly<Record<string, JsonValue>> | null;
  /**
   * The temporal fence for this attempt: signals at or below it were observed
   * before the Result froze, so their heads are history rather than a
   * contradiction.
   *
   * `source` records which one we got. `runtime` is the runtime's own
   * EMITTED-signal high-water, read by `WorktreeStatus` before its git probe,
   * and it is the only one that can fence a signal still in flight.
   * `control_plane` is the coordinator's own applied sequence, used when the
   * probe could not answer. It lags by an unbounded amount, which only admits
   * more: every later coordinator observation still lands above it. Diagnostic only: the predicate reads
   * the same three fields either way.
   */
  runtimeStreamBarrier?: {
    source: "runtime" | "control_plane";
    runtimeId: string;
    streamEpoch: string | null;
    stateSequenceHighWater: number;
  } | null;
}

export interface FrozenResultItem {
  ref: string;
  position: number;
  type: ResultItemType;
  role: ResultItemRole;
  title: string;
  displayMetadata: Readonly<Record<string, JsonValue>>;
  source?: "source unavailable";
}

export interface ResultItemRefView {
  ref: string;
  type: ResultItemType;
  title: string;
}

export interface ResultValidationRefView {
  ref: string;
  type: "validation";
  title: string;
  status: ValidationStatus;
  roundStatus: ValidationRoundStatus | null;
  findingCount: number;
  openFindingCount: number;
  decisionStatus: ValidationFindingDecisionStatus;
}

export interface ResultRefListRemainder {
  more: number;
}

export interface ResultRefView {
  resultRef: string;
  resultState: "open" | "accepted" | "cancelled";
  attemptRef: string;
  attemptState: ResultAttemptState;
  items: readonly (ResultItemRefView | ResultRefListRemainder)[];
  validations: readonly (ResultValidationRefView | ResultRefListRemainder)[];
}

const resultPublicationDesignationSchema = z
  .object({
    id: z.string().min(1),
    provider: z.enum(["github", "gitlab"]),
    pullRequestId: z.string().min(1),
    pullRequestNumber: z.number().int().positive(),
    pullRequestUrl: z.url(),
    baseBranch: z.string().min(1),
    headBranch: z.string().min(1),
    submittedHeadSha: z.string().regex(/^[0-9a-f]{40}$/i),
  })
  .strict();

export const resultPublicationViewSchema = z.discriminatedUnion("state", [
  z
    .object({
      attemptId: z.string().min(1),
      state: z.literal("not_applicable"),
      retryable: z.literal(false),
      failure: z.null(),
      designation: z.null(),
    })
    .strict(),
  z
    .object({
      attemptId: z.string().min(1),
      state: z.literal("pending"),
      retryable: z.literal(false),
      failure: z.null(),
      designation: z.null(),
    })
    .strict(),
  z
    .object({
      attemptId: z.string().min(1),
      state: z.literal("failed"),
      retryable: z.boolean(),
      retryBlockedReason: z.string().min(1).optional(),
      failure: z.string().min(1),
      designation: z.null(),
    })
    .strict(),
  z
    .object({
      attemptId: z.string().min(1),
      state: z.literal("designated"),
      retryable: z.literal(false),
      failure: z.null(),
      designation: resultPublicationDesignationSchema,
    })
    .strict(),
]);

export type ResultPublicationView = z.infer<typeof resultPublicationViewSchema>;
type WithAttemptRef<T> = T extends { attemptId: string }
  ? Omit<T, "attemptId"> & { attemptRef: string }
  : never;
export type ResultAttemptPublicationView = WithAttemptRef<ResultPublicationView>;

export interface ResultAttemptView {
  /** Opaque database id. Non-enumerable on loaded views. */
  resultId: string;
  resultRef: string;
  resultState: "open" | "accepted" | "cancelled";
  /** Opaque database id. Non-enumerable on loaded views. */
  attemptId: string;
  attemptRef: string;
  attemptNumber: number;
  attemptState: ResultAttemptState;
  summary: string;
  items: readonly FrozenResultItem[];
  publication: ResultAttemptPublicationView;
  validation: {
    hidden: boolean;
    required: boolean;
    status:
      | "not_required"
      | "pending"
      | "running"
      | "passed"
      | "failed"
      | "cancelled"
      | "unavailable";
    validationRef: string | null;
    validationRefs: string[];
    planStatus: "none" | "awaiting_plan" | "queued" | "running" | "terminal";
  };
  goalReviewAudit: {
    reviewId: string | null;
    attemptRef: string;
    submittedHeadSha: string;
    acceptedHeadSha: string | null;
    goalMergeSha: string | null;
    planStatus: "awaiting_plan" | "queued" | "running" | "terminal";
    infrastructureReason: string | null;
    validationRefs: string[];
    requests: {
      position: number;
      topic: string;
      businessFlow: string;
      status: "queued" | "running" | "completed" | "unable";
      unableCode: string | null;
      unableReason: string | null;
      validationRef: string | null;
      validationStatus: "running" | "completed" | "cancelled" | "errored" | null;
    }[];
    findings: {
      ref: string;
      validationRef: string;
      attemptRef: string | null;
      submittedHeadSha: string | null;
      position: number;
      severity: "BLOCKER" | "MAJOR" | "MINOR";
      title: string;
      detail: string | null;
      path: string | null;
      artifactRefs: string[];
      status: ValidationFindingStatus | null;
      closedReason: ValidationFindingClosedReason | null;
      decisionOwnerRef: string;
      disposition: ValidationFindingDecision | null;
      decisionStatus: ValidationFindingDecisionStatus | null;
      rationale: string | null;
      authorizedChange: string | null;
      decisionHistory: {
        id: string;
        seq: number;
        decision: FindingDecision;
        comment: string | null;
        authorizedChange: string | null;
        actor: {
          kind: FindingDecisionActorKind;
          userId: string | null;
          agentId: number | null;
          identity: string;
        };
        createdAt: Date;
      }[];
    }[];
    authorizedChanges: {
      findingRef: string;
      change: string;
      decision: FindingDecision;
      actor: {
        kind: FindingDecisionActorKind;
        userId: string | null;
        agentId: number | null;
        identity: string;
      };
    }[];
    repairs: {
      sourceKind: "validation_finding" | "merge_conflict";
      sourceRef: string | null;
      position: number;
      intendedBehavior: string;
      failingFlow: string;
      acceptanceCheck: string;
      artifactRefs: string[];
    }[];
  } | null;
  goalRepairPacket: {
    sourceKind: "validation_finding" | "merge_conflict";
    sourceRef: string | null;
    position: number;
    intendedBehavior: string;
    failingFlow: string;
    acceptanceCheck: string;
    artifactRefs: string[];
  }[];
  review: "accepted" | "changes_requested" | "awaiting_validation" | "awaiting_review";
}
