import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { legacyParkSchema } from "@/server/git/verified-repository-owner";
import { forgeItemIntentSchema, forgeProviderSchema } from "@/server/integrations/forge/contracts";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { TaskOwnerMutationConflictError } from "./owner-mutation-conflict-error";
export { TaskOwnerMutationConflictError } from "./owner-mutation-conflict-error";
import { forgeSourceSchema } from "@/server/git/source-authority-schema";
import {
  effectiveGitRepoUrlSchema,
  repositoryOwnerMatchesEndpoint,
  verifiedRepositoryOwnerSchema,
} from "@/server/git/verified-repository-owner";
import { taskExecutionPolicySchema } from "@/lib/task-policy";
import {
  clearedSpawnReservationValues,
  endedSpawnReservationValues,
} from "@/server/engine/spawn-reservation";
import { strandedRepairEpisodeValues } from "@/server/scheduler/stranded-retry";
import { demandArtifactCi } from "@/server/integrations/forge/ci-demand";
import { markChannelStatusDirty } from "@/server/integrations/outbound/status-snapshot";
import { OwnerContext, insertAgentOwner } from "./owner-context";
import {
  armTaskDataRetention,
  armConversationRetention,
} from "@/server/scheduler/due-work-producers";
import {
  collectNotificationPublicationKeys,
  resolveNotificationSubjects,
} from "@/server/notifications/notifications";
import { isDeepStrictEqual } from "node:util";
import { and, eq, getColumnTable, isNull, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { AGENT_ERROR_KINDS, AGENT_RETRY_REASONS } from "@/lib/agent-error-kind";
import {
  agentStateEnum,
  agents,
  artifacts,
  planApprovalEnum,
  plans,
  taskEffects,
  tasks,
  todos,
  validationPurposeEnum,
  validationRequesterKindEnum,
  validationStatusEnum,
  validations,
} from "@/server/db/schema";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { dbNow } from "@/server/db/sql-clock";
import { logStateDecision } from "@/server/logging/state-decisions";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { agentConfigSchema } from "@/server/runtime/protocol";
import type { Tx } from "@/server/task-state/tx";
import {
  AGENT_COLUMN_SOURCES,
  type AgentColumn,
  type TaskEntityDependencySource,
} from "@/server/task-state/entity-dependencies";
import {
  assertExactJsonBytes,
  cloneInertInput,
  MAX_OWNER_MUTATIONS,
  type InertInputRecord,
  type InertInputValue,
  type RuntimeInputValue,
} from "@/server/task-state/inert-input";

const nonblankIdSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "expected nonblank id");
const nullableIdSchema = nonblankIdSchema.nullable();
const validDateSchema = z
  .date()
  .refine((value) => Number.isFinite(value.getTime()), "expected valid Date")
  // Date's mutator methods ignore Object.freeze; detach decoded values from caller-owned instances.
  .transform((value) => new Date(value.getTime()));
const nullableDateSchema = validDateSchema.nullable();

/** Detach a date before it enters the canonical owner-mutation serializer. */
export function canonicalOwnerMutationDate(value: Date): Date;
export function canonicalOwnerMutationDate(value: Date | null): Date | null;
export function canonicalOwnerMutationDate(value: Date | null): Date | null {
  return value === null ? null : new Date(value.getTime());
}

const INT32_MAX = 2_147_483_647;
const nonnegativeInt32Schema = z.number().int().min(0).max(INT32_MAX);
const positiveInt32Schema = z.number().int().min(1).max(INT32_MAX);
const nonnegativeSafeIntegerSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const slackModalPendingAnswerSchema = z
  .object({
    answers: z.array(z.string()).readonly(),
    byUserId: nonblankIdSchema,
    byUserName: z.string(),
    submittedAtMs: nonnegativeSafeIntegerSchema,
    humanSubmittedAtMs: nonnegativeSafeIntegerSchema.optional(),
    via: z.literal("slack"),
    attempted: z.boolean().optional(),
    delivered: z.boolean().optional(),
  })
  .strict();

const pendingAnswerSchema = slackModalPendingAnswerSchema;

const agentLiveTransitionRouteSchema = z.enum([
  "runtime_spawn_dispatch",
  "runtime_state_signal",
  "active_agents_snapshot",
  "conversation_wake_recovery",
  "quota_resume",
]);
const LIVE_AGENT_MUTATION_STATES: readonly string[] = ["idle", "working", "dreaming"];

const nonEmptyChanges = <Schema extends z.ZodRawShape>(shape: Schema) =>
  z
    .object(shape)
    .strict()
    .refine((value) => Object.keys(value).length > 0, "owner mutation changes must not be empty");

const taskChangesSchema = nonEmptyChanges({
  runtimeId: nullableIdSchema.optional(),
  dormantReleasedAt: nullableDateSchema.optional(),
  executionPolicy: taskExecutionPolicySchema.optional(),
  requirePlanApproval: z.boolean().optional(),
  deliveryCode: z.enum(["required", "not_required"]).optional(),
  resultRequirement: z.enum(["required", "optional"]).optional(),
  dormancyStartedAt: nullableDateSchema.optional(),
  dormancyBlockedReason: z.string().nullable().optional(),
  ciGreenNotifiedAt: nullableDateSchema.optional(),
  goalMilestoneNotifiedAt: nullableDateSchema.optional(),
  progressPct: z.number().int().min(0).max(100).nullable().optional(),
  progressNote: z.string().nullable().optional(),
  errorArchivedAt: nullableDateSchema.optional(),
  replacementSourceAttemptId: nullableIdSchema.optional(),
  goalTaskId: nullableIdSchema.optional(),
  relatedTaskId: nullableIdSchema.optional(),
  promotedToBacklogAt: nullableDateSchema.optional(),
});

const planChangesSchema = nonEmptyChanges({
  approvalStatus: z.enum(planApprovalEnum).optional(),
  isCurrent: z.boolean().optional(),
  updatedAt: validDateSchema.optional(),
});

const planCreateValuesSchema = z
  .object({
    content: z.string(),
    approvalStatus: z.enum(planApprovalEnum),
    cycle: positiveInt32Schema,
    revision: positiveInt32Schema,
    isCurrent: z.boolean(),
  })
  .strict();

const validationCreateValuesSchema = z
  .object({
    projectId: nonblankIdSchema,
    number: positiveInt32Schema,
    planId: nullableIdSchema,
    kind: z.enum(["plan", "result"]),
    status: z.enum(validationStatusEnum).default("running"),
    automatic: z.boolean(),
    validatorAgentId: positiveInt32Schema,
    validatorExecutionGeneration: nonnegativeInt32Schema,
    assignmentTodoId: nonblankIdSchema,
    attempt: positiveInt32Schema,
    commitSha: z.string().nullable(),
    roundId: nullableIdSchema.optional(),
    attemptId: nullableIdSchema.optional(),
    requestedRoleId: nullableIdSchema.optional(),
    requestedRoleSlug: z.string().nullable().optional(),
    reservedRuntimeId: nullableIdSchema.optional(),
    isReverification: z.boolean().nullable().optional(),
    purpose: z.enum(validationPurposeEnum).nullable().optional(),
    unavailableCode: z.string().nullable().optional(),
    unavailableReason: z.string().nullable().optional(),
    commandId: nullableIdSchema.optional(),
    deliveredAt: nullableDateSchema.optional(),
    requesterKind: z.enum(validationRequesterKindEnum).nullable().optional(),
    requestedByAgentId: positiveInt32Schema.nullable().optional(),
    requesterUserId: nullableIdSchema.optional(),
    requesterTaskId: nullableIdSchema.optional(),
  })
  .strict();

