import { sshPushExecutionSchema } from "./git-push-witness";
import {
  purgeRepositorySchema,
  sessionPurgeAddressSchema,
  sessionPurgeOwnerSchema,
} from "@/server/engine/session-purge-owner";
import {
  reportedProcessIdentitiesSchema,
  runtimeProcessingFailurePayloadSchema,
} from "@/server/runtime/runtime-processing-failure-contract";
import {
  baseBranchProvisionPayloadSchema,
  firstStartProvisionEffectIdSchema,
  firstStartRecoverySchema,
  refineFirstStartProvision,
} from "@/lib/task-state/first-start-provision";
import {
  resultAcceptOutcomeReasons,
  resultAcceptOutcomeStatuses,
} from "@/lib/result-accept-outcome";
import { conversationBranchRolloverPayloadSchema } from "@/server/engine/results/conversation-branch-rollover-contract";
import {
  goalDocumentManifestEntrySchema,
  goalDocumentPublicationActorSchema,
} from "@/server/engine/results/goal-document-publication-schema";
import { resultAcceptanceWireSchema } from "@/server/engine/results/acceptance-wire";
import { resultDocumentPublicationRefSchema } from "@/server/engine/results/document-publication-schema";
import { codeTargetLaunchSchema } from "@/server/db/json-types";
import { runtimeRestartBudgetSchema } from "./runtime-spawn-contract";
import { terminalMemoryRepairPayloadSchema } from "@/server/engine/memory/terminal-repair-contract";
import { repairCoordinatorPayloadSchema } from "@/server/engine/memory/repair-coordinator-contract";
import {
  durableLinkedRepoSchema,
  durableSpawnLaunchSchema,
} from "@/server/task-state/durable-spawn-launch";
/**
 * Typed inputs for the Wave 1 durable-effect outbox.
 *
 * Runtime-owner requirements are read from EFFECT_SEMANTICS rather than
 * repeated here. That keeps the arming boundary and the frozen semantic table
 * from acquiring two independently maintained runtime-kind lists.
 */
import { z } from "zod";
import { verifiedGitRepositorySchema } from "@/server/git/verified-repository-owner";
import { pinnedArchiveProvenanceSchema } from "@/server/git/pinned-archive-provenance";
import { NOTIFICATION_CATEGORIES } from "@/lib/notification-categories";
import { effectiveFirstStartLaunchSpecSchema } from "@/server/task-state/effective-launch";
import { goalStartWitnessSchema } from "@/server/task-state/goal-start-witness";
import {
  EFFECT_SEMANTICS,
  taskEffectKindSchema,
  taskEffectRuntimeOwnerSchema,
  type TaskEffectKind,
  type TaskEffectRuntimeOwner,
} from "@/lib/task-state/effects";
import {
  assertExactJsonBytes,
  cloneInertInput,
  MAX_EFFECT_INTENTS,
  type InertInputValue,
  type RuntimeInputValue,
} from "@/server/task-state/inert-input";

export const goalAnswerPropagationPayloadSchema = z
  .object({
    goalieTodoId: z.string().min(1),
    childTodoId: z.string().min(1),
    answers: z.array(z.string()).min(1),
    collab: z
      .object({
        recipient: z
          .object({
            childTodoId: z.string().min(1),
            childTaskId: z.string().min(1),
            childProjectId: z.string().min(1),
            childAdmissionId: z.string().min(1).nullable(),
            accountId: z.string().min(1),
          })
          .strict(),
        localWireframeSkips: z.array(z.string()),
      })
      .strict()
      .optional(),
  })
  .strict();

/** A child coordinator's answer to its parent's `ask_child` question, bound for the asker. */
export const parentAnswerPropagationPayloadSchema = z
  .object({
    mirrorTodoId: z.string().min(1),
    sourceTodoId: z.string().min(1),
    answers: z.array(z.string()).min(1),
  })
  .strict();

const replacementRemovalIdentitySchema = z.union([
  z
    .object({
      id: z.string().min(1),
      deliveryAttemptId: z.null(),
      sentSpawnIncarnationId: z.null(),
    })
    .strict(),
  z
    .object({
      id: z.string().min(1),
      deliveryAttemptId: z.string().min(1),
      sentSpawnIncarnationId: z.string().min(1),
    })
    .strict(),
]);
export const replacementStartFailureRepairPayloadSchema = z
  .object({
    agentId: z.number().int().positive(),
    identity: replacementRemovalIdentitySchema,
    executionGeneration: z.number().int().nonnegative(),
    spawnIncarnationId: z.string().min(1),
    error: z.string().max(4096),
    commandId: z.string().min(1),
  })
  .strict();
export type ReplacementStartFailureRepairPayload = z.infer<
  typeof replacementStartFailureRepairPayloadSchema
>;

export const resultAcceptOutcomePayloadSchema = z.strictObject({
  applyEffectId: z.string().min(1),
  attemptId: z.string().min(1),
  status: z.enum(resultAcceptOutcomeStatuses),
  changesReviewId: z.string().min(1).optional(),
  reasonCategory: z.enum(resultAcceptOutcomeReasons).optional(),
});

