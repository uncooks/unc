import { z } from "zod";
import {
  abandonedClosureCauseSchema,
  errorClosureCauseSchema,
  successClosureCauseSchema,
} from "@/lib/task-state/axes";

const entityIdSchema = z.string().min(1).max(255);
const cycleSchema = z.number().int().positive();
const executionGenerationSchema = z.number().int().nonnegative();
const turnEpochSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const gitShaSchema = z.string().regex(/^[0-9a-f]{7,64}$/i, "expected a Git object id");

export const lifecycleSubjectKindEnum = ["task", "agent"] as const;
export type LifecycleSubjectKind = (typeof lifecycleSubjectKindEnum)[number];

const taskCycleFields = { cycle: cycleSchema } as const;
const planFields = { ...taskCycleFields, planId: entityIdSchema } as const;
const resultAttemptFields = {
  ...taskCycleFields,
  resultId: entityIdSchema,
  attemptId: entityIdSchema,
} as const;

const taskCreatedSchema = z.object({ type: z.literal("TaskCreated"), ...taskCycleFields }).strict();
export const browserCommandMetadataSchema = z
  .object({
    actorId: z.string().min(1),
    requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const taskExecutionPausedSchema = z
  .object({
    type: z.literal("TaskExecutionPaused"),
    ...taskCycleFields,
    userId: entityIdSchema,
    command: browserCommandMetadataSchema.optional(),
  })
  .strict();
const taskExecutionResumedSchema = z
  .object({
    type: z.literal("TaskExecutionResumed"),
    ...taskCycleFields,
    userId: entityIdSchema,
    command: browserCommandMetadataSchema.optional(),
  })
  .strict();

const taskPlanningStartedSchema = z
  .object({
    type: z.literal("TaskPlanningStarted"),
    command: browserCommandMetadataSchema.optional(),
    ...taskCycleFields,
  })
  .strict();
export const replanningInstructionsSchema = z
  .string()
  .refine(
    (text) => text.trim().length > 0 && new TextEncoder().encode(text).length <= 6 * 1024,
    "Provide instructions of at most 6 KiB",
  );
/** The parent coordinator that returned a direct child to planning through `ask_child`. */
const replanningParentRequestSchema = z
  .object({
    parentTaskId: entityIdSchema,
    agentId: z.number().int().positive(),
    /** The child's mirror question that carries the parent's reason. */
    questionTodoId: entityIdSchema,
  })
  .strict();
/** A user names `userId` and `instructions`; a parent names `parentRequest` and neither. */
const replanningRequesterFields = {
  userId: entityIdSchema.optional(),
  instructions: replanningInstructionsSchema.optional(),
  parentRequest: replanningParentRequestSchema.optional(),
} as const;
function hasOneReplanningRequester(payload: {
  userId?: string;
  instructions?: string;
  parentRequest?: z.infer<typeof replanningParentRequestSchema>;
}): boolean {
  return payload.parentRequest === undefined
    ? payload.userId !== undefined && payload.instructions !== undefined
    : payload.userId === undefined && payload.instructions === undefined;
}
const REPLANNING_REQUESTER_MESSAGE =
  "Replanning names either a user with instructions or a parent request";
const taskReplanningRequestedSchema = z
  .object({
    type: z.literal("TaskReplanningRequested"),
    ...planFields,
    ...replanningRequesterFields,
  })
  .strict()
  .refine(hasOneReplanningRequester, REPLANNING_REQUESTER_MESSAGE);
const taskFollowupPlanningRequestedSchema = z
  .object({
    type: z.literal("TaskFollowupPlanningRequested"),
    ...taskCycleFields,
    reopenedEventId: entityIdSchema,
    ...replanningRequesterFields,
  })
  .strict()
  .refine(hasOneReplanningRequester, REPLANNING_REQUESTER_MESSAGE);
const taskExecutionStartedSchema = z
  .object({
    type: z.literal("TaskExecutionStarted"),
    command: browserCommandMetadataSchema.optional(),
    ...taskCycleFields,
    planId: entityIdSchema.nullable(),
  })
  .strict();
const taskAssessmentStartedSchema = z
  .object({
    type: z.literal("TaskAssessmentStarted"),
    ...taskCycleFields,
    resultId: entityIdSchema.nullable(),
    goalProgress: z
      .object({
        commandId: entityIdSchema,
        requestHash: z.string().regex(/^[0-9a-f]{64}$/),
        note: z.string().min(1).max(32768),
      })
      .strict()
      .optional(),
  })
  .strict();
const goalChildCancellationRecordedSchema = z
  .object({
    type: z.literal("GoalChildCancellationRecorded"),
    ...taskCycleFields,
    commandId: entityIdSchema,
    requestHash: z.string().regex(/^[0-9a-f]{64}$/),
    childTaskId: entityIdSchema,
    disposition: z.enum(["cancelled", "failed_child_retired"]),
  })
  .strict();
const taskBecameDormantSchema = z
  .object({
    type: z.literal("TaskBecameDormant"),
    ...taskCycleFields,
    phase: z.enum(["execute", "assess"]),
  })
  .strict();
const taskResumedSchema = z
  .object({
    type: z.literal("TaskResumed"),
    ...taskCycleFields,
    dormantEventId: z.ulid().nullable(),
    phase: z.enum(["execute", "assess"]),
  })
  .strict();
/** A released deliverable assessment restarts its coordinator in place, staying in review. */
const taskAssessmentWokenSchema = z
  .object({
    type: z.literal("TaskAssessmentWoken"),
    ...taskCycleFields,
  })
  .strict();
const taskRepositoryMergeObservedSchema = z
  .object({
    type: z.literal("TaskRepositoryMergeObserved"),
    ...taskCycleFields,
    sourceReceiptId: entityIdSchema,
    provider: z.enum(["github", "gitlab"]),
    providerPullRequestId: z.string().min(1),
    headBranch: z.string().min(1),
    terminalHeadSha: gitShaSchema,
    mergeSha: gitShaSchema,
  })
  .strict();
/**
 * The accepted Result a member close names as the task's final Result. It may
 * belong to an earlier cycle (a follow-up reopened after acceptance); the
 * winning-Result resolver trusts an earlier-cycle Result only through this.
 */
export const closingResultSchema = z
  .object({
    ...resultAttemptFields,
    reviewId: entityIdSchema,
  })
  .strict();
export type ClosingResult = z.infer<typeof closingResultSchema>;

const taskCompletedSchema = z
  .object({
    type: z.literal("TaskCompleted"),
    command: browserCommandMetadataSchema.optional(),
    ...taskCycleFields,
    cause: successClosureCauseSchema,
    providerOccurredAt: z.iso.datetime().optional(),
    closingResult: closingResultSchema.optional(),
  })
  .strict();
const taskCancelledSchema = z
  .object({
    type: z.literal("TaskCancelled"),
    ...taskCycleFields,
    codeTargetRecoveryReopen: z.literal(true).optional(),
    cause: abandonedClosureCauseSchema,
    providerOccurredAt: z.iso.datetime().optional(),
  })
  .strict();
const taskFailedSchema = z
  .object({
    type: z.literal("TaskFailed"),
    ...taskCycleFields,
    cause: errorClosureCauseSchema,
    failureReason: z.string().min(1).max(2000).optional(),
  })
  .strict();
const taskReopenedSchema = z
  .object({
    type: z.literal("TaskReopened"),
    codeTargetRecoveryClosedEventId: z.ulid().optional(),
    previousCycle: cycleSchema,
    cycle: cycleSchema,
  })
  .strict()
  .refine((value) => value.cycle === value.previousCycle + 1, {
    path: ["cycle"],
    message: "cycle must immediately follow previousCycle",
  });

const planSubmittedSchema = z.object({ type: z.literal("PlanSubmitted"), ...planFields }).strict();
const planApprovedSchema = z
  .object({
    type: z.literal("PlanApproved"),
    command: browserCommandMetadataSchema.optional(),
    ...planFields,
  })
  .strict();
const planRejectedSchema = z
  .object({
    type: z.literal("PlanRejected"),
    command: browserCommandMetadataSchema.optional(),
    ...planFields,
  })
  .strict();

const planValidationFields = {
  ...planFields,
  roundId: entityIdSchema,
} as const;
const resultValidationOwnerSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("result"),
      resultId: entityIdSchema,
      attemptId: entityIdSchema,
    })
    .strict(),
  z.object({ kind: z.literal("repository_head"), headSha: gitShaSchema }).strict(),
]);
const resultValidationFields = {
  ...taskCycleFields,
  roundId: entityIdSchema,
  owner: resultValidationOwnerSchema,
} as const;
const planValidationStartedSchema = z
  .object({ type: z.literal("PlanValidationStarted"), ...planValidationFields })
  .strict();