const todoCreateValuesSchema = z
  .object({
    seq: positiveInt32Schema,
    content: z.string().min(1),
    createdByAgentId: positiveInt32Schema.nullable(),
    kind: z.enum(["todo", "assignment", "question", "blocker"]),
    parentTodoId: nullableIdSchema,
    targetType: z.enum(["agent", "user"]),
    targetAgentId: positiveInt32Schema.nullable(),
    targetUser: z.string().min(1).nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const agentTarget =
      value.targetType === "agent" && value.targetAgentId !== null && value.targetUser === null;
    const userTarget =
      value.targetType === "user" &&
      value.targetAgentId === null &&
      value.targetUser !== null &&
      value.kind === "question";
    if (!agentTarget && !userTarget) {
      ctx.addIssue({ code: "custom", message: "todo create target shape is invalid" });
    }
  });

const executionRepoSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("git"),
      projectId: nonblankIdSchema,
      repoUrl: z.string().min(1),
      defaultBranch: z.string().min(1),
      gitProvider: z.enum(["github", "gitlab"]),
      readOnly: z.boolean(),
      effectiveRepoUrl: effectiveGitRepoUrlSchema.optional(),
      legacyPark: legacyParkSchema.optional(),
      verifiedOwner: verifiedRepositoryOwnerSchema.optional(),
    })
    .strict()
    .refine(({ repoUrl, effectiveRepoUrl, verifiedOwner, gitProvider, legacyPark, readOnly }) => {
      if (legacyPark && (readOnly || !verifiedOwner || legacyPark.frozenRepoUrl !== repoUrl))
        return false;
      // Historical intents can have neither field. A partial or contradictory
      // binding never qualifies as historical evidence.
      if (effectiveRepoUrl === undefined || verifiedOwner === undefined)
        return effectiveRepoUrl === undefined && verifiedOwner === undefined;
      return (
        verifiedOwner.provider === gitProvider &&
        repositoryOwnerMatchesEndpoint({ repoUrl: effectiveRepoUrl, verifiedOwner })
      );
    }, "Expected a matching effective repository URL and owner"),
  z
    .object({ kind: z.literal("scratch"), projectId: nonblankIdSchema, readOnly: z.boolean() })
    .strict(),
]);

const promptSnapshotFingerprintSchema = z
  .object({
    version: z.literal(1),
    audience: z.enum(["manager", "coordinator", "worker", "validator", "goalie", "collab"]),
    agentConfig: z
      .object({
        type: agentConfigSchema.shape.type,
        model: z.string().min(1),
        effort: z.string().min(1).nullable(),
      })
      .strict(),
  })
  .strict();

const agentCreateValuesSchema = z
  .object({
    runtimeId: nonblankIdSchema,
    roleId: nonblankIdSchema,
    executionRepo: executionRepoSchema.nullable(),
    executionProjectId: nullableIdSchema,
    executionGeneration: nonnegativeInt32Schema,
    // Creation is dormant; the capacity-fenced live transition owns activation.
    state: z.literal("unknown"),
    agentConfig: agentConfigSchema,
    worktreePath: z.string(),
    branchName: z.string(),
    wireName: nonblankIdSchema,
    instanceIndex: positiveInt32Schema,
    sessionId: nullableIdSchema,
    sessionProvisional: z.boolean().optional(),
    turnIncarnationId: nullableIdSchema,
    turnEpoch: nonnegativeSafeIntegerSchema,
    promptSnapshot: z.string().nullable(),
    promptSnapshotFingerprint: promptSnapshotFingerprintSchema.nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.promptSnapshot === null) !== (value.promptSnapshotFingerprint === null)) {
      ctx.addIssue({ code: "custom", message: "prompt snapshot and fingerprint must be paired" });
    }
    if (value.sessionId === null && value.sessionProvisional === true) {
      ctx.addIssue({
        code: "custom",
        path: ["sessionProvisional"],
        message: "a sessionless agent cannot be provisional",
      });
    }
  });

const validationChangesSchema = nonEmptyChanges({
  status: z.enum(validationStatusEnum).optional(),
  result: z.string().nullable().optional(),
  attempt: positiveInt32Schema.optional(),
  validatorAgentId: positiveInt32Schema.nullable().optional(),
  validatorExecutionGeneration: nonnegativeInt32Schema.optional(),
  assignmentTodoId: nullableIdSchema.optional(),
  commitSha: z.string().nullable().optional(),
  planApprovalNotifiedAt: nullableDateSchema.optional(),
  completedAt: nullableDateSchema.optional(),
  roundId: nullableIdSchema.optional(),
  attemptId: nullableIdSchema.optional(),
  requestedRoleId: nullableIdSchema.optional(),
  requestedRoleSlug: z.string().nullable().optional(),
  reservedRuntimeId: nullableIdSchema.optional(),
  isReverification: z.boolean().nullable().optional(),
  purpose: z.enum(validationPurposeEnum).nullable().optional(),
  unavailableCode: z.string().nullable().optional(),
  unavailableReason: z.string().nullable().optional(),
  commandId: nullableIdSchema.optional(),
  deliveredAt: nullableDateSchema.optional(),
  requesterKind: z.enum(validationRequesterKindEnum).nullable().optional(),
  requestedByAgentId: positiveInt32Schema.nullable().optional(),
  requesterUserId: nullableIdSchema.optional(),
  requesterTaskId: nullableIdSchema.optional(),
});