export const dbRepairPayloadSchema = z
  .object({
    repairKey: z.string().min(1),
    invalidationBinding: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    exactStops: reportedProcessIdentitiesSchema.optional(),
    taskPauseResume: z
      .object({ resumeOwnerId: z.string().min(1) })
      .strict()
      .optional(),
    dreamWake: z.json().optional(),
    forkBatch: z.json().optional(),
    replacementStartFailure: replacementStartFailureRepairPayloadSchema.optional(),
    goalAnswerPropagation: goalAnswerPropagationPayloadSchema.optional(),
    parentAnswerPropagation: parentAnswerPropagationPayloadSchema.optional(),
    resultAcceptOutcome: resultAcceptOutcomePayloadSchema.optional(),
    /** A failed child's close reclaims its worktrees: nothing is left to recover. */
    childClosedWorktreesReclaimed: z.literal(true).optional(),
    validatorLossCaptured: z.literal(true).optional(),
    validatorRestartLoss: z
      .object({
        validationIds: z.array(z.string().min(1)),
        reason: z.string().min(1),
        mode: z.enum(["retirement", "exit"]).optional(),
        witness: z
          .object({
            runtimeId: z.string().min(1).nullable(),
            spawnIncarnationId: z.string().min(1).nullable(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .refine(
        (loss) =>
          loss.mode === "retirement"
            ? loss.witness !== undefined
            : loss.witness === undefined && loss.validationIds.length > 0,
        { message: "Retirement requires a witness; other losses require captured validations" },
      )
      .optional(),
  })
  .strict();

export const archiveRetirementCleanupSchema = z
  .object({
    goalTaskId: z.string().min(1),
    commandId: z.string().min(1),
    retiredAt: z.iso.datetime(),
    mustStop: z.boolean(),
  })
  .strict();

export interface EffectIntentSpec {
  payloadSchema: z.ZodType;
  requiresRuntimeOwner: boolean;
}

function intentSpec<K extends TaskEffectKind, S extends z.ZodType>(
  kind: K,
  payloadSchema: S,
): {
  payloadSchema: S;
  requiresRuntimeOwner: (typeof EFFECT_SEMANTICS)[K]["requiresRuntimeOwnerFences"];
} {
  return {
    payloadSchema,
    requiresRuntimeOwner: EFFECT_SEMANTICS[kind].requiresRuntimeOwnerFences,
  };
}

const retainedWorkspaceRuntimeStopPayloadSchema = z
  .object({
    reason: z.literal("successful Other scratch retention"),
    workspaceRetention: z.object({ worktreePath: z.string().min(1) }).strict(),
  })
  .strict();

const ordinaryRuntimeStopPayloadSchema = z
  .object({
    reason: z.string().min(1),
    taskPause: z
      .union([
        z.object({ resumeOwnerId: z.string().min(1), pauseEventId: z.string().min(1) }).strict(),
        z
          .object({
            cancelledForkRootAttemptId: z.string().min(1),
            pauseEventId: z.string().min(1),
          })
          .strict(),
      ])
      .optional(),
    purpose: z.literal("nudge_loop").optional(),
    manualReplacement: z
      .object({
        commandId: z.string().min(1),
        restartBudget: z.enum(["manual_reset", "charge"]).optional(),
        /** The successor resumes the failed turn with a recorded continue. */
        continueTurn: z.literal(true).optional(),
      })
      .strict()
      .optional(),
    idleRest: z
      .object({
        idleSince: z.iso.datetime(),
        turnEpoch: z.number().int().nonnegative(),
        requestedAt: z.iso.datetime(),
        /** Frozen TTL clock for an explicit idle-cutoff override. */
        eligibilityAt: z.iso.datetime().optional(),
      })
      .strict()
      .optional(),
    abandonedDreamShutdown: z.object({ shutdownRequestedAt: z.iso.datetime() }).strict().optional(),
    validatorRecycleToken: z.string().min(1).optional(),
    goalAcceptanceFreezeToken: z.string().min(1).optional(),
    conversationRolloverId: z.string().min(1).optional(),
    executionInvalidationCleanup: purgeRepositorySchema
      .extend({
        supersedingExecutionGeneration: z.number().int().positive(),
        worktreePath: z.string(),
        purgeSession: z.boolean(),
        reconciliationWitnessId: z.string().min(1).optional(),
      })
      .optional(),
  })
  .strict();

const patHostRetirementRuntimeStopPayloadSchema = z
  .object({
    reason: z.literal("PAT host retirement"),
    patHostRetirement: z.literal(true),
  })
  .strict();

export const runtimeStopPayloadSchema = z.union([
  patHostRetirementRuntimeStopPayloadSchema,
  retainedWorkspaceRuntimeStopPayloadSchema,
  ordinaryRuntimeStopPayloadSchema,
]);

export const inputInterruptPayloadSchema = z
  .object({
    pendingInputId: z.string().min(1),
    nudgeKind: z.string().min(1).optional(),
    /** Ignored. Effects already armed may carry it, and the schema is strict. */
    consultationOnly: z.boolean().optional(),
  })
  .strict();

export const chatMentionWitnessSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("plan"), planId: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal("result_attempt"),
      resultId: z.string().min(1),
      attemptId: z.string().min(1),
    })
    .strict(),
]);
export type ChatMentionWitness = z.infer<typeof chatMentionWitnessSchema>;

/**
 * Per-kind payload registry. Target carries the principal object identity;
 * payload carries the immutable arguments the eventual owning wave will need.
 */
export const EFFECT_INTENT_SPECS = {
  chat_mention_route: intentSpec(
    "chat_mention_route",
    z
      .object({
        eventId: z.string().min(1),
        commandId: z.string().min(1),
        text: z.string(),
        userId: z.string().min(1),
        userWire: z.string().min(1),
        witness: chatMentionWitnessSchema.optional(),
        attemptId: z.string().min(1).optional(),
        retryRecipients: z
          .array(
            z
              .object({
                agentId: z.number().int().positive().nullable(),
                roleId: z.string().min(1),
                wire: z.string(),
              })
              .strict(),
          )
          .optional(),
        coordinatorAddressed: z.boolean(),
        mentionOnly: z.boolean(),
        surface: z
          .enum([
            "question_answer",
            "question_dismissal",
            "tui_answer",
            "plan_rejection",
            "replanning",
            "result_changes",
          ])
          .optional(),
        validation: z.literal("join_only").optional(),
        targets: z
          .array(
            z
              .object({
                roleId: z.string().min(1),
                wire: z.string().min(1).optional(),
                agentId: z.number().int().positive().nullable(),
              })
              .strict(),
          )
          .max(256),
      })
      .strict(),
  ),
  conversation_branch_rollover: intentSpec(
    "conversation_branch_rollover",
    conversationBranchRolloverPayloadSchema,
  ),
  base_branch_provision: intentSpec("base_branch_provision", baseBranchProvisionPayloadSchema),
  // Armed only where the directory is meant to go: cancellation, abandonment,
  // purge, delete. A failed close arms `runtime_stop` instead and leaves the
  // tree, the uploads and the task tmp dir exactly as the agent left them.
  worktree_cleanup: intentSpec(
    "worktree_cleanup",
    z
      .object({
        // Retention cleanup still purges sessions/uploads after eager cleanup
        // has already blanked the worktree path.
        worktreePath: z.string(),
        runtimeId: z.string().min(1).nullable(),
        executionGeneration: z.number().int().nonnegative(),
        spawnIncarnationId: z.string().min(1).nullable(),
        repository: verifiedGitRepositorySchema.optional(),
        purgeSessions: z.boolean().optional(),
        deleteAllUploads: z.boolean().optional(),
        archiveRetirement: archiveRetirementCleanupSchema.optional(),
      })
      .strict(),
  ),
  agent_session_purge: intentSpec(
    "agent_session_purge",
    z
      .object({
        parentEffectId: z.string().min(1),
        cycle: z.number().int().nonnegative(),
        runtimeId: z.string().min(1),
        sessions: z.array(sessionPurgeAddressSchema).max(256),
      })
      .strict(),
  ),
  repository_mergeability_probe: intentSpec(
    "repository_mergeability_probe",
    z
      .object({
        projectId: z.string(),
        artifactId: z.string(),
        generation: z.string(),
        observation: z.string(),
        repoUrl: z.string(),
        provider: z.enum(["github", "gitlab"]).nullable(),
        repoId: z.string().nullable(),
        providerId: z.string(),
        headSha: z.string(),
        branch: z.string(),
        targetBranch: z.string(),
        agentId: z.number(),
        parentEffectId: z.string().optional(),
      })
      .strict(),
  ),
  repository_lineage_probe: intentSpec(
    "repository_lineage_probe",
    z
      .object({
        parentEffectId: z.string().min(1),
        receiptId: z.string().min(1),
        candidateSha: z.string().min(1),
        targetSha: z.string().min(1),
        mergeSha: z.string().min(1),
        attemptId: z.string().min(1),
      })
      .strict(),
  ),
  pr_close: intentSpec(
    "pr_close",
    z
      .object({
        closure: z
          .object({ kind: z.enum(["abandoned", "error_archived"]), stamp: z.iso.datetime() })
          .strict(),
        repository: z
          .object({
            provider: z.enum(["github", "gitlab"]),
            host: z.string().min(1),
            forgeRepoId: z.string().min(1),
            repoUrl: z.string().min(1),
          })
          .strict(),
        request: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("operation"), id: z.uuid() }).strict(),
          z
            .object({
              kind: z.literal("known"),
              id: z.string().min(1),
              number: z.number().int().positive(),
              headBranch: z.string().min(1),
              baseBranch: z.string().min(1).optional(),
            })
            .strict(),
        ]),
      })
      .strict(),
  ),
  task_data_purge: intentSpec(
    "task_data_purge",
    z
      .object({
        deleteAllUploads: z.boolean().optional(),
        sessionOwners: z.array(sessionPurgeOwnerSchema).max(256),
      })
      .strict(),
  ),
  goal_cascade: intentSpec(
    "goal_cascade",
    z
      .object({
        goalId: z.string().min(1),
        reason: z.enum(["cancelled", "completed", "failed"]).optional(),
      })
      .strict(),
  ),
  goal_reached_publish: intentSpec(
    "goal_reached_publish",
    z.object({ goalTaskId: z.string().min(1) }).strict(),
  ),
  validation_runtime_deleted_notice: intentSpec(
    "validation_runtime_deleted_notice",
    z
      .object({
        requestId: z.string().min(1),
        runtimeId: z.string().min(1),
      })
      .strict(),
  ),
  // Legacy persisted hints settle as identity-checked no-ops; no production writer emits them.
  queue_hint: intentSpec("queue_hint", z.object({ queueId: z.string().min(1) }).strict()),
  db_repair: intentSpec("db_repair", dbRepairPayloadSchema),
  result_member_merge: intentSpec(
    "result_member_merge",
    z.object({ commandRowId: z.string().min(1) }).strict(),
  ),
  provider_merge_reconcile: intentSpec(
    "provider_merge_reconcile",
    z.discriminatedUnion("mode", [
      z
        .object({
          mode: z.literal("receipt"),
          receiptId: z.string().min(1),
          pinnedArchive: pinnedArchiveProvenanceSchema.optional(),
          /** Retained receipt effects with an exact publication binding remain replayable. */
          exactArchivePublicationId: z.string().min(1).optional(),
        })
        .strict(),
      z
        .object({
          mode: z.literal("binding_repair"),
          pinnedArchive: pinnedArchiveProvenanceSchema.optional(),
          receiptId: z.string().min(1),
          sourceReceiptId: z.string().min(1),
          attemptId: z.string().min(1),
        })
        .strict(),
    ]),
  ),
  commit_artifact_reconcile: intentSpec(
    "commit_artifact_reconcile",
    z
      .object({
        /** The agent whose branch this is. Not the row's `agent_id` column:
         * that is written only through a runtime-owner fence, and this kind
         * has none — a rebase is a fact about the branch whichever incarnation
         * made it. */
        agentId: z.number().int().positive(),
        /** The branch the agent was assigned, which is the ref the runtime walks. */
        branch: z.string().min(1),
        /** The physical repository authority captured with the branch observation. */
        repository: verifiedGitRepositorySchema.optional(),
        /** Pinned local reads carry an observed credential identity, never a token. */
        pinned: z
          .strictObject({
            executionGeneration: z.number().int().nonnegative(),
            credentialKey: z.string().min(1),
          })
          .optional(),
        /** The task's resolved base when this was armed. Diagnostic only: the
         * handler re-resolves the base from the task and project on every
         * attempt and fences the apply on it. Null for a repo-less project and
         * on rows armed from the raw `tasks.base_branch` column. */
        baseBranch: z.string().min(1).nullable(),
        /** Where the branch pointed when this was armed. Diagnostic only: the
         * reply names the head it actually walked, and that is what the apply
         * fences on. */
        observedHead: z.string().regex(/^[0-9a-f]{7,64}$/i),
      })
      .strict(),
  ),
  git_push: intentSpec(
    "git_push",
    z
      .object({
        pushId: z.string().min(1).max(128),
        sshExecution: sshPushExecutionSchema.optional(),
      })
      .strict(),
  ),
  result_publish: intentSpec(
    "result_publish",
    z
      .object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        resultId: z.string().min(1),
        attemptId: z.string().min(1),
        primaryItemId: z.string().min(1),
        provider: z.enum(["github", "gitlab"]),
        repoUrl: z.string().min(1),
        baseBranch: z.string().min(1),
        headBranch: z.string().min(1),
        submittedHeadSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
        coordinatorAgentId: z.number().int().positive(),
        executionGeneration: z.number().int().nonnegative(),
        spawnIncarnationId: z.string().min(1).nullable(),
        publicationCommandId: z.string().min(1),
        runtimeCommandId: z.string().min(1),
      })
      .strict(),
  ),
  terminal_memory_repair: intentSpec("terminal_memory_repair", terminalMemoryRepairPayloadSchema),
  memory_repair_coordinator: intentSpec(
    "memory_repair_coordinator",
    repairCoordinatorPayloadSchema,
  ),
  memory_conflict_materialize: intentSpec(
    "memory_conflict_materialize",
    z
      .object({
        pendingInputId: z.string().min(1),
        recipientAgentId: z.number().int().positive(),
        incarnationId: z.string().nullable(),
        executionGeneration: z.number().int().nonnegative().nullable(),
        heads: z
          .array(
            z
              .object({
                stageId: z.string().min(1),
                revision: z.number().int().positive(),
                seq: z.number().int().positive(),
              })
              .strict(),
          )
          .max(10000),
      })
      .strict(),
  ),
  memory_stage_discard: intentSpec(
    "memory_stage_discard",
    z
      .object({
        closureStamp: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("abandoned"), stamp: z.iso.datetime() }).strict(),
          z.object({ kind: z.literal("error_archived"), stamp: z.iso.datetime() }).strict(),
        ]),
      })
      .strict(),
  ),
  memory_stage_publish_direct: intentSpec(
    "memory_stage_publish_direct",
    z
      .object({
        closureStamp: z.object({ kind: z.literal("success"), stamp: z.iso.datetime() }).strict(),
      })
      .strict(),
  ),
  result_document_apply: intentSpec(
    "result_document_apply",
    z
      .object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        resultId: z.string().min(1),
        attemptId: z.string().min(1),
        documentDestination: z
          .discriminatedUnion("kind", [
            z.object({ kind: z.literal("global") }).strict(),
            z.object({ kind: z.literal("goal_stage"), goalTaskId: z.string().min(1) }).strict(),
          ])
          .optional(),
        proposalIds: z.array(z.string().min(1)),
        providerProposalIds: z.array(z.string().min(1)),
        repositoryMergeRequired: z.boolean(),
        startedEventId: z.string().min(1),
        serverCompletion: z
          .object({
            reviewId: z.string().min(1),
            requestHash: z.string().regex(/^[0-9a-f]{64}$/),
            taskId: z.string().min(1),
            projectId: z.string().min(1),
            actorUserId: z.string().min(1),
            commandId: z.string().min(1),
            expectedRevision: z.number().int().nonnegative(),
            expectedCycle: z.number().int().positive(),
          })
          .strict()
          .optional(),
        goalDocumentManifest: z.array(goalDocumentManifestEntrySchema).optional(),
        goalDocumentActor: goalDocumentPublicationActorSchema.optional(),
        managerResolvedMemoryHeads: z
          .array(
            z
              .object({
                stageId: z.string().min(1),
                revision: z.number().int().positive(),
                seq: z.number().int().positive(),
              })
              .strict(),
          )
          .optional(),
        memory: z
          .object({
            ownerTaskId: z.string().min(1),
            destination: z.union([
              z.literal("shared"),
              z.object({ goalTaskId: z.string().min(1) }).strict(),
            ]),
            manifest: z.array(
              z
                .object({ stageId: z.string().min(1), revision: z.number().int().positive() })
                .strict(),
            ),
          })
          .strict()
          .optional(),
        repositoryMerge: z
          .object({
            receiptId: z.string().min(1),
            publicationId: z.string().min(1),
            reviewId: z.string().min(1),
            provider: z.enum(["github", "gitlab"]),
            providerPullRequestId: z.string().min(1),
            prNumber: z.number().int().positive(),
            headBranch: z.string().min(1),
            submittedHeadSha: z.string().min(1),
            terminalHeadSha: z.string().min(1),
            mergeCommitSha: z.string().min(1),
            reviewCommandId: z.string().min(1),
            reviewRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
            memberMerge: z
              .object({
                commandRowId: z.string().min(1),
                actorUserId: z.string().min(1),
                commandId: z.string().min(1),
                requestHash: z.string().regex(/^[0-9a-f]{64}$/),
                /** The command's frozen Accept and publish choice. */
                documentPublication: resultDocumentPublicationRefSchema.optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        acceptance: resultAcceptanceWireSchema.optional(),
        acceptanceRequestHash: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      })
      .strict(),
  ),
  agent_spawn_request: intentSpec(
    "agent_spawn_request",
    z
      .object({
        restartBudget: z.enum(["charge", "manual_reset", "none"]).optional(),
        purpose: z.enum(["pending_input", "runtime_reconnect"]).optional(),
        coordinatorWakeId: z.string().min(1).optional(),
        invalidationBinding: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        /** The converted spawn resumes the failed turn with a recorded continue. */
        continueTurn: z.literal(true).optional(),
      })
      .strict(),
  ),
  runtime_spawn: intentSpec(
    "runtime_spawn",
    z
      .object({
        requestId: z.string().min(1),
        codeTargetLaunch: codeTargetLaunchSchema.optional(),
        launch: durableSpawnLaunchSchema.optional(),
        credentialReissueRepo: z.string().min(1).optional(),
        restartBudget: runtimeRestartBudgetSchema.optional(),
        recoveryRequestId: z.string().min(1).optional(),
        /** Sent as the spawn's first input; its transcript row already exists. */
        continueInput: z
          .object({ text: z.string().min(1), triggeringEventId: z.string().min(1) })
          .strict()
          .optional(),
        userCommandId: z.string().min(1).max(512).optional(),
        autoResumeOnQuota: z.boolean().optional(),
        firstStart: z.boolean().optional(),
        firstStartProvisionEffectId: firstStartProvisionEffectIdSchema.optional(),
        firstStartRecovery: firstStartRecoverySchema.optional(),
        firstStartLinkedRepos: z.array(durableLinkedRepoSchema).max(64).optional(),
        firstStartParentBranch: z.string().min(1).max(4096).optional(),
        firstStartExpectedParentSha: z
          .string()
          .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
          .optional(),
        // Legacy persisted identity: decode/replay only; no live claim authority.
        schedulerClaimId: z.string().min(1).nullable().optional(),
        schedulerClaim: z
          .object({
            id: z.string().min(1),
            projectId: z.string().min(1),
            queueId: z.string().min(1),
            runtimeId: z.string().min(1),
            kind: z.literal("start"),
            cycle: z.number().int().nonnegative(),
            planId: z.null(),
            slotKey: z.string().min(1),
            queueRuntimeId: z.string().min(1).nullable().optional(),
          })
          .strict()
          .nullable()
          .optional(),
        startConfigurationHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        effectiveLaunch: effectiveFirstStartLaunchSpecSchema.optional(),
        goalStartWitness: goalStartWitnessSchema.optional(),
      })
      .strict()
      .superRefine((payload, ctx) => {
        refineFirstStartProvision(payload, ctx);
        if (
          payload.firstStartExpectedParentSha !== undefined &&
          (payload.firstStart !== true || payload.firstStartParentBranch === undefined)
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["firstStartExpectedParentSha"],
            message: "Expected first-start parent SHA requires a first-start parent branch",
          });
        }
      }),
  ),
  replanning_interrupt: intentSpec(
    "replanning_interrupt",
    z.object({ requestEventId: z.string().min(1) }).strict(),
  ),
  input_interrupt: intentSpec("input_interrupt", inputInterruptPayloadSchema),
  runtime_stop: intentSpec("runtime_stop", runtimeStopPayloadSchema),
  runtime_wake: intentSpec(
    "runtime_wake",
    z
      .object({
        reason: z.string().min(1),
        codeTargetLaunch: codeTargetLaunchSchema.optional(),
        freshBranch: z.literal(true).optional(),
        firstStartParentBranch: z.string().min(1).optional(),
        restartBudget: runtimeRestartBudgetSchema.optional(),
        schedulerClaimId: z.string().min(1).optional(),
        schedulerClaimSlotKey: z.string().min(1).optional(),
      })
      .strict(),
  ),
  runtime_input: intentSpec(
    "runtime_input",
    z
      .object({
        input: z.string().min(1),
        triggeringEventId: z.string().min(1).optional(),
        validationId: z.string().min(1).optional(),
      })
      .strict(),
  ),
  automatic_validation_kick: intentSpec(
    "automatic_validation_kick",
    z.union([
      z.object({ planId: z.string().min(1) }).strict(),
      z.object({ ownerKind: z.literal("plan"), planId: z.string().min(1) }).strict(),
      z
        .object({
          ownerKind: z.literal("result"),
          resultId: z.string().min(1),
          attemptId: z.string().min(1),
        })
        .strict(),
    ]),
  ),
  automatic_plan_approval: intentSpec(
    "automatic_plan_approval",
    z.object({ planId: z.string().min(1), validationId: z.string().min(1) }).strict(),
  ),
  approved_plan_release: intentSpec(
    "approved_plan_release",
    z.object({ planId: z.string().min(1) }).strict(),
  ),
  web_push: intentSpec(
    "web_push",
    z.union([
      z
        .object({
          stage: z.literal("fanout"),
          userId: z.string().min(1),
          category: z.enum(NOTIFICATION_CATEGORIES),
          title: z.string().min(1),
          body: z.string(),
          url: z.string().min(1),
        })
        .strict(),
      z
        .object({
          stage: z.literal("subscription"),
          userId: z.string().min(1),
          subscriptionId: z.string().min(1),
          title: z.string().min(1),
          body: z.string(),
          url: z.string().min(1),
        })
        .strict(),
      // Decode-only compatibility for effects armed before user/category/url
      // fanout became durable. They cannot be safely rerouted to a user and are
      // treated as already-suppressed by the handler.
      z
        .object({
          subscriptionId: z.string().min(1),
          title: z.string().min(1),
          body: z.string(),
        })
        .strict(),
    ]),
  ),
  goal_child_replacement_retire: intentSpec("goal_child_replacement_retire", z.object({}).strict()),
  // The findings are frozen at settlement on purpose. One of them can be
  // resolved or superseded between the settling commit and the claim, and a
  // target can own several rounds, so re-querying at dispatch would name a
  // different set or none at all.
  validation_budget_failure: intentSpec(
    "validation_budget_failure",
    z
      .object({
        roundId: z.string().min(1),
        targetKind: z.enum(["plan", "result"]),
        targetId: z.string().min(1),
        kind: z.enum(["plan", "result"]),
        findingIds: z.array(z.string().min(1)).min(1),
      })
      .strict(),
  ),
  runtime_processing_failure: intentSpec(
    "runtime_processing_failure",
    runtimeProcessingFailurePayloadSchema,
  ),
  // The coordinator's committed exhaustion snapshot: only the effect matching
  // the agent's latest snapshot may close the task. `no_recovery` names one
  // error occurrence (`last_error_at`) whose policy has no automatic recovery.
  coordinator_exhaustion_failure: intentSpec(
    "coordinator_exhaustion_failure",
    z.discriminatedUnion("reason", [
      z
        .object({
          agentId: z.number().int().positive(),
          executionGeneration: z.number().int().nonnegative(),
          reason: z.enum(["retries", "restart_cap"]),
          errorKind: z.string().min(1).nullable(),
          restartAttempts: z.number().int().nonnegative(),
          restartWindowStartedAt: z.iso.datetime().optional(),
          autoStartCount: z.number().int().nonnegative().optional(),
        })
        .strict()
        .refine(
          ({ autoStartCount, restartWindowStartedAt }) =>
            (autoStartCount === undefined) !== (restartWindowStartedAt === undefined),
          "Expected either an automatic-start count or a legacy restart window",
        ),
      z
        .object({
          agentId: z.number().int().positive(),
          executionGeneration: z.number().int().nonnegative(),
          reason: z.literal("no_recovery"),
          errorKind: z.string().min(1),
          providerCode: z.string().min(1).nullable(),
          lastErrorAt: z.iso.datetime(),
        })
        .strict(),
    ]),
  ),
  webhook_merge_conflict_notice: intentSpec(
    "webhook_merge_conflict_notice",
    z
      .object({
        repository: z
          .strictObject({
            provider: z.enum(["github", "gitlab"]),
            host: z.string().min(1),
            forgeRepoId: z.string().min(1),
            repoUrl: z.url(),
            pullRequestId: z.string().min(1).optional(),
          })
          .optional(),
        projectId: z.string().min(1),
        artifactId: z.string().min(1),
        eventId: z.string().min(1),
        headSha: z.string().nullable(),
        prNumber: z.number().int().positive(),
        targetBranch: z.string().min(1),
      })
      .strict(),
  ),
  webhook_ci_completion: intentSpec(
    "webhook_ci_completion",
    z
      .object({
        projectId: z.string().min(1),
        artifactId: z.string().min(1),
        eventId: z.string().min(1),
        headSha: z.string().nullable(),
        checkIdentity: z.string().min(1),
        repository: z
          .object({
            provider: z.enum(["github", "gitlab"]),
            host: z.string().min(1),
            forgeRepoId: z.string().min(1),
            repoUrl: z.url(),
          })
          .strict()
          .optional(),
        statusRevision: z.number().int().nonnegative().optional(),
        statusKeys: z.array(z.string()).optional(),
        prNumber: z.number().int().positive().optional(),
        succeeded: z.array(z.string()),
        failed: z.array(z.string()),
        failedJobs: z.array(z.object({ name: z.string(), id: z.string() }).strict()).optional(),
        outputSummary: z.string().optional(),
        errorByCheck: z.record(z.string(), z.string()).optional(),
      })
      .strict(),
  ),
} satisfies Record<TaskEffectKind, EffectIntentSpec>;