const planValidationCompletedSchema = z
  .object({
    type: z.literal("PlanValidationCompleted"),
    ...planValidationFields,
  })
  .strict();
const planValidationErroredSchema = z
  .object({ type: z.literal("PlanValidationErrored"), ...planValidationFields })
  .strict();
const planValidationCancelledSchema = z
  .object({ type: z.literal("PlanValidationCancelled"), ...planValidationFields })
  .strict();
const resultValidationStartedSchema = z
  .object({ type: z.literal("ResultValidationStarted"), ...resultValidationFields })
  .strict();
const resultValidationCompletedSchema = z
  .object({
    type: z.literal("ResultValidationCompleted"),
    ...resultValidationFields,
  })
  .strict();
const resultValidationErroredSchema = z
  .object({ type: z.literal("ResultValidationErrored"), ...resultValidationFields })
  .strict();
const resultValidationCancelledSchema = z
  .object({ type: z.literal("ResultValidationCancelled"), ...resultValidationFields })
  .strict();
const validationUnavailableSchema = z
  .object({
    type: z.literal("ValidationUnavailable"),
    cycle: cycleSchema,
    roundId: entityIdSchema.nullable(),
    owner: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("plan"), planId: entityIdSchema }).strict(),
      ...resultValidationOwnerSchema.options,
    ]),
    reason: z.string().min(1).max(1_000),
    /** Set when a project member ended the round (cancel, or automatic validation turned off). */
    cause: z.literal("member").optional(),
  })
  .strict();