const agentChangesSchema = nonEmptyChanges({
  runtimeId: nullableIdSchema.optional(),
  executionRepo: executionRepoSchema.nullable().optional(),
  executionProjectId: nullableIdSchema.optional(),
  executionGeneration: nonnegativeInt32Schema.optional(),
  validatorRecycleToken: nullableIdSchema.optional(),
  validatorRecycleStopConfirmedAt: nullableDateSchema.optional(),
  recycleCompletedTodoAnchor: nonnegativeInt32Schema.nullable().optional(),
  goalAcceptanceFreezeToken: nullableIdSchema.optional(),
  goalAcceptanceFreezeStopConfirmedAt: nullableDateSchema.optional(),
  state: z.enum(agentStateEnum).optional(),
  agentConfig: agentConfigSchema.optional(),
  worktreePath: z.string().optional(),
  branchName: z.string().optional(),
  pid: positiveInt32Schema.nullable().optional(),
  sessionId: nullableIdSchema.optional(),
  sessionProvisional: z.boolean().optional(),
  promptSnapshot: z.string().nullable().optional(),
  promptSnapshotFingerprint: promptSnapshotFingerprintSchema.nullable().optional(),
  retryNotBefore: nullableDateSchema.optional(),
  retryReason: z.enum(AGENT_RETRY_REASONS).nullable().optional(),
  lastErrorKind: z.enum(AGENT_ERROR_KINDS).nullable().optional(),
  lastErrorProviderCode: z.string().nullable().optional(),
  lastErrorMessage: z.string().nullable().optional(),
  lastErrorAt: nullableDateSchema.optional(),
  stoppedAt: nullableDateSchema.optional(),
  runningMs: nonnegativeSafeIntegerSchema.optional(),
  runningSince: nullableDateSchema.optional(),
  resumeNudgePending: z.boolean().optional(),
  intentionalStopAt: nullableDateSchema.optional(),
  stopReason: z.string().nullable().optional(),
  devServerId: z.string().nullable().optional(),
  devServerUrl: z.string().nullable().optional(),
  playwrightSessions: z
    .array(
      z
        .object({ name: z.string(), browser: z.string(), startedAt: z.number() })
        .strict()
        .readonly(),
    )
    .nullable()
    .optional(),
  dreamingRequestedAt: nullableDateSchema.optional(),
  dreamingQueuedAt: nullableDateSchema.optional(),
  shutdownRequestedAt: nullableDateSchema.optional(),
  lastDreamCompletedAt: nullableDateSchema.optional(),
  restartAttempts: nonnegativeInt32Schema.optional(),
  autoStartCount: z.number().int().nonnegative().optional(),
  lastSpawnAt: nullableDateSchema.optional(),
  errorType: z.string().nullable().optional(),
  errorCoordinatorNotifiedAt: nullableDateSchema.optional(),
  forkCleanupAttemptId: z.string().nullable().optional(),
  processUnconfirmedAt: nullableDateSchema.optional(),
  processUnconfirmedIncarnationId: nullableIdSchema.optional(),
  turnIncarnationId: z.uuid().nullable().optional(),
  turnEpoch: nonnegativeSafeIntegerSchema.optional(),
  runtimeObservedState: z.enum(agentStateEnum).nullable().optional(),
  runtimeObservedAt: nullableDateSchema.optional(),
  runtimeObservedSpawnIncarnationId: nullableIdSchema.optional(),
  runtimeObservedTurnEpoch: nonnegativeSafeIntegerSchema.nullable().optional(),
  workspaceCleanedAt: nullableDateSchema.optional(),
  workspaceCleanClaimId: nullableIdSchema.optional(),
  workspaceCleanClaimedAt: nullableDateSchema.optional(),
});

const userQuestionItemsSchema = z
  .array(z.object({ content: z.string(), choices: z.array(z.string()).optional() }).strict())
  .readonly();

const documentAccessRequestSchema = z
  .object({
    version: z.number().int().positive(),
    documents: z
      .array(
        z
          .object({ ref: z.string().min(1), title: z.string(), documentId: z.string().min(1) })
          .strict(),
      )
      .min(1)
      .readonly(),
    messages: z.array(z.string().min(1)).min(1).readonly(),
  })
  .strict();

const channelAttachmentRequestSchema = z.strictObject({
  version: z.int().positive(),
  items: z
    .array(
      forgeItemIntentSchema.extend({
        ref: z.string().min(1),
        provider: forgeProviderSchema,
        title: z.string(),
        url: z.url(),
      }),
    )
    .min(1)
    .max(20)
    .readonly(),
  messages: z.array(z.string().min(1)).min(1).readonly(),
});

const todoChangesSchema = nonEmptyChanges({
  completed: z.boolean().optional(),
  resolution: z.string().nullable().optional(),
  answeredByUserId: nullableIdSchema.optional(),
  pendingAnswer: pendingAnswerSchema.nullable().optional(),
  commitSha: z.string().nullable().optional(),
  completedAt: nullableDateSchema.optional(),
  /**
   * Answer paths fence on the question list the answer was built for: a merge
   * appends questions, and positional answers for the shorter list must not
   * complete the longer one.
   */
  questions: userQuestionItemsSchema.nullable().optional(),
});

const artifactChangesSchema = nonEmptyChanges({
  title: z.string().optional(),
  refData: z.record(z.string(), z.json()).optional(),
  prNumber: positiveInt32Schema.nullable().optional(),
  prUrl: z.string().nullable().optional(),
});

const userQuestionCreateValuesSchema = z
  .object({
    content: z.string().min(1),
    createdByAgentId: positiveInt32Schema.nullable(),
    parentTodoId: nullableIdSchema,
    targetUser: z.string().min(1),
    targetUserId: nullableIdSchema.optional(),
    choices: z.array(z.string()).readonly().nullable().optional(),
    questions: userQuestionItemsSchema.nullable().optional(),
    documentAccess: documentAccessRequestSchema.nullable().optional(),
    channelAttachment: channelAttachmentRequestSchema.nullable().optional(),
  })
  .strict();

const artifactCreateValuesSchema = z
  .object({
    agentId: positiveInt32Schema.nullable(),
    title: z.string(),
    refData: z
      .record(z.string(), z.json())
      .refine(
        (value) =>
          Object.entries(value).some(
            ([key, nested]) =>
              (key.startsWith("ci_") && !key.endsWith("_err") && nested === "running") ||
              (key === "merge_conflict" && nested === "checking"),
          ),
        "CI artifact must carry a running CI or merge-conflict check",
      ),
    prNumber: positiveInt32Schema.nullable(),
    prUrl: z.string().nullable(),
  })
  .refine(
    (value) => forgeSourceSchema.safeParse(value.refData.repository).success,
    "PR artifact requires immutable repository identity",
  )
  .strict();

const runtimeInputSettleExpectedSchema = z
  .object({
    state: z.enum(["pending", "leased", "ambiguous"]),
    leaseToken: nullableIdSchema,
  })
  .strict();

const runtimeInputSettleValuesSchema = z
  .object({
    state: z.enum(["succeeded", "ambiguous", "dead"]),
    lastError: z.string().nullable(),
    ambiguityDetail: z.json().nullable().optional(),
  })
  .strict();

const ownerMutationVariants = [
  z
    .object({
      ownerKind: z.literal("task"),
      ownerId: z.null(),
      expected: taskChangesSchema,
      changes: taskChangesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("plan"),
      ownerId: nonblankIdSchema,
      expected: planChangesSchema,
      changes: planChangesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("validation"),
      ownerId: nonblankIdSchema,
      expected: validationChangesSchema,
      changes: validationChangesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("agent"),
      ownerId: positiveInt32Schema,
      expected: agentChangesSchema,
      changes: agentChangesSchema,
      /**
       * Declarative live projections are admitted only by these audited
       * runtime-capacity routes. The exact owner identity remains in both CAS
       * halves so this marker cannot turn the generic projection kernel into
       * an activation API.
       */
      liveTransitionRoute: agentLiveTransitionRouteSchema.optional(),
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("todo"),
      ownerId: nonblankIdSchema,
      expected: todoChangesSchema,
      changes: todoChangesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("artifact"),
      ownerId: nonblankIdSchema,
      expected: artifactChangesSchema,
      changes: artifactChangesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("user_question_create"),
      ownerId: nonblankIdSchema,
      values: userQuestionCreateValuesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("artifact_create"),
      ownerId: nonblankIdSchema,
      values: artifactCreateValuesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("runtime_input_settle"),
      ownerId: nonblankIdSchema,
      expected: runtimeInputSettleExpectedSchema,
      changes: runtimeInputSettleValuesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("plan_cycle_claim"),
      ownerId: positiveInt32Schema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("plan_create"),
      ownerId: nonblankIdSchema,
      values: planCreateValuesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("validation_create"),
      ownerId: nonblankIdSchema,
      values: validationCreateValuesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("todo_create"),
      ownerId: nonblankIdSchema,
      values: todoCreateValuesSchema,
    })
    .strict(),
  z
    .object({
      ownerKind: z.literal("agent_create"),
      ownerId: positiveInt32Schema,
      values: agentCreateValuesSchema,
    })
    .strict(),
] as const;