type RuntimeOwnerFor<K extends TaskEffectKind> =
  (typeof EFFECT_SEMANTICS)[K]["requiresRuntimeOwnerFences"] extends true
    ? { runtimeOwner: TaskEffectRuntimeOwner }
    : { runtimeOwner?: never };

export type TaskEffectIntent = {
  [K in TaskEffectKind]: {
    kind: K;
    target: string;
    payload: z.output<(typeof EFFECT_INTENT_SPECS)[K]["payloadSchema"]>;
    /** Delay relative to the authoritative DB clock. */
    delaySeconds?: number;
  } & RuntimeOwnerFor<K>;
}[TaskEffectKind];

/**
 * An effect intent after the transition kernel has assigned the row identity.
 * The id is allocated before the snapshot is built so a runtime-input intent
 * can be named by `pendingRuntimeInputEffectIds` and validated with the rest of
 * the owner picture before either row is written.
 */
export type PreallocatedTaskEffectIntent = TaskEffectIntent & { id: string };

const intentEnvelopeSchema = z
  .object({
    kind: taskEffectKindSchema,
    target: z.string().min(1),
    delaySeconds: z.number().nonnegative().optional(),
  })
  .loose();

export class EffectIntentValidationError extends Error {
  readonly code = "INVALID_EFFECT_INTENT";