/** Round-cancellation reasons a member's own action writes. */
export const MEMBER_VALIDATION_CANCEL_REASONS = {
  cancelled: "Validation cancelled by a project member.",
  effortOff: "Validation cancelled because automatic validation was turned off.",
} as const;

const memberCancelReasons: ReadonlySet<string> = new Set(
  Object.values(MEMBER_VALIDATION_CANCEL_REASONS),
);

/**
 * Whether a `ValidationUnavailable` fact records a member ending the round.
 * A fact without `cause` is recognised by its exact member reason.
 */
export function isMemberValidationCancellation(fact: {
  reason: string;
  cause?: "member";
}): boolean {
  return fact.cause === "member" || memberCancelReasons.has(fact.reason);
}

const roundSettledSchema = z
  .object({
    type: z.literal("RoundSettled"),
    cycle: cycleSchema,
    roundId: entityIdSchema,
    target: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("plan"), planId: entityIdSchema }).strict(),
      z
        .object({
          kind: z.literal("result"),
          resultId: entityIdSchema,
          attemptId: entityIdSchema,
        })
        .strict(),
    ]),
    planApprovalOwner: z.enum(["automatic", "user", "goalie", "parent"]).nullable(),
    reason: z.string().min(1).max(1_000),
  })
  .strict();

const resultSubmittedSchema = z
  .object({ type: z.literal("ResultSubmitted"), ...resultAttemptFields })
  .strict();
const resultInvalidatedSchema = z
  .object({
    type: z.literal("ResultInvalidated"),
    ...resultAttemptFields,
    itemId: entityIdSchema.optional(),
  })
  .strict();
const resultChangesRequestedSchema = z
  .object({
    type: z.literal("ResultChangesRequested"),
    ...resultAttemptFields,
    reviewId: entityIdSchema,
  })
  .strict();
const resultReadyForReviewSchema = z
  .object({ type: z.literal("ResultReadyForReview"), ...resultAttemptFields })
  .strict();
const resultAcceptedSchema = z
  .object({
    type: z.literal("ResultAccepted"),
    ...resultAttemptFields,
    reviewId: entityIdSchema,
  })
  .strict();
const resultRejectedSchema = z
  .object({
    type: z.literal("ResultRejected"),
    ...resultAttemptFields,
    decision: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("review"), reviewId: entityIdSchema }).strict(),
      z.object({ kind: z.literal("validation"), validationId: entityIdSchema }).strict(),
    ]),
  })
  .strict();
const resultPublicationRequestedSchema = z
  .object({
    type: z.literal("ResultPublicationRequested"),
    ...resultAttemptFields,
    itemId: entityIdSchema,
  })
  .strict();
const resultPublishedSchema = z
  .object({
    type: z.literal("ResultPublished"),
    ...resultAttemptFields,
    itemId: entityIdSchema,
    publicationId: entityIdSchema,
  })
  .strict();
const resultPublicationFailedSchema = z
  .object({
    type: z.literal("ResultPublicationFailed"),
    ...resultAttemptFields,
    itemId: entityIdSchema,
    reason: z.string().min(1).max(1_000),
  })
  .strict();