export const taskOwnerMutationSchema = z.discriminatedUnion("ownerKind", ownerMutationVariants);

const taskOwnerMutationsSchema = z.array(taskOwnerMutationSchema).superRefine((mutations, ctx) => {
  const targets = new Set<string>();
  mutations.forEach((mutation, index) => {
    if (mutation.ownerKind === "agent") {
      const expectedState = mutation.expected.state;
      const changedState = mutation.changes.state;
      const entersLive =
        changedState !== undefined &&
        LIVE_AGENT_MUTATION_STATES.includes(changedState) &&
        (expectedState === undefined || !LIVE_AGENT_MUTATION_STATES.includes(expectedState));
      if (entersLive && mutation.liveTransitionRoute === undefined) {
        ctx.addIssue({
          code: "custom",
          path: [index, "changes", "state"],
          message: "non-live to live agent mutations must use transitionAgentToLive",
        });
      }
      if (mutation.liveTransitionRoute !== undefined && !entersLive) {
        ctx.addIssue({
          code: "custom",
          path: [index, "liveTransitionRoute"],
          message: "live transition route requires an exact non-live to live mutation",
        });
      }
      if (entersLive && mutation.liveTransitionRoute !== undefined) {
        const requiredIdentityKeys = [
          "state",
          "runtimeId",
          "executionGeneration",
          "turnIncarnationId",
        ] as const;
        for (const key of requiredIdentityKeys) {
          if (!Object.hasOwn(mutation.expected, key) || !Object.hasOwn(mutation.changes, key)) {
            ctx.addIssue({
              code: "custom",
              path: [index, "liveTransitionRoute"],
              message: `live transition route requires exact ${key} ownership`,
            });
          }
        }
        if (mutation.changes.runtimeId == null) {
          ctx.addIssue({
            code: "custom",
            path: [index, "changes", "runtimeId"],
            message: "live transition route requires a pinned runtime",
          });
        }
        if (mutation.expected.executionGeneration !== mutation.changes.executionGeneration) {
          ctx.addIssue({
            code: "custom",
            path: [index, "changes", "executionGeneration"],
            message: "live transition route cannot change execution generation",
          });
        }
      }
    }
    if (
      mutation.ownerKind !== "runtime_input_settle" &&
      "expected" in mutation &&
      "changes" in mutation
    ) {
      const expectedKeys = Object.keys(mutation.expected).sort();
      const changeKeys = Object.keys(mutation.changes).sort();
      if (
        expectedKeys.length !== changeKeys.length ||
        expectedKeys.some((key, keyIndex) => key !== changeKeys[keyIndex])
      ) {
        ctx.addIssue({
          code: "custom",
          path: [index, "expected"],
          message: "owner mutation expected keys must exactly match changes keys",
        });
      }
    }
    const logicalOwnerKind =
      mutation.ownerKind === "plan_create"
        ? "plan"
        : mutation.ownerKind === "validation_create"
          ? "validation"
          : mutation.ownerKind === "todo_create"
            ? "todo"
            : mutation.ownerKind === "agent_create"
              ? "agent"
              : mutation.ownerKind === "user_question_create"
                ? "todo"
                : mutation.ownerKind === "artifact_create"
                  ? "artifact"
                  : mutation.ownerKind === "runtime_input_settle"
                    ? "effect"
                    : mutation.ownerKind;
    const target = `${logicalOwnerKind}\0${String(mutation.ownerId)}`;
    if (targets.has(target)) {
      ctx.addIssue({
        code: "custom",
        path: [index, "ownerId"],
        message: "duplicate owner mutation target",
      });
    }
    targets.add(target);
  });
});

export type TaskOwnerMutation = z.infer<typeof taskOwnerMutationSchema>;

/** Tables changed by a decoded owner mutation, expressed in entity-registry terms. */
export function taskOwnerMutationDependencySources(
  mutations: readonly TaskOwnerMutation[],
): ReadonlySet<TaskEntityDependencySource> {
  const sources = new Set<TaskEntityDependencySource>();
  for (const mutation of mutations) {
    switch (mutation.ownerKind) {
      case "task":
        sources.add("tasks");
        break;
      case "plan":
      case "plan_create":
        sources.add("plans");
        break;
      case "validation":
      case "validation_create":
        sources.add("validations");
        break;
      case "agent":
      case "agent_create":
        sources.add("agents");
        break;
      case "todo":
      case "todo_create":
        sources.add("todos");
        break;
      case "user_question_create":
        sources.add("todos.questions");
        break;
      case "artifact":
      case "artifact_create":
        sources.add("artifacts");
        break;
      case "runtime_input_settle":
        sources.add("task_effects.runtime_input");
        break;
      case "plan_cycle_claim":
        break;
    }
  }
  return sources;
}

/** Add an exact dormant-episode stamp cleanup to terminal cancellation. */
export function withExactDormantReleaseOwnerMutation(
  mutations: readonly TaskOwnerMutation[],
  claim: Pick<typeof tasks.$inferSelect, "dormantReleasedAt">,
): TaskOwnerMutation[] {
  const copied = mutations.map((mutation) =>
    mutation.ownerKind === "task"
      ? { ...mutation, expected: { ...mutation.expected }, changes: { ...mutation.changes } }
      : mutation,
  );
  if (claim.dormantReleasedAt === null) return copied;
  const existing = copied.find((mutation) => mutation.ownerKind === "task");
  if (existing?.ownerKind === "task") {
    if (
      existing.expected.dormantReleasedAt !== undefined ||
      existing.changes.dormantReleasedAt !== undefined
    )
      throw new Error("terminal cancellation received a conflicting dormant-owner mutation");
    existing.expected.dormantReleasedAt = claim.dormantReleasedAt;
    existing.changes.dormantReleasedAt = null;
    return copied;
  }
  copied.push({
    ownerKind: "task",
    ownerId: null,
    expected: { dormantReleasedAt: claim.dormantReleasedAt },
    changes: { dormantReleasedAt: null },
  });
  return copied;
}

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === "object") {
    if (value instanceof Date) return value;
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
}

/** @internal Input must have been produced by cloneInertInput. */
export function decodeTaskOwnerMutationsFromInert(
  value: InertInputValue,
): readonly TaskOwnerMutation[] {
  if (Array.isArray(value) && value.length > MAX_OWNER_MUTATIONS) {
    throw new TypeError(`ownerMutations must contain at most ${String(MAX_OWNER_MUTATIONS)} items`);
  }
  return deepFreeze(taskOwnerMutationsSchema.parse(value));
}

export function decodeTaskOwnerMutations(value: RuntimeInputValue): readonly TaskOwnerMutation[] {
  const inert = cloneInertInput(value, "ownerMutations");
  const decoded = decodeTaskOwnerMutationsFromInert(inert);
  assertExactJsonBytes(decoded, "ownerMutations");
  return decoded;
}