  constructor(
    readonly kind: string,
    readonly detail: string,
  ) {
    super(`Invalid ${kind} effect intent: ${detail}`);
    this.name = "EffectIntentValidationError";
  }
}

export interface ValidatedEffectIntent {
  kind: TaskEffectKind;
  target: string;
  payload: object;
  delaySeconds: number;
  runtimeOwner: TaskEffectRuntimeOwner | null;
}

const EFFECT_INTENT_KEYS: readonly string[] = [
  "kind",
  "target",
  "payload",
  "delaySeconds",
  "runtimeOwner",
];

function inertIntentRecord(intent: InertInputValue): Record<string, InertInputValue> {
  if (intent === null || typeof intent !== "object" || Array.isArray(intent)) {
    throw new EffectIntentValidationError("unknown", "expected an object");
  }
  const prototype = Object.getPrototypeOf(intent) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new EffectIntentValidationError("unknown", "expected a plain object");
  }
  const record = intent as Record<string, InertInputValue>;
  const unknown = Object.keys(record).find((key) => !EFFECT_INTENT_KEYS.includes(key));
  if (unknown !== undefined) {
    throw new EffectIntentValidationError(
      typeof record.kind === "string" ? record.kind : "unknown",
      `unrecognized key: ${unknown}`,
    );
  }
  return record;
}