export const taskLifecycleEventPayloadSchema = z.discriminatedUnion("type", [
  taskCreatedSchema,
  taskExecutionPausedSchema,
  taskExecutionResumedSchema,
  taskPlanningStartedSchema,
  taskReplanningRequestedSchema,
  taskFollowupPlanningRequestedSchema,
  taskExecutionStartedSchema,
  taskAssessmentStartedSchema,
  goalChildCancellationRecordedSchema,
  taskBecameDormantSchema,
  taskResumedSchema,
  taskAssessmentWokenSchema,
  taskRepositoryMergeObservedSchema,
  taskCompletedSchema,
  taskCancelledSchema,
  taskFailedSchema,
  taskReopenedSchema,
  planSubmittedSchema,
  planApprovedSchema,
  planRejectedSchema,
  planValidationStartedSchema,
  planValidationCompletedSchema,
  planValidationErroredSchema,
  planValidationCancelledSchema,
  resultValidationStartedSchema,
  resultValidationCompletedSchema,
  resultValidationErroredSchema,
  resultValidationCancelledSchema,
  validationUnavailableSchema,
  roundSettledSchema,
  resultSubmittedSchema,
  resultInvalidatedSchema,
  resultChangesRequestedSchema,
  resultReadyForReviewSchema,
  resultAcceptedSchema,
  resultRejectedSchema,
  resultPublicationRequestedSchema,
  resultPublishedSchema,
  resultPublicationFailedSchema,
]);

export type TaskLifecycleEventPayload = z.infer<typeof taskLifecycleEventPayloadSchema>;

const agentIdentityFields = {
  agentId: z.number().int().positive(),
  executionGeneration: executionGenerationSchema,
} as const;
const agentProcessFields = {
  ...agentIdentityFields,
  runtimeId: entityIdSchema,
  spawnIncarnationId: z.uuid().nullable(),
  /** Control-plane stream authority may journal a fact while forbidding projection/effects. */
  streamObsoleteReason: z.string().min(1).max(500).optional(),
} as const;

const agentLifecycleEventPayloadUnionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("AgentLifecycleCreated"), ...agentIdentityFields }).strict(),
  z
    .object({
      type: z.literal("AgentLifecycleUserReset"),
      ...agentIdentityFields,
      runtimeId: entityIdSchema.nullable(),
      spawnIncarnationId: z.uuid().nullable(),
      reason: z.enum([
        "nudge_loop",
        "spawn_failed",
        "repo_not_ready",
        "code_target_spawn_refused",
        "restart_loop",
      ]),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleSpawnRequested"),
      ...agentProcessFields,
      replacesStoppedIncarnationId: z.uuid().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleWakeRequested"),
      ...agentProcessFields,
      reason: z.string().min(1).max(500),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleStopRequested"),
      command: browserCommandMetadataSchema.optional(),
      ...agentProcessFields,
      reason: z.string().min(1).max(500),
      state: z.literal("unknown").optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleSpawned"),
      ...agentProcessFields,
      pid: z.number().int().nonnegative().max(2_147_483_647),
      turnEpoch: turnEpochSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleStateChanged"),
      ...agentProcessFields,
      runtimeId: entityIdSchema.nullable(),
      turnEpoch: turnEpochSchema,
      state: z.enum(["idle", "working", "errored", "dreaming", "unknown"]),
      runtimeObservedAt: z.iso.datetime().optional(),
      stateSource: z.literal("control_plane").optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleExited"),
      ...agentProcessFields,
      exitCode: z.number().int().nullable(),
      signal: z.string().min(1).max(64).nullable(),
      reason: z.enum(["clean", "stopped", "error"]),
      state: z.enum(["unknown", "errored"]).optional(),
      priorState: z.enum(["idle", "working", "errored", "dreaming", "unknown"]).optional(),
      runtimeObservedAt: z.iso.datetime().optional(),
      /** The exit arrived from a runtime instance that announced `RuntimeDraining`. */
      runtimeDraining: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleSpawnFailed"),
      ...agentProcessFields,
      error: z.string().min(1).max(1_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleHeartbeatTimedOut"),
      ...agentProcessFields,
      lastActivityAt: z.iso.datetime(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleInactivityObserved"),
      ...agentProcessFields,
      lastActivityAt: z.iso.datetime(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleDisconnected"),
      ...agentProcessFields,
      state: z.enum(["unknown", "errored"]).optional(),
      runtimeObservedAt: z.iso.datetime().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentLifecycleReconciled"),
      /** Snapshot absence, not a deferred Starting process with no pid. */
      processAbsent: z.boolean().optional(),
      ...agentProcessFields,
      state: z.enum(["idle", "working", "errored", "dreaming", "unknown"]),
      pid: z.number().int().nonnegative().max(2_147_483_647).nullable(),
      turnEpoch: turnEpochSchema.nullable(),
      runtimeObservedState: z.enum(["idle", "working", "errored", "dreaming", "unknown"]),
      runtimeObservedTurnEpoch: turnEpochSchema.nullable(),
      runtimeObservedAt: z.iso.datetime(),
    })
    .strict(),
  z
    .object({
      type: z.literal("WorktreeChanged"),
      ...agentProcessFields,
      dirty: z.boolean(),
      changedFileCount: z.number().int().nonnegative(),
      /**
       * Where the assigned branch ref pointed when the poll ran. Recorded
       * because the invalidation committed in the same transaction is decided
       * from it, and because Result submission reads these rows back to check
       * whether the ref moved between its probe and its own transaction.
       */
      assignedBranch: z.string().min(1).max(512).optional(),
      assignedBranchHead: z.string().min(7).max(64).optional(),
      uncommittedOnly: z.literal(true),
      summaryOnly: z.boolean().optional(),
      streamEpoch: z.uuid().optional(),
      stateSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      observedAt: z.iso.datetime().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("CommitDetected"),
      ...agentProcessFields,
      sha: gitShaSchema,
      branch: z.string().min(1).max(512),
      message: z.string().max(1_000),
      changedFileCount: z.number().int().nonnegative(),
      streamEpoch: z.uuid().optional(),
      stateSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      observedAt: z.iso.datetime().optional(),
    })
    .strict(),
]);

export const agentLifecycleEventPayloadSchema = agentLifecycleEventPayloadUnionSchema.superRefine(
  (payload, context) => {
    if (
      payload.type === "AgentLifecycleStateChanged" &&
      payload.runtimeId === null &&
      payload.stateSource !== "control_plane"
    ) {
      context.addIssue({
        code: "custom",
        path: ["runtimeId"],
        message: "runtime observations require a runtime identity",
      });
    }
    if (
      payload.type !== "AgentLifecycleCreated" &&
      payload.spawnIncarnationId === null &&
      payload.executionGeneration !== 0 &&
      !(payload.type === "AgentLifecycleReconciled" && payload.streamObsoleteReason)
    ) {
      context.addIssue({
        code: "custom",
        path: ["spawnIncarnationId"],
        message: "only generation 0 lifecycle facts may omit the process incarnation",
      });
    }
  },
);
export type AgentLifecycleEventPayload = z.infer<typeof agentLifecycleEventPayloadSchema>;

export const lifecycleEventPayloadSchema = z.union([
  taskLifecycleEventPayloadSchema,
  agentLifecycleEventPayloadSchema,
]);
export type LifecycleEventPayload = z.infer<typeof lifecycleEventPayloadSchema>;

export function isTaskLifecycleEventPayload(
  payload: Readonly<{ type: string }>,
): payload is TaskLifecycleEventPayload {
  return taskLifecycleEventPayloadSchema.safeParse(payload).success;
}

export function isAgentLifecycleEventPayload(
  payload: Readonly<{ type: string }>,
): payload is AgentLifecycleEventPayload {
  return agentLifecycleEventPayloadSchema.safeParse(payload).success;
}

export function isLifecycleEventPayload(
  payload: Readonly<{ type: string }>,
): payload is LifecycleEventPayload {
  return isTaskLifecycleEventPayload(payload) || isAgentLifecycleEventPayload(payload);
}

/**
 * The `events.event_type` values of every lifecycle payload.
 *
 * These rows are journaled for audit and replay but never reach a chat client:
 * `uiEventWireFromRowOrNull` drops them from the `/ws/ui` wire. Anything that
 * computes what the browser is streaming toward — `resolveLatestEventId`, above
 * all — must exclude them, or it names a catch-up target that never arrives.
 *
 * Derived from the unions rather than restated, so a new lifecycle event is
 * declared once and every consumer of this list follows.
 */
export const LIFECYCLE_EVENT_TYPES: readonly string[] = [
  ...taskLifecycleEventPayloadSchema.options,
  ...agentLifecycleEventPayloadUnionSchema.options,
].map((member) => member.shape.type.value);