const TASK_MUTATION_DATE_KEYS = [
  "dormantReleasedAt",
  "dormancyStartedAt",
  "ciGreenNotifiedAt",
  "goalMilestoneNotifiedAt",
  "promotedToBacklogAt",
  "errorArchivedAt",
] as const;
const PLAN_MUTATION_DATE_KEYS = ["updatedAt"] as const;
const VALIDATION_MUTATION_DATE_KEYS = ["planApprovalNotifiedAt", "completedAt"] as const;
const AGENT_MUTATION_DATE_KEYS = [
  "retryNotBefore",
  "lastErrorAt",
  "validatorRecycleStopConfirmedAt",
  "goalAcceptanceFreezeStopConfirmedAt",
  "stoppedAt",
  "runningSince",
  "intentionalStopAt",
  "dreamingRequestedAt",
  "dreamingQueuedAt",
  "shutdownRequestedAt",
  "lastDreamCompletedAt",
  "lastSpawnAt",
  "errorCoordinatorNotifiedAt",
  "runtimeObservedAt",
  "workspaceCleanedAt",
  "workspaceCleanClaimedAt",
] as const;
const TODO_MUTATION_DATE_KEYS = ["completedAt"] as const;

function mutationDateKeys(ownerKind: InertInputValue): readonly string[] {
  switch (ownerKind) {
    case "task":
      return TASK_MUTATION_DATE_KEYS;
    case "plan":
      return PLAN_MUTATION_DATE_KEYS;
    case "validation":
      return VALIDATION_MUTATION_DATE_KEYS;
    case "agent":
      return AGENT_MUTATION_DATE_KEYS;
    case "todo":
      return TODO_MUTATION_DATE_KEYS;
    case "artifact":
    default:
      return [];
  }
}

function canonicalWireDate(value: InertInputValue, path: string): Date | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new TypeError(`${path} must be a canonical ISO Date string`);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new TypeError(`${path} must be a canonical ISO Date string`);
  }
  return date;
}