function validateInertEffectIntent(intent: InertInputValue): ValidatedEffectIntent {
  const record = inertIntentRecord(intent);
  const envelope = intentEnvelopeSchema.safeParse(intent);
  if (!envelope.success) {
    throw new EffectIntentValidationError(
      typeof record.kind === "string" ? record.kind : "unknown",
      z.prettifyError(envelope.error),
    );
  }

  const kind = envelope.data.kind;
  const spec = EFFECT_INTENT_SPECS[kind];
  const payload = spec.payloadSchema.safeParse(record.payload);
  if (!payload.success) {
    throw new EffectIntentValidationError(kind, z.prettifyError(payload.error));
  }

  const owner = taskEffectRuntimeOwnerSchema.safeParse(record.runtimeOwner);
  if (spec.requiresRuntimeOwner && !owner.success) {
    throw new EffectIntentValidationError(
      kind,
      `requires runtime owner fences: ${z.prettifyError(owner.error)}`,
    );
  }
  if (
    (kind === "replanning_interrupt" || kind === "input_interrupt") &&
    (!owner.success ||
      owner.data.spawnIncarnationId === undefined ||
      owner.data.turnEpoch === undefined)
  ) {
    throw new EffectIntentValidationError(
      kind,
      "requires an exact spawn incarnation and turn epoch",
    );
  }
  if (
    (kind === "runtime_spawn" || kind === "runtime_wake") &&
    owner.success &&
    owner.data.turnEpoch !== undefined
  ) {
    // Launch prep starts the spawned incarnation at turn epoch 0, so any epoch
    // fence on a start effect rejects its own launch at dispatch.
    throw new EffectIntentValidationError(
      kind,
      "must not carry a turn epoch: the launched incarnation starts at epoch 0",
    );
  }
  const legacyRetainedWorkspaceStop =
    kind === "runtime_stop" && "workspaceRetention" in payload.data;
  const legacyPatHostStop =
    kind === "runtime_stop" &&
    "patHostRetirement" in payload.data &&
    owner.success &&
    owner.data.executionGeneration === 0;
  if (
    kind === "runtime_stop" &&
    owner.success &&
    owner.data.spawnIncarnationId === undefined &&
    !legacyRetainedWorkspaceStop &&
    !legacyPatHostStop
  ) {
    throw new EffectIntentValidationError(kind, "requires the exact expected spawn incarnation");
  }
  if (!spec.requiresRuntimeOwner && record.runtimeOwner !== undefined) {
    throw new EffectIntentValidationError(kind, "runtime owner fences are not valid for this kind");
  }

  return {
    kind,
    target: envelope.data.target,
    payload: payload.data,
    delaySeconds: envelope.data.delaySeconds ?? 0,
    runtimeOwner: owner.success ? owner.data : null,
  };
}