function decodeMutationDateRecord(
  value: InertInputValue | undefined,
  dateKeys: readonly string[],
  path: string,
): InertInputValue | undefined {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Date
  ) {
    return value;
  }
  const decoded = Object.create(null) as InertInputRecord;
  for (const [key, nested] of Object.entries(value)) {
    Object.defineProperty(decoded, key, {
      value: dateKeys.includes(key) ? canonicalWireDate(nested, `${path}.${key}`) : nested,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return decoded;
}

/**
 * @internal Input must have been produced by the serialized envelope's inert clone.
 * Dates are decoded only in schema-known mutation columns; nested JSON strings are never revived.
 */
export function decodeTaskOwnerMutationsFromWire(
  value: InertInputValue,
): readonly TaskOwnerMutation[] {
  if (!Array.isArray(value)) return decodeTaskOwnerMutationsFromInert(value);
  const decoded = value.map((candidate, index): InertInputValue => {
    if (
      candidate === null ||
      typeof candidate !== "object" ||
      Array.isArray(candidate) ||
      candidate instanceof Date
    ) {
      return candidate;
    }
    const dateKeys = mutationDateKeys(candidate.ownerKind ?? null);
    const mutation = Object.create(null) as InertInputRecord;
    for (const [key, nested] of Object.entries(candidate)) {
      const decodedValue =
        key === "expected" || key === "changes" || key === "values"
          ? decodeMutationDateRecord(nested, dateKeys, `ownerMutations[${String(index)}].${key}`)
          : nested;
      if (decodedValue !== undefined) {
        Object.defineProperty(mutation, key, {
          value: decodedValue,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return mutation;
  });
  return decodeTaskOwnerMutationsFromInert(decoded);
}

type CanonicalMutationValue =
  | null
  | string
  | number
  | boolean
  | readonly CanonicalMutationValue[]
  | {
      readonly [key: string]: CanonicalMutationValue;
    };

function canonicalMutationValue(
  value: object | string | number | boolean | null,
): CanonicalMutationValue {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalMutationValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        canonicalMutationValue(nested as object | string | number | boolean | null),
      ]),
    );
  }
  return value;
}

export function canonicalTaskOwnerMutations(
  mutations: readonly TaskOwnerMutation[],
): readonly CanonicalMutationValue[] {
  return mutations.map((mutation) => canonicalMutationValue(mutation));
}

type MutationExpected = Readonly<Record<string, object | string | number | boolean | null>>;

function expectedPredicates(
  expected: MutationExpected,
  columns: Readonly<Record<string, AnyPgColumn>>,
) {
  return Object.entries(expected).map(([key, value]) => {
    const column = columns[key];
    if (column === undefined) throw new TypeError(`unknown owner mutation expected key: ${key}`);
    return value === null ? isNull(column) : eq(column, value as never);
  });
}

const taskMutationColumns = {
  runtimeId: tasks.runtimeId,
  dormantReleasedAt: tasks.dormantReleasedAt,
  executionPolicy: tasks.executionPolicy,
  requirePlanApproval: tasks.requirePlanApproval,
  deliveryCode: tasks.deliveryCode,
  resultRequirement: tasks.resultRequirement,
  dormancyStartedAt: tasks.dormancyStartedAt,
  dormancyBlockedReason: tasks.dormancyBlockedReason,
  ciGreenNotifiedAt: tasks.ciGreenNotifiedAt,
  goalMilestoneNotifiedAt: tasks.goalMilestoneNotifiedAt,
  progressPct: tasks.progressPct,
  progressNote: tasks.progressNote,
  errorArchivedAt: tasks.errorArchivedAt,
  replacementSourceAttemptId: tasks.replacementSourceAttemptId,
  goalTaskId: tasks.goalTaskId,
  relatedTaskId: tasks.relatedTaskId,
  promotedToBacklogAt: tasks.promotedToBacklogAt,
};
const planMutationColumns = {
  approvalStatus: plans.approvalStatus,
  isCurrent: plans.isCurrent,
  updatedAt: plans.updatedAt,
};
const validationMutationColumns = {
  status: validations.status,
  result: validations.result,
  attempt: validations.attempt,
  validatorAgentId: validations.validatorAgentId,
  validatorExecutionGeneration: validations.validatorExecutionGeneration,
  assignmentTodoId: validations.assignmentTodoId,
  commitSha: validations.commitSha,
  planApprovalNotifiedAt: validations.planApprovalNotifiedAt,
  completedAt: validations.completedAt,
  roundId: validations.roundId,
  attemptId: validations.attemptId,
  requestedRoleId: validations.requestedRoleId,
  requestedRoleSlug: validations.requestedRoleSlug,
  reservedRuntimeId: validations.reservedRuntimeId,
  isReverification: validations.isReverification,
  purpose: validations.purpose,
  unavailableCode: validations.unavailableCode,
  unavailableReason: validations.unavailableReason,
  commandId: validations.commandId,
  deliveredAt: validations.deliveredAt,
  requesterKind: validations.requesterKind,
  requestedByAgentId: validations.requestedByAgentId,
  requesterUserId: validations.requesterUserId,
  requesterTaskId: validations.requesterTaskId,
};
const agentMutationColumns = {
  runtimeId: agents.runtimeId,
  executionRepo: agents.executionRepo,
  executionProjectId: agents.executionProjectId,
  executionGeneration: agents.executionGeneration,
  validatorRecycleToken: agents.validatorRecycleToken,
  validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
  recycleCompletedTodoAnchor: agents.recycleCompletedTodoAnchor,
  goalAcceptanceFreezeToken: agents.goalAcceptanceFreezeToken,
  goalAcceptanceFreezeStopConfirmedAt: agents.goalAcceptanceFreezeStopConfirmedAt,
  state: agents.state,
  agentConfig: agents.agentConfig,
  worktreePath: agents.worktreePath,
  branchName: agents.branchName,
  pid: agents.pid,
  sessionId: agents.sessionId,
  sessionProvisional: agents.sessionProvisional,
  promptSnapshot: agents.promptSnapshot,
  promptSnapshotFingerprint: agents.promptSnapshotFingerprint,
  retryNotBefore: agents.retryNotBefore,
  retryReason: agents.retryReason,
  lastErrorKind: agents.lastErrorKind,
  lastErrorProviderCode: agents.lastErrorProviderCode,
  lastErrorMessage: agents.lastErrorMessage,
  lastErrorAt: agents.lastErrorAt,
  stoppedAt: agents.stoppedAt,
  runningMs: agents.runningMs,
  runningSince: agents.runningSince,
  resumeNudgePending: agents.resumeNudgePending,
  intentionalStopAt: agents.intentionalStopAt,
  stopReason: agents.stopReason,
  devServerId: agents.devServerId,
  devServerUrl: agents.devServerUrl,
  playwrightSessions: agents.playwrightSessions,
  dreamingRequestedAt: agents.dreamingRequestedAt,
  dreamingQueuedAt: agents.dreamingQueuedAt,
  shutdownRequestedAt: agents.shutdownRequestedAt,
  lastDreamCompletedAt: agents.lastDreamCompletedAt,
  restartAttempts: agents.restartAttempts,
  autoStartCount: agents.autoStartCount,
  lastSpawnAt: agents.lastSpawnAt,
  errorType: agents.errorType,
  errorCoordinatorNotifiedAt: agents.errorCoordinatorNotifiedAt,
  forkCleanupAttemptId: agents.forkCleanupAttemptId,
  processUnconfirmedAt: agents.processUnconfirmedAt,
  processUnconfirmedIncarnationId: agents.processUnconfirmedIncarnationId,
  turnIncarnationId: agents.turnIncarnationId,
  turnEpoch: agents.turnEpoch,
  runtimeObservedState: agents.runtimeObservedState,
  runtimeObservedAt: agents.runtimeObservedAt,
  runtimeObservedSpawnIncarnationId: agents.runtimeObservedSpawnIncarnationId,
  runtimeObservedTurnEpoch: agents.runtimeObservedTurnEpoch,
  workspaceCleanedAt: agents.workspaceCleanedAt,
  workspaceCleanClaimId: agents.workspaceCleanClaimId,
  workspaceCleanClaimedAt: agents.workspaceCleanClaimedAt,
};
const todoMutationColumns = {
  completed: todos.completed,
  resolution: todos.resolution,
  answeredByUserId: todos.answeredByUserId,
  pendingAnswer: todos.pendingAnswer,
  commitSha: todos.commitSha,
  completedAt: todos.completedAt,
  questions: todos.questions,
};
const artifactMutationColumns = {
  title: artifacts.title,
  refData: artifacts.refData,
  prNumber: artifacts.prNumber,
  prUrl: artifacts.prUrl,
};
/**
 * The owner kinds whose mutation is a compare-and-swap, paired with the row
 * identity needed to re-read them. Only these can produce a meaningful
 * expected-vs-actual diff on a lost CAS.
 *
 * The kinds absent here insert with an untargeted `onConflictDoNothing()`, so a
 * zero-row result means some unique constraint rejected the insert — not
 * necessarily the primary key, and not necessarily a row this owner id would
 * find. They are reported as `insert_conflict` without a diff rather than
 * asserting a cause that may be wrong.
 */
const ownerConflictTargets: Partial<
  Record<
    TaskOwnerMutation["ownerKind"],
    {
      columns: Readonly<Record<string, AnyPgColumn>>;
      idColumn: AnyPgColumn;
      /** Owner rows key on their own id; a `task` mutation keys on the task. */
      ownsTaskRow?: boolean;
    }
  >
> = {
  task: { columns: taskMutationColumns, idColumn: tasks.id, ownsTaskRow: true },
  plan: { columns: planMutationColumns, idColumn: plans.id },
  validation: { columns: validationMutationColumns, idColumn: validations.id },
  agent: { columns: agentMutationColumns, idColumn: agents.id },
  todo: { columns: todoMutationColumns, idColumn: todos.id },
  artifact: { columns: artifactMutationColumns, idColumn: artifacts.id },
};

/** Every shape an owner column or an `expected` entry can hold. */
type OwnerConflictValue = string | number | boolean | bigint | Date | object | null | undefined;

function describeValue(value: OwnerConflictValue): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Name the columns that moved out from under a lost CAS. Runs only on the
 * failure path, so the extra read costs nothing in the common case — and it is
 * the difference between "an owner mutation conflicted" and knowing that
 * `runningSince` was rewritten by a concurrent timing projection.
 */
async function describeOwnerMutationConflict(
  tx: Tx,
  mutation: TaskOwnerMutation,
  task: Pick<typeof tasks.$inferSelect, "id">,
): Promise<TaskOwnerConflictDiff | null> {
  const target = ownerConflictTargets[mutation.ownerKind];
  if (target === undefined) return { kind: "insert_conflict" };
  const expected = (mutation as { expected?: MutationExpected }).expected;
  if (expected === undefined) return { kind: "insert_conflict" };
  const keys = Object.keys(expected).filter((key) => target.columns[key] !== undefined);
  if (keys.length === 0) return null;
  const projection: Record<string, AnyPgColumn> = {};
  for (const key of keys) {
    const column = target.columns[key];
    if (column !== undefined) projection[key] = column;
  }
  const ownerId = target.ownsTaskRow
    ? task.id
    : (mutation as { ownerId: string | number | null }).ownerId;
  const rows = await tx
    .select(projection)
    .from(getColumnTable(target.idColumn))
    .where(eq(target.idColumn, ownerId as never))
    .limit(1);
  // The projection is built at runtime from the mutation's own `expected` keys,
  // so drizzle cannot infer a row shape for it.
  const row = rows[0] as Record<string, OwnerConflictValue> | undefined;
  if (row === undefined) return { kind: "owner_row_absent" };
  const diverged: string[] = [];
  const observed: Record<string, string> = {};
  for (const key of keys) {
    const want = describeValue(expected[key]);
    const have = describeValue(row[key]);
    if (want !== have) {
      diverged.push(key);
      observed[key] = `${want} != ${have}`;
    }
  }
  return { kind: "cas_lost", diverged, observed };
}

export type TaskOwnerConflictDiff =
  | { kind: "insert_conflict" }
  | { kind: "owner_row_absent" }
  | { kind: "cas_lost"; diverged: readonly string[]; observed: Record<string, string> };

export async function applyTaskOwnerMutations(
  tx: Tx,
  task: Pick<typeof tasks.$inferSelect, "id">,
  mutations: readonly TaskOwnerMutation[],
  options?: {
    /** Exact agent whose enclosing lifecycle projector guarantees same-transaction status demand. */
    agentStatusRefreshOwnedByLifecycle?: number;
    /** Same-transaction RETURNING from this writer, before subsequent owner writes. */
    onAgentCreated?: (agent: typeof agents.$inferSelect) => void;
  },
): Promise<void> {
  for (const mutation of mutations) {
    let updated: readonly object[];
    switch (mutation.ownerKind) {
      case "task":
        if (["remoteId", "codeTarget", "codeTargetEpoch"].some((k) => k in mutation.changes))
          await beforeTagOwnerChange(tx, [task.id]);
        updated = await tx
          .update(tasks)
          .set(mutation.changes)
          .where(
            and(
              eq(tasks.id, task.id),
              ...expectedPredicates(mutation.expected, taskMutationColumns),
            ),
          )
          .returning();
        if (updated[0] !== undefined) {
          OwnerContext.bound(tx)?.patch(tx, "task", task.id, updated[0]);
          if (mutation.changes.errorArchivedAt !== undefined)
            await armTaskDataRetention(tx, task.id);
          if (mutation.changes.dormantReleasedAt != null)
            await armConversationRetention(tx, task.id);
        }
        break;
      case "plan":
        updated = await tx
          .update(plans)
          .set(mutation.changes)
          .where(
            and(
              eq(plans.id, mutation.ownerId),
              eq(plans.taskId, task.id),
              ...expectedPredicates(mutation.expected, planMutationColumns),
            ),
          )
          .returning();
        break;
      case "validation":
        updated = await tx
          .update(validations)
          .set(mutation.changes)
          .where(
            and(
              eq(validations.id, mutation.ownerId),
              eq(validations.taskId, task.id),
              ...expectedPredicates(mutation.expected, validationMutationColumns),
            ),
          )
          .returning();
        break;
      case "agent":
        updated = await tx
          .update(agents)
          .set({
            ...mutation.changes,
            ...strandedRepairEpisodeValues(mutation.changes),
            ...clearResourceUsageOnProcessChange(mutation.changes),
            // These transport columns only revoke permission and deliberately stay out
            // of immutable expected/changes payloads. Reset and ACK installation lock
            // the same agent row: reset-first defeats the install CAS, install-first
            // gets cleared here. Never grant permission from an owner mutation.
            ...((mutation.changes.pid !== undefined &&
              (mutation.changes.pid === null || mutation.changes.pid !== mutation.expected.pid)) ||
            (mutation.changes.runtimeId !== undefined &&
              mutation.changes.runtimeId !== mutation.expected.runtimeId) ||
            (mutation.changes.executionGeneration !== undefined &&
              mutation.changes.executionGeneration !== mutation.expected.executionGeneration) ||
            (mutation.changes.turnIncarnationId !== undefined &&
              mutation.changes.turnIncarnationId !== mutation.expected.turnIncarnationId)
              ? mutation.changes.turnIncarnationId != null &&
                mutation.changes.turnIncarnationId !== mutation.expected.turnIncarnationId
                ? clearedSpawnReservationValues
                : mutation.changes.pid === null ||
                    mutation.changes.turnIncarnationId === null ||
                    (mutation.changes.runtimeId !== undefined &&
                      mutation.changes.runtimeId !== mutation.expected.runtimeId) ||
                    (mutation.changes.executionGeneration !== undefined &&
                      mutation.changes.executionGeneration !==
                        mutation.expected.executionGeneration)
                  ? endedSpawnReservationValues()
                  : clearedSpawnReservationValues
              : {}),
          })
          .where(
            and(
              eq(agents.id, mutation.ownerId),
              eq(agents.taskId, task.id),
              ...expectedPredicates(mutation.expected, agentMutationColumns),
            ),
          )
          .returning();
        if (updated[0] !== undefined)
          OwnerContext.bound(tx)?.patch(tx, "agent", mutation.ownerId, updated[0]);
        if (
          updated.length > 0 &&
          mutation.changes.state !== undefined &&
          options?.agentStatusRefreshOwnedByLifecycle !== mutation.ownerId
        )
          await markChannelStatusDirty(tx, task.id);
        break;
      case "todo":
        updated = await tx
          .update(todos)
          .set(mutation.changes)
          .where(
            and(
              eq(todos.id, mutation.ownerId),
              eq(todos.taskId, task.id),
              ...expectedPredicates(mutation.expected, todoMutationColumns),
            ),
          )
          .returning();
        break;
      case "artifact": {
        const [previousArtifact] = await tx
          .select({ type: artifacts.type, refData: artifacts.refData, prUrl: artifacts.prUrl })
          .from(artifacts)
          .where(eq(artifacts.id, mutation.ownerId));
        const { refData, prUrl } = mutation.changes;
        if (
          previousArtifact?.type === "pr" &&
          ((prUrl !== undefined && prUrl !== previousArtifact.prUrl) ||
            (refData &&
              (refData.headSha !== previousArtifact.refData.headSha ||
                refData.headBranch !== previousArtifact.refData.headBranch)))
        )
          await beforeTagOwnerChange(tx, [task.id]);
        updated = await tx
          .update(artifacts)
          .set({
            ...mutation.changes,
          })
          .where(
            and(
              eq(artifacts.id, mutation.ownerId),
              eq(artifacts.taskId, task.id),
              ...expectedPredicates(mutation.expected, artifactMutationColumns),
            ),
          )
          .returning();
        if (
          updated.length &&
          mutation.changes.refData?.headSha !== undefined &&
          mutation.changes.refData.headSha !== previousArtifact?.refData.headSha
        )
          await demandArtifactCi(tx, mutation.ownerId);
        break;
      }
      case "user_question_create": {
        const [cursor] = await tx
          .select({ maxSeq: sql<number>`COALESCE(MAX(${todos.seq}), 0)` })
          .from(todos)
          .where(eq(todos.taskId, task.id));
        updated = await tx
          .insert(todos)
          .values({
            id: mutation.ownerId,
            taskId: task.id,
            seq: (cursor?.maxSeq ?? 0) + 1,
            content: mutation.values.content,
            createdByAgentId: mutation.values.createdByAgentId,
            kind: "question",
            parentTodoId: mutation.values.parentTodoId,
            targetType: "user",
            targetAgentId: null,
            targetUser: mutation.values.targetUser,
            targetUserId: mutation.values.targetUserId ?? null,
            choices: mutation.values.choices ?? null,
            questions: mutation.values.questions ?? null,
            documentAccess: mutation.values.documentAccess ?? null,
            channelAttachment: mutation.values.channelAttachment ?? null,
          })
          .onConflictDoNothing()
          .returning();
        break;
      }
      case "artifact_create": {
        await beforeTagOwnerChange(tx, [task.id]);
        const allocation = await allocateProjectArtifactSerial(tx, task.id);
        updated = await tx
          .insert(artifacts)
          .values({
            id: mutation.ownerId,
            taskId: task.id,
            projectId: allocation.projectId,
            seq: allocation.seq,
            agentId: mutation.values.agentId,
            type: "pr",
            title: mutation.values.title,
            refData: mutation.values.refData,
            prNumber: mutation.values.prNumber,
            prUrl: mutation.values.prUrl,
          })
          .onConflictDoNothing()
          .returning();
        if (updated.length) await demandArtifactCi(tx, mutation.ownerId);
        break;
      }
      case "runtime_input_settle":
        updated = await tx
          .update(taskEffects)
          .set({
            state: mutation.changes.state,
            ...(mutation.changes.state === "succeeded" ? { attemptState: "acked" as const } : {}),
            leaseToken: null,
            leaseExpiresAt: null,
            lastError: mutation.changes.lastError,
            ambiguousAt: mutation.changes.state === "ambiguous" ? dbNow() : null,
            ambiguityDetail: mutation.changes.ambiguityDetail ?? null,
            updatedAt: dbNow(),
          })
          .where(
            and(
              eq(taskEffects.id, mutation.ownerId),
              eq(taskEffects.taskId, task.id),
              eq(taskEffects.effectKind, "runtime_input"),
              eq(taskEffects.state, mutation.expected.state),
              mutation.expected.leaseToken === null
                ? isNull(taskEffects.leaseToken)
                : eq(taskEffects.leaseToken, mutation.expected.leaseToken),
            ),
          )
          .returning();
        break;
      case "plan_cycle_claim": {
        const created = await ensureTaskPlanCycleClaimTx(tx, task.id, mutation.ownerId);
        updated = created ? [{ taskId: task.id, cycle: mutation.ownerId }] : [];
        break;
      }
      case "plan_create": {
        updated = await tx
          .insert(plans)
          .values({ id: mutation.ownerId, taskId: task.id, ...mutation.values })
          .onConflictDoNothing()
          .returning();
        break;
      }
      case "validation_create": {
        updated = await tx
          .insert(validations)
          .values({ id: mutation.ownerId, taskId: task.id, ...mutation.values })
          .onConflictDoNothing()
          .returning();
        break;
      }
      case "todo_create":
        updated = await tx
          .insert(todos)
          .values({ id: mutation.ownerId, taskId: task.id, ...mutation.values })
          .onConflictDoNothing()
          .returning();
        break;
      case "agent_create": {
        const created = await insertAgentOwner(tx, {
          id: mutation.ownerId,
          taskId: task.id,
          ...mutation.values,
        });
        updated = created ? [created] : [];
        if (created) options?.onAgentCreated?.(created);
        break;
      }
    }
    if (updated.length !== 1) {
      // The one place every owner compare-and-swap in the system reports a
      // loss. Describing it here means no caller has to guess which column
      // moved, and the record survives even when the caller swallows the throw.
      const diff = await describeOwnerMutationConflict(tx, mutation, task);
      logStateDecision({
        subject: "task",
        subjectId: task.id,
        decision: "conflict",
        reason: diff?.kind ?? "cas_lost",
        site: "owner-mutations.cas",
        taskId: task.id,
        ...(mutation.ownerKind === "agent" ? { agentId: mutation.ownerId } : {}),
        detail: {
          owner_kind: mutation.ownerKind,
          owner_id: describeValue((mutation as { ownerId?: string | number | null }).ownerId),
          diverged: diff?.kind === "cas_lost" ? diff.diverged.join(",") : null,
          ...(diff?.kind === "cas_lost" ? diff.observed : {}),
        },
      });
      throw new TaskOwnerMutationConflictError(mutation, task.id, diff);
    }
    if (mutation.ownerKind === "todo" && mutation.changes.completed === true) {
      collectNotificationPublicationKeys(
        tx,
        await resolveNotificationSubjects(tx, [`todo:${mutation.ownerId}`]),
      );
    }
    if (
      mutation.ownerKind === "plan" &&
      (mutation.changes.approvalStatus === "approved" ||
        mutation.changes.approvalStatus === "rejected" ||
        mutation.changes.isCurrent === false)
    ) {
      collectNotificationPublicationKeys(
        tx,
        await resolveNotificationSubjects(tx, [`plan:${mutation.ownerId}`]),
      );
    }
  }
}

/**
 * What each owner kind can invalidate once it has actually changed something.
 * `agent` is absent: its sources come from the exact columns that moved, via
 * `AGENT_COLUMN_SOURCES`, because a runtime state mutation always carries
 * `state` and the timing columns, often at their current values beside an
 * advanced observation tuple.
 */
const OWNER_KIND_SOURCES = {
  task: ["tasks"],
  plan: ["plans", "plans.current", "plans.detail"],
  plan_create: ["plans", "plans.current", "plans.detail"],
  plan_cycle_claim: ["plans", "plans.current", "plans.detail"],
  validation: ["validations", "validations.active", "validations.detail"],
  validation_create: ["validations", "validations.active", "validations.detail"],
  todo: ["todos", "todos.detail", "todos.questions"],
  todo_create: ["todos", "todos.detail", "todos.questions"],
  user_question_create: ["todos", "todos.detail", "todos.questions"],
  artifact: ["artifacts", "artifacts.detail"],
  artifact_create: ["artifacts", "artifacts.detail"],
  runtime_input_settle: ["task_effects", "task_effects.runtime_input"],
  agent: [],
  agent_create: [],
} as const satisfies Record<TaskOwnerMutation["ownerKind"], readonly TaskEntityDependencySource[]>;

/** Every value an owner mutation's `expected`/`changes` pair can hold. */
type OwnerMutationValue = Date | string | number | boolean | object | null | undefined;

function ownerValuesEqual(left: OwnerMutationValue, right: OwnerMutationValue): boolean {
  if (left instanceof Date || right instanceof Date) {
    return (
      (left instanceof Date ? left.getTime() : left) ===
      (right instanceof Date ? right.getTime() : right)
    );
  }
  return isDeepStrictEqual(left, right);
}

type OwnerMutationWithPreImage = Extract<TaskOwnerMutation, { expected: object; changes: object }>;

/**
 * Keys of `changes` whose value differs from the pre-image. A key the pre-image
 * does not carry counts as changed: without a baseline there is nothing to prove
 * it stood still.
 */
function changedOwnerKeys(mutation: OwnerMutationWithPreImage): string[] {
  const before: Record<string, OwnerMutationValue> = { ...mutation.expected };
  const after: Record<string, OwnerMutationValue> = { ...mutation.changes };
  return Object.keys(after).filter(
    (key) => !(key in before) || !ownerValuesEqual(before[key], after[key]),
  );
}

function agentSourcesForKeys(keys: readonly string[]): TaskEntityDependencySource[] {
  const sources = new Set<TaskEntityDependencySource>();
  for (const key of keys) {
    if (key in AGENT_COLUMN_SOURCES) {
      for (const source of AGENT_COLUMN_SOURCES[key as AgentColumn]) sources.add(source);
      continue;
    }
    // Not a column of `agents`, so nothing here can say what reads it. Declare
    // the widest agent sources rather than let an unclassified key go silent.
    sources.add("agents.live");
    sources.add("agents.detail");
  }
  return [...sources];
}

/**
 * The dependency sources a set of owner mutations actually moved.
 *
 * The diff is per key, not per mutation, and that is the whole point. The
 * runtime's `AgentStateChanged` handler sends the same owner mutation shape on
 * every applied report: `state`, `retryNotBefore`, `retryReason` and the timing
 * spread, often at their current values, with the observation tuple advanced.
 * Deciding at mutation granularity, or mapping the whole `changes` key set,
 * would report `agents.live` on every one of them and republish the entire task
 * detail.
 */
export function taskEntitySourcesForOwnerMutations(
  mutations: readonly TaskOwnerMutation[],
): TaskEntityDependencySource[] {
  const sources = new Set<TaskEntityDependencySource>();
  for (const mutation of mutations) {
    if (mutation.ownerKind === "agent") {
      for (const source of agentSourcesForKeys(changedOwnerKeys(mutation))) sources.add(source);
      continue;
    }
    if (mutation.ownerKind === "agent_create") {
      for (const source of agentSourcesForKeys(Object.keys(mutation.values))) sources.add(source);
      continue;
    }
    // A create or a claim has no pre-image: the row is new, so it changed.
    const changed = !("expected" in mutation) || changedOwnerKeys(mutation).length > 0;
    if (!changed) continue;
    for (const source of OWNER_KIND_SOURCES[mutation.ownerKind]) sources.add(source);
  }
  return [...sources];
}