/** Runtime validation remains mandatory even for callers written in TypeScript. */
export function validateEffectIntent(intent: TaskEffectIntent): ValidatedEffectIntent {
  const inert = cloneInertInput(intent, "effectIntent");
  const validated = validateInertEffectIntent(inert);
  assertExactJsonBytes(validated, "effectIntent");
  return validated;
}

/** @internal Input must have been produced by cloneInertInput. */
export function decodeTaskEffectIntentsFromInert(
  value: InertInputValue,
): readonly TaskEffectIntent[] {
  if (!Array.isArray(value)) {
    throw new EffectIntentValidationError("unknown", "expected an array of effect intents");
  }
  if (value.length > MAX_EFFECT_INTENTS) {
    throw new EffectIntentValidationError(
      "unknown",
      `expected at most ${String(MAX_EFFECT_INTENTS)} effect intents`,
    );
  }
  const identities = new Set<string>();
  return value.map((candidate) => {
    const record = inertIntentRecord(candidate);
    const validated = validateInertEffectIntent(candidate);
    const identity = `${validated.kind}\0${validated.target}`;
    if (identities.has(identity)) {
      throw new EffectIntentValidationError(
        validated.kind,
        `duplicate target ${validated.target} in one transition`,
      );
    }
    identities.add(identity);
    return {
      kind: validated.kind,
      target: validated.target,
      payload: validated.payload,
      ...(record.delaySeconds === undefined ? {} : { delaySeconds: validated.delaySeconds }),
      ...(validated.runtimeOwner === null ? {} : { runtimeOwner: validated.runtimeOwner }),
    } as TaskEffectIntent;
  });
}

/** Strictly decode effect data before a transition performs any database work. */
export function decodeTaskEffectIntents(value: RuntimeInputValue): readonly TaskEffectIntent[] {
  const inert = cloneInertInput(value, "effects");
  const decoded = decodeTaskEffectIntentsFromInert(inert);
  assertExactJsonBytes(decoded, "effects");
  return decoded;
}

/** Revalidate a kernel-preallocated intent without accepting caller-supplied ids at decode. */
export function validatePreallocatedEffectIntent(
  intent: PreallocatedTaskEffectIntent,
): ValidatedEffectIntent {
  const rawIntent = { ...intent };
  delete (rawIntent as Partial<PreallocatedTaskEffectIntent>).id;
  return validateEffectIntent(rawIntent);
}
