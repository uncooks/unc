import { checkRetainedAccess } from "@/server/git/remote-connection";
import {
  ForgeStartDenied,
  lockForgeStart,
  prepareForgeStart,
  retireForgeStart,
} from "@/server/integrations/forge/start-authority";
import { hasFirstStartRecoverySuccessor } from "@/server/task-state/effects/first-start-provision-recovery";
import { firstStartProvisionEffectIdSchema } from "@/lib/task-state/first-start-provision";
import { TRPCError } from "@trpc/server";
import { runtimeTaskEligibleSql } from "@/server/runtime/ownership";
import { dbErrorLogText } from "@/server/db/error";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import {
  retryWhileBusy,
  withDbRetry,
  LOCK_TIMEOUT_CONTENTION_RETRY,
  SHARED_CONTENTION_RETRY,
} from "@/server/db/retry";
import { limitLockWaits, withLimitedLockWaits } from "@/server/runtime/authority-gate";
import { withSchedulerAdmission } from "@/server/scheduler/admission-context";
import type { TerminalPrecondition } from "@/server/task-state/terminal-writers";
import { isLockContention } from "@/server/task-state/effects/lock-contention";
import { promptSnapshotFingerprint } from "@/lib/agent-rules";
import type { JsonValue } from "@/lib/json-value";
import { hasManagerAuthority } from "@/lib/manager-authority";
import { assertPendingAgentInputPayload } from "@/lib/pending-agent-input";
import { classifyTaskConsumer, startsPlanless } from "@/lib/task-policy";
import type { CommandIngress } from "@/lib/task-state/commands";
import { commandIdSchema } from "@/lib/task-state/commands";
import type { TaskState } from "@/lib/task-state/state";
import { formatResultAttemptRef, formatTaskRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import type { AgentConfig } from "@/server/db/json-types";
import { codeTargetLaunchSchema } from "@/server/db/json-types";
import { withReadConnection } from "@/server/db/read-connection";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { FrozenDocumentManifestEntry } from "@/server/db/schema";
import {
  agents,
  events,
  members,
  pendingAgentInputs,
  projects,
  projectGitRemotes,
  resultAttempts,
  resultItems,
  roles,
  runtimes,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
  validationFindings,
  workflows,
} from "@/server/db/schema";
import {
  resolveNewAgentExecutionTarget,
  resolvePreparedNewAgentExecutionTarget,
  resolveStoredAgentExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import { classifyAgentAudience } from "@/server/engine/agent-rule-prompts";
import {
  assertCodeTargetExecutionBinding,
  assertCodeTargetRepository,
  freezeCodeTargetLaunch,
  resolveCodeTargetExecutionTarget,
} from "@/server/engine/code-target-launch";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { freezeDocumentAwareInput, sameDocumentManifest } from "@/server/engine/document-manifest";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { buildGoalChildFindingPacket } from "@/server/engine/goal-child-finding-packet";
import { armHandoffStarted } from "@/server/engine/handoff-notices";
import {
  buildCoordinatorInitialPrompt,
  coordinatorPromptRosterSql,
} from "@/server/engine/lifecycle";
import {
  resolveLinkedRepoWorkspaces,
  type LinkedRepoWorkspace,
} from "@/server/engine/linked-repos";
import { terminalMemoryRepairOnlySql } from "@/server/engine/memory/terminal-repair-owner";
import { buildTaskAssignment, renderResultContract } from "@/server/engine/messages";
import {
  loadTaskChannelInventory,
  renderChannelSection,
  taskPromptChannelRowsSql,
  taskPromptChannelsFromRows,
} from "@/server/engine/messages/channels";
import { agentBranchName } from "@/server/engine/branch-names";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import type { EventRow } from "@/server/engine/pending-input-insert";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { preCreateWorkflowAgents } from "@/server/engine/plan";

import { resolveResultPolicy } from "@/server/engine/results/policy";
import {
  checkPinnedFirstStartBranch,
  isRuntimeEligibleForTask,
  runtimeTaskEligibilitySql,
} from "@/server/engine/runtime-pinning";
import {
  taskRepositoryFromRemote,
  assertPinnedRepositoryConnection,
  taskRepositoryIdentity,
  assertPinnedRepositoryReady,
  pinnedRepositoryMatchesSnapshot,
  readPinnedRepositoryReadiness,
  readTaskExecutionRepository,
  repositoryFactsSelection,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { readSelectedBaseProvisionIntent } from "@/server/task-state/goal-base-provision-intent";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { purgeDetachedTaskUploads } from "@/server/engine/upload-detach";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { withOutboxRetryBoundary } from "@/server/integrations/outbound/errors";
import { markChannelStatusDirty } from "@/server/integrations/outbound/status-snapshot";
import { composeTaskFieldForAgent } from "@/server/integrations/routing/agent-text";
import { armTaskInputMailbox, wakeIntegrationMailbox } from "@/server/integrations/routing/mailbox";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { browserCommandMetadata } from "@/server/task-state/browser-command-context";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import { durableLinkedRepoSchema } from "@/server/task-state/durable-spawn-launch";
import type { EffectiveFirstStartLaunchSpec } from "@/server/task-state/effective-launch";
import {
  canonicalJson,
  canonicalSha256,
  effectiveFirstStartLaunchMatches,
  effectiveFirstStartLaunchSemantics,
  effectiveFirstStartLaunchSpecSchema,
  resolveEffectiveFirstStartLaunchSpec,
} from "@/server/task-state/effective-launch";
import {
  armLifecycleEffects,
  lifecycleEffectOriginKey,
  preallocateEffectIntents,
} from "@/server/task-state/effects/arm";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { FIRST_START_TRANSIENT_RETRY_LIMIT } from "@/server/task-state/effects/first-start-retry-policy";
import {
  assertRuntimeSpawnRecoveryOwnership,
  runtimeSpawnAttemptFromEffect,
} from "@/server/task-state/effects/runtime-spawn";
import type { RuntimeSpawnAttempt } from "@/server/task-state/effects/runtime-spawn-contract";
import { seedTaskOwnerForPublication } from "@/server/task-state/entity-publication";
import type { GoalStartWitness } from "@/server/task-state/goal-start-witness";
import {
  assertLockedGoalStartWitness,
  goalStartWitnessSchema,
  resolveGoalStartWitness,
} from "@/server/task-state/goal-start-witness";
import {
  OwnerContext,
  lockAgentWorkflowOwner,
  lockTaskAppendOwner,
  lockTaskOwnerRow,
  readTaskAppendPreparation,
} from "@/server/task-state/owner-context";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import { applyTaskOwnerMutations } from "@/server/task-state/owner-mutations";
import { taskStateFromProjection, taskStateFromRow } from "@/server/task-state/row";
import { effectAgentIdIntegerSql } from "@/server/task-state/runtime-capacity";
import type { TaskStateProposal } from "@/server/task-state/transition-input";
import type { Tx } from "@/server/task-state/tx";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { isDeepStrictEqual } from "node:util";
import { ulid } from "ulid";
import { z } from "zod";
import { failForgeAssignment } from "@/server/engine/pending-input-outbox";
import { readSelectedStartBranch } from "@/server/git/remote-credentials";

export const firstStartActionEnvelopeSchema = z
  .object({
    commandId: commandIdSchema,
  })
  .loose();
export interface FirstStartActionEnvelope {
  /** Only task.startTask sets this. Null denotes a cursorless browser command. */
  editorCardChangeSeq?: number | null;
  commandId: string;
}

const firstStartEffectPayloadSchema = z
  .object({
    requestId: commandIdSchema,
    codeTargetLaunch: codeTargetLaunchSchema.optional(),
    restartBudget: z.enum(["none", "charge", "manual_reset"]).optional(),
    credentialReissueRoot: z.string().min(1).optional(),
    credentialReissueRepo: z.string().min(1).optional(),
    autoResumeOnQuota: z.boolean(),
    firstStart: z.literal(true),
    firstStartProvisionEffectId: firstStartProvisionEffectIdSchema.optional(),
    firstStartLinkedRepos: z.array(durableLinkedRepoSchema).max(64).optional(),
    firstStartParentBranch: z.string().optional(),
    firstStartExpectedParentSha: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
      .optional(),
    // Legacy persisted identity: decode/replay only; never select placement or mint a claim.
    schedulerClaimId: z.string().nullable().optional(),
    schedulerClaim: z
      .object({
        id: z.string(),
        projectId: z.string(),
        queueId: z.string(),
        runtimeId: z.string(),
        kind: z.literal("start"),
        cycle: z.number().int().nonnegative(),
        planId: z.null(),
        slotKey: z.string(),
        queueRuntimeId: z.string().min(1).nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    startConfigurationHash: z.string().regex(/^[a-f0-9]{64}$/),
    effectiveLaunch: effectiveFirstStartLaunchSpecSchema,
    goalStartWitness: goalStartWitnessSchema,
    transientRetries: z.number().int().min(0).max(FIRST_START_TRANSIENT_RETRY_LIMIT).optional(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    if (
      payload.firstStartExpectedParentSha !== undefined &&
      payload.firstStartParentBranch === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["firstStartParentBranch"],
        message: "Expected first-start parent SHA requires its parent branch",
      });
    }
  });

function firstStartProposal(state: TaskState, phase: "plan" | "execute"): TaskStateProposal {
  return {
    baseRevision: state.revision,
    pausedAt: state.pausedAt,
    pausedBy: state.pausedBy,
    cycle: state.cycle,
    phase,
    outcome: state.outcome,
    closure: state.closure,
    planGate: phase === "plan" ? "authoring" : "none",
    assessMode: "none",
    attention: state.attention,
    activity: state.activity,
    mode: state.mode,
    currentPlanId: state.currentPlanId,
    activePlanValidationRoundId: state.activePlanValidationRoundId,
    activeResultValidationRoundId: state.activeResultValidationRoundId,
    deliverableReviewOwner: state.deliverableReviewOwner,
    pendingUserQuestionIds: state.pendingUserQuestionIds,
    pendingRuntimeInputEffectIds: state.pendingRuntimeInputEffectIds,
    pendingRuntimeInputEffectIndexes: [],
    health: state.health,
  };
}

function firstStartStateFromRow(row: typeof taskStates.$inferSelect): TaskState {
  return taskStateFromProjection(taskStateFromRow(row), {
    attention: [],
    activity: [],
    mode: [],
    currentPlanId: null,
    activePlanValidationRoundId: null,
    activeResultValidationRoundId: null,
    deliverableReviewOwner: null,
    pendingUserQuestionIds: [],
    pendingRuntimeInputEffectIds: [],
    health: "healthy",
  });
}

interface FirstStartLifecycleResult {
  id: string;
  taskId: string;
  eventId: string;
  revision: number;
  state: TaskState;
  replayed: boolean;
}

export interface CanonicalFirstStartInput<
  TAction extends FirstStartActionEnvelope = FirstStartActionEnvelope,
> {
  task: typeof tasks.$inferSelect;
  coordinatorRoleId: string;
  runtimeId: string;
  /** Personal DM routing keeps the task unpinned so a later wake can fall back. */
  pinTaskRuntime?: boolean;
  spawnConfig: AgentConfig;
  autoResumeOnQuota: boolean;
  action: TAction;
  ingress: Extract<CommandIngress, "browser" | "scheduler">;
  actorUserId?: string;
  participantUserId?: string;
  onCommittedFirstStart?: (receipt: { eventId: string; effectId: string }) => void;
  existingAgent?: typeof agents.$inferSelect;
  goalStartWitness?: GoalStartWitness;
  /**
   * Routed automatic start: admission requires the task's durable start demand
   * to still be armed, and refuses a user-managed child, under the locked task row.
   */
  requireRoutedStartDemand?: boolean;
  /** Bounds roots before admission; the winner always runs its postlude. */
  signal?: AbortSignal;
  hooks?: {
    /** Runs inside each admission attempt; implementations must be idempotent. */
    afterStateLock?: () => void | Promise<void>;
    /** Runs after the unlocked prompt preparation, before the start transaction. */
    afterPromptPreparation?: () => void | Promise<void>;
  };
}

interface CommittedFirstStart {
  agentId: number;
  effectId: string;
  spawnAttempt: RuntimeSpawnAttempt;
  assignmentPayload: string;
  assignmentNotificationId: string;
  /** The assignment's transcript row, published by the postlude after commit. */
  assignmentSystemInput: EventRow | undefined;
  assignmentPending: boolean;
  transition: FirstStartLifecycleResult;
  /** The transition commit's own publication group carries the assignment row and card. */
  publicationCollected?: boolean;
  supersededReplay?: boolean;
}
export class ReplacementSourceAttemptMissingError extends Error {
  override readonly name = "ReplacementSourceAttemptMissingError";
}

export class ReplacementSourceRuntimeMismatchError extends Error {
  override readonly name = "ReplacementSourceRuntimeMismatchError";
}

export class ReplacementSourceSnapshotMissingError extends Error {
  override readonly name = "ReplacementSourceSnapshotMissingError";
}

export class ReplacementSourceSnapshotAmbiguousError extends Error {
  override readonly name = "ReplacementSourceSnapshotAmbiguousError";
}

interface ReplacementFirstStartSource {
  attemptId: string;
  attemptNumber: number;
  resultId: string;
  resultNumber: number;
  projectSlug: string;
  sourceTaskId: string;
  parentBranch: string;
  expectedParentSha: string;
}

const REPLACEMENT_FIRST_ASSIGNMENT_METADATA_KEY = "replacement_first_assignment";

function persistedReplacementFirstAssignment(task: typeof tasks.$inferSelect): string | null {
  const parsed = z
    .object({ [REPLACEMENT_FIRST_ASSIGNMENT_METADATA_KEY]: z.string().min(1) })
    .loose()
    .safeParse(task.metadata);
  return parsed.success ? parsed.data[REPLACEMENT_FIRST_ASSIGNMENT_METADATA_KEY] : null;
}

async function renderReplacementFirstAssignment(
  tx: Tx,
  source: ReplacementFirstStartSource,
  replacementTaskId: string,
  assignment: string,
  bootstrap: string,
): Promise<string> {
  const rootFinding = alias(validationFindings, "replacement_packet_lineage_root");
  const findings = await tx
    .select({
      id: validationFindings.id,
      lineageRootFindingId: validationFindings.lineageRootFindingId,
      severity: validationFindings.severity,
      title: validationFindings.title,
      detail: validationFindings.detail,
      refs: validationFindings.refs,
      createdAt: validationFindings.createdAt,
      decision: rootFinding.decision,
      authorizedChange: rootFinding.authorizedChange,
    })
    .from(validationFindings)
    .innerJoin(rootFinding, eq(rootFinding.id, validationFindings.lineageRootFindingId))
    .where(
      and(
        eq(validationFindings.carriedToTaskId, replacementTaskId),
        eq(validationFindings.status, "open"),
        inArray(rootFinding.decision, ["fix", "answer"]),
      ),
    )
    .orderBy(asc(validationFindings.createdAt), asc(validationFindings.id));
  const packet = await buildGoalChildFindingPacket(tx, {
    resultAttemptRef: formatResultAttemptRef(
      source.projectSlug,
      source.resultNumber,
      source.attemptNumber,
    ),
    findings: findings.flatMap((finding) =>
      finding.decision === "fix" || finding.decision === "answer"
        ? [
            {
              id: finding.id,
              lineageRootFindingId: finding.lineageRootFindingId,
              severity: finding.severity,
              decision: finding.decision,
              authorizedChange: finding.authorizedChange,
              title: finding.title,
              detail: finding.detail,
              refs: finding.refs,
            },
          ]
        : [],
    ),
    assignment,
    bootstrap,
  });
  return packet.payload;
}

async function resolveReplacementFirstStartSource(
  tx: Tx,
  input: {
    replacementTask: typeof tasks.$inferSelect;
    runtimeId: string;
  },
): Promise<ReplacementFirstStartSource | null> {
  const attemptId = input.replacementTask.replacementSourceAttemptId;
  if (attemptId === null || input.replacementTask.goalTaskId === null) return null;

  const [attempt] = await tx
    .select({
      id: resultAttempts.id,
      attemptNumber: resultAttempts.attemptNumber,
      projectId: resultAttempts.projectId,
      taskId: resultAttempts.taskId,
      resultId: resultAttempts.resultId,
      resultNumber: taskResults.number,
      projectSlug: projects.slug,
    })
    .from(resultAttempts)
    .innerJoin(
      taskResults,
      and(
        eq(taskResults.projectId, resultAttempts.projectId),
        eq(taskResults.taskId, resultAttempts.taskId),
        eq(taskResults.id, resultAttempts.resultId),
        eq(taskResults.cycle, resultAttempts.cycle),
      ),
    )
    .innerJoin(projects, eq(projects.id, resultAttempts.projectId))
    .where(
      and(
        eq(resultAttempts.id, attemptId),
        eq(resultAttempts.projectId, input.replacementTask.projectId),
      ),
    )
    .limit(1);
  if (!attempt) {
    throw new ReplacementSourceAttemptMissingError("Replacement source Result attempt is missing");
  }

  const [sourceTask] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, attempt.taskId), eq(tasks.projectId, input.replacementTask.projectId)))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!sourceTask) {
    throw new ReplacementSourceAttemptMissingError("Replacement source task is missing");
  }
  if (sourceTask.runtimeId === null || sourceTask.runtimeId !== input.runtimeId) {
    throw new ReplacementSourceRuntimeMismatchError(
      "Replacement source task is not pinned to the dispatch runtime",
    );
  }

  if (sourceTask.remoteId !== input.replacementTask.remoteId) throw new TaskRepositoryUnavailable();

  const snapshots = await tx
    .select({
      position: resultItems.position,
      branch: resultItems.snapshotBranch,
      headSha: resultItems.snapshotHeadSha,
    })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attempt.id),
        eq(resultItems.registeredType, "goal_child_snapshot"),
        eq(resultItems.role, "primary"),
        eq(resultItems.snapshotSourceTaskId, sourceTask.id),
        isNotNull(resultItems.snapshotBranch),
        isNotNull(resultItems.snapshotHeadSha),
      ),
    );
  if (snapshots.length === 0) {
    throw new ReplacementSourceSnapshotMissingError("Replacement source snapshot is missing");
  }
  if (snapshots.length !== 1) {
    throw new ReplacementSourceSnapshotAmbiguousError("Replacement source snapshot is ambiguous");
  }
  const snapshot = snapshots[0];
  if (
    snapshot?.position !== 0 ||
    snapshot.branch === null ||
    snapshot.branch.trim().length === 0 ||
    snapshot.headSha === null ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(snapshot.headSha)
  ) {
    throw new ReplacementSourceSnapshotMissingError("Replacement source snapshot is incomplete");
  }
  return {
    attemptId: attempt.id,
    attemptNumber: attempt.attemptNumber,
    resultId: attempt.resultId,
    resultNumber: attempt.resultNumber,
    projectSlug: attempt.projectSlug,
    sourceTaskId: sourceTask.id,
    parentBranch: snapshot.branch,
    expectedParentSha: snapshot.headSha,
  };
}

type AssignmentOwner = typeof tasks.$inferSelect;
class MissingForgeAssignment extends Error {
  constructor(
    readonly owner: AssignmentOwner,
    readonly incarnation: string,
  ) {
    super("Forge assignment requires reauthorization");
  }
}

async function ensureInitialAssignmentPendingRow(
  tx: Tx,
  input: {
    taskId: string;
    agentId: number;
    executionGeneration: number;
    spawnIncarnationId: string;
    notificationId: string;
    payload: string;
    documentManifest?: readonly FrozenDocumentManifestEntry[];
    provenance?: (typeof tasks.$inferSelect)["integrationProvenance"];
    adoptStored?: boolean;
    authorizeRebuild?: (owner: AssignmentOwner) => boolean;
  },
): Promise<{
  payload: string;
  notificationId: string;
  systemInput: EventRow | undefined;
  pending: boolean;
}> {
  const key = input.provenance?.forgeStart;
  let assignment = input.provenance?.forgeAssignment;
  let rebuildOwner: AssignmentOwner | undefined;
  if (key) {
    if (input.adoptStored) {
      const [owner] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .for(TASK_ROW_LOCK);
      rebuildOwner = owner;
      assignment = owner?.integrationProvenance?.forgeAssignment;
      if (
        !owner ||
        !assignment ||
        assignment.refused ||
        owner.integrationProvenance?.forgeStart?.deliveryId !== key.deliveryId ||
        assignment.notificationId !== input.notificationId ||
        assignment.agentId !== input.agentId ||
        assignment.executionGeneration !== input.executionGeneration
      )
        throw new ForgeStartDenied();
      input = {
        ...input,
        payload: assignment.payload,
        documentManifest: assignment.documentManifest,
        adoptStored: false,
      };
    } else {
      if (!input.documentManifest || assignment) throw new ForgeStartDenied();
      assignment = {
        pendingId: crypto.randomUUID(),
        notificationId: input.notificationId,
        agentId: input.agentId,
        executionGeneration: input.executionGeneration,
        payload: input.payload,
        documentManifest: input.documentManifest,
      };
      await tx
        .update(tasks)
        .set({
          autoStartRequestedAt: null,
          integrationProvenance: { ...input.provenance, forgeAssignment: assignment },
        })
        .where(eq(tasks.id, input.taskId));
    }
  }
  assertPendingAgentInputPayload(input.payload);
  const [existing] = await tx
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.notificationId, input.notificationId))
    .limit(1);
  if (existing) {
    if (
      (key &&
        (existing.id !== assignment?.pendingId ||
          existing.kind !== "task_assignment" ||
          existing.dispatchGuard?.kind !== "forge_assignment" ||
          existing.dispatchGuard.deliveryId !== key.deliveryId ||
          existing.dispatchGuard.executionGeneration !== input.executionGeneration)) ||
      existing.taskId !== input.taskId ||
      existing.targetAgentId !== input.agentId ||
      existing.notificationId !== input.notificationId ||
      (input.adoptStored !== true && existing.payload !== input.payload) ||
      (input.documentManifest !== undefined &&
        !sameDocumentManifest(existing.documentManifest, input.documentManifest))
    ) {
      throw new Error("Recorded first-start assignment row does not match replay");
    }
    return {
      payload: existing.payload,
      notificationId: existing.notificationId,
      systemInput: undefined,
      pending: true,
    };
  }

  const retained = OwnerContext.bound(tx)?.held(tx, "task", input.taskId, {
    lock: "no_key_update",
    fields: ["initialAssignmentHandedOffAt"],
  });
  const owner = retained
    ? { handedOffAt: retained.initialAssignmentHandedOffAt }
    : (
        await tx
          .select({ handedOffAt: tasks.initialAssignmentHandedOffAt })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1)
      )[0];
  if (!owner) throw new Error("First-start assignment task is missing");
  if (owner.handedOffAt !== null) {
    return {
      payload: input.payload,
      notificationId: input.notificationId,
      systemInput: undefined,
      pending: false,
    };
  }
  if (rebuildOwner && !input.authorizeRebuild?.(rebuildOwner))
    throw new MissingForgeAssignment(rebuildOwner, input.spawnIncarnationId);
  if (input.documentManifest === undefined) {
    throw new Error("New first-start assignment requires a frozen document manifest");
  }
  const queued = await insertPendingAgentInput(
    tx,
    {
      id: assignment?.pendingId ?? crypto.randomUUID(),
      ...(key
        ? {
            dispatchGuard: {
              kind: "forge_assignment" as const,
              deliveryId: key.deliveryId,
              executionGeneration: input.executionGeneration,
            },
          }
        : {}),
      taskId: input.taskId,
      targetAgentId: input.agentId,
      payload: input.payload,
      kind: "task_assignment",
      refId: "initial-task-assignment",
      notificationId: input.notificationId,
      documentManifest: input.documentManifest,
    },
    { emit: { kind: "task_assignment" } },
    { ignoreConflict: !key, owners: OwnerContext.bound(tx) },
  );
  if (key && !queued.row) throw new ForgeStartDenied();
  return {
    payload: queued.row?.payload ?? input.payload,
    notificationId: queued.row?.notificationId ?? input.notificationId,
    systemInput: queued.event,
    pending: true,
  };
}

function firstStartDedupeKey(commandId: string): string {
  return `task-first-start:${commandId}`;
}

/** A user waits longer for a busy lock; a scheduled start keeps its queued request instead. */
function startContention(ingress: "browser" | "scheduler") {
  return ingress === "browser" ? LOCK_TIMEOUT_CONTENTION_RETRY : SHARED_CONTENTION_RETRY;
}

/** Repeat one DB-only step after rollback. Inside a caller's transaction the caller owns the retry. */
function retryStartContention<T>(
  db: AppDb,
  ingress: "browser" | "scheduler",
  run: () => Promise<T>,
): Promise<T> {
  return "$client" in db
    ? withDbRetry(run, {
        extraRetryableCodes: new Set(["55P03"]),
        ...startContention(ingress),
      })
    : run();
}

async function replayFirstStart(
  db: AppDb,
  input: {
    task: typeof tasks.$inferSelect;
    candidateExists: boolean;
    action: FirstStartActionEnvelope;
    ingress: Extract<CommandIngress, "browser" | "scheduler">;
    assignmentPayload: string;
    assignmentNotificationId: string;
    coordinatorRoleId: string;
    runtimeId: string;
    spawnConfig: AgentConfig;
    autoResumeOnQuota: boolean;
    pinTaskRuntime?: boolean;
    branchName: string;
    initialPrompt: string;
    firstStartParentBranch?: string;
    firstStartExpectedParentSha?: string;
    runtimeCommandId: string;
    startConfigurationHash: string;
    assignmentMissingAfterConsumption: boolean;
    effectiveLaunch: EffectiveFirstStartLaunchSpec;
    goalStartWitness: GoalStartWitness;
    signal?: AbortSignal;
  },
  prepared?: Awaited<ReturnType<typeof prepareForgeStart>>,
): Promise<CommittedFirstStart | null> {
  if (!input.candidateExists) return null;
  const replay = async (tx: Tx): Promise<CommittedFirstStart | null> => {
    await limitLockWaits(tx);
    const verify = prepared && (await lockForgeStart(tx, input.task.id, prepared.key, prepared));
    const [recorded] = await tx
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, input.task.id),
          eq(events.dedupeKey, firstStartDedupeKey(input.action.commandId)),
        ),
      )
      .limit(1);
    if (!recorded) return null;
    const expectedType = startsPlanless(input.task)
      ? "TaskExecutionStarted"
      : "TaskPlanningStarted";
    if (
      recorded.eventType !== expectedType ||
      recorded.source !== (input.ingress === "browser" ? "user" : "system")
    ) {
      throw new Error("First-start command id was already used for another action");
    }
    const [effect] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.originKey, lifecycleEffectOriginKey(recorded.id)),
          eq(taskEffects.effectKind, "runtime_spawn"),
        ),
      )
      .limit(1);
    const agentId = Number(effect?.agentId);
    if (
      effect === undefined ||
      !Number.isSafeInteger(agentId) ||
      agentId <= 0 ||
      effect.executionGeneration === null ||
      effect.spawnIncarnationId === null
    ) {
      throw new Error("Recorded first-start transition has no coordinator owner");
    }
    if (effect.state === "dead")
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, input.task.id))
        .for(TASK_ROW_LOCK);
    const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    const [currentTask] = await tx.select().from(tasks).where(eq(tasks.id, input.task.id)).limit(1);
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, input.task.id))
      .limit(1);
    const supersededReplay =
      agent !== undefined &&
      agent.turnIncarnationId !== effect.spawnIncarnationId &&
      (await hasFirstStartRecoverySuccessor(tx, effect, agent));
    const payload = firstStartEffectPayloadSchema.safeParse(effect.payload);
    const jsonEqual = (left: object | null, right: object | null) =>
      JSON.stringify(canonicalJson(left as JsonValue)) ===
      JSON.stringify(canonicalJson(right as JsonValue));
    const mismatches = [
      !payload.success && "effect_payload",
      payload.success && payload.data.requestId !== input.runtimeCommandId && "request_id",
      payload.success && payload.data.autoResumeOnQuota !== input.autoResumeOnQuota && "quota",
      payload.success &&
        payload.data.firstStartParentBranch !== input.firstStartParentBranch &&
        "parent_branch",
      payload.success &&
        payload.data.firstStartExpectedParentSha !== input.firstStartExpectedParentSha &&
        "parent_sha",
      payload.success &&
        !input.assignmentMissingAfterConsumption &&
        payload.data.startConfigurationHash !== input.startConfigurationHash &&
        "start_configuration",
      payload.success &&
        !effectiveFirstStartLaunchMatches(payload.data.effectiveLaunch, input.effectiveLaunch) &&
        "effective_launch",
      payload.success &&
        !jsonEqual(payload.data.goalStartWitness, input.goalStartWitness) &&
        "goal_owner",
      effect.runtimeId !== input.runtimeId && "effect_runtime",
      effect.agentId !== String(agentId) && "effect_agent",
      agent?.taskId !== input.task.id && "agent_task",
      agent?.roleId !== input.coordinatorRoleId && "agent_role",
      agent?.runtimeId !== input.runtimeId && "agent_runtime",
      agent !== undefined && !jsonEqual(agent.agentConfig, input.spawnConfig) && "agent_config",
      agent?.branchName !== input.branchName && "branch",
      agent?.promptSnapshot !== input.initialPrompt && "prompt",
      !supersededReplay && agent?.turnIncarnationId !== effect.spawnIncarnationId && "incarnation",
      agent?.executionGeneration !== effect.executionGeneration && "generation",
      currentTask?.runtimeId !==
        (input.pinTaskRuntime === false ? input.task.runtimeId : input.runtimeId) && "task_runtime",
      state?.cycle !== effect.originCycle && "cycle",
      state?.phase !== (startsPlanless(input.task) ? "execute" : "plan") && "phase",
    ].filter((value): value is string => typeof value === "string");
    if (mismatches.length > 0) {
      throw new Error(
        `First-start command id was already used with different configuration (${mismatches.join(", ")})`,
      );
    }
    const assignment = supersededReplay
      ? {
          payload: input.assignmentPayload,
          notificationId: input.assignmentNotificationId,
          systemInput: undefined,
          pending: false,
        }
      : await ensureInitialAssignmentPendingRow(tx, {
          provenance: currentTask?.integrationProvenance,
          authorizeRebuild: verify ?? undefined,
          taskId: input.task.id,
          agentId,
          executionGeneration: effect.executionGeneration,
          spawnIncarnationId: effect.spawnIncarnationId,
          notificationId: input.assignmentNotificationId,
          payload: input.assignmentPayload,
          adoptStored: true,
        });
    return {
      supersededReplay,
      agentId,
      effectId: effect.id,
      spawnAttempt: runtimeSpawnAttemptFromEffect(effect),
      assignmentPayload: assignment.payload,
      assignmentNotificationId: assignment.notificationId,
      assignmentSystemInput: assignment.systemInput,
      assignmentPending: assignment.pending,
      transition: {
        id: recorded.id,
        taskId: recorded.taskId,
        eventId: recorded.id,
        revision: state?.lifecycleVersion ?? 1,
        state: state
          ? firstStartStateFromRow(state)
          : (() => {
              throw new Error("Task state is missing");
            })(),
        replayed: true,
      },
    };
  };
  return retryStartContention(db, input.ingress, () => {
    input.signal?.throwIfAborted();
    return db.transaction(replay);
  });
}

/** Probe replay without provider I/O. Only a missing, unconsumed assignment
 * needs another pass with the authority prefix locked before the task. */
async function readCommittedFirstStart(db: AppDb, input: Parameters<typeof replayFirstStart>[1]) {
  try {
    return await replayFirstStart(db, input);
  } catch (missing) {
    if (!(missing instanceof MissingForgeAssignment)) throw missing;
    const owner = missing.owner;
    const key = owner.integrationProvenance?.forgeStart;
    const assignment = owner.integrationProvenance?.forgeAssignment;
    if (!key || !assignment) throw missing;
    try {
      const prepared = await prepareForgeStart(db, owner, {
        contention: startContention(input.ingress),
        signal: input.signal,
      });
      return await replayFirstStart(db, input, prepared);
    } catch (error) {
      if (!(error instanceof ForgeStartDenied || error instanceof MissingForgeAssignment))
        throw error;
      const stillMissing: TerminalPrecondition = async (tx, { task, state }) => {
        if (
          task.initialAssignmentHandedOffAt ||
          state.phase === "closed" ||
          !isDeepStrictEqual(task.integrationProvenance?.forgeStart, key) ||
          !isDeepStrictEqual(task.integrationProvenance?.forgeAssignment, assignment)
        )
          return false;
        const [agent] = await tx.select().from(agents).where(eq(agents.id, assignment.agentId));
        if (
          agent?.taskId !== task.id ||
          agent.turnIncarnationId !== missing.incarnation ||
          agent.executionGeneration !== assignment.executionGeneration
        )
          return false;
        const [pending] = await tx
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(
            sql`${pendingAgentInputs.id}=${assignment.pendingId} or ${pendingAgentInputs.notificationId}=${assignment.notificationId}`,
          )
          .limit(1);
        if (pending) return false;
        await tx
          .update(tasks)
          .set({
            integrationProvenance: {
              ...task.integrationProvenance,
              forgeAssignment: { ...assignment, refused: true },
            },
          })
          .where(eq(tasks.id, task.id));
        return true;
      };
      await retryStartContention(db, input.ingress, () =>
        failForgeAssignment(db, owner.id, assignment.pendingId, stillMissing, {
          limitLockWaits: true,
          signal: input.signal,
        }),
      );
      throw new ForgeStartDenied();
    }
  }
}

/**
 * The assignment the coordinator is about to read owes the transcript its row
 * before the card publishes.
 */
async function publishFirstStart(
  db: AppDb,
  taskId: string,
  committed: Pick<CommittedFirstStart, "assignmentSystemInput" | "transition">,
): Promise<void> {
  if (committed.assignmentSystemInput) {
    await publishInsertedTaskEvent(db, committed.assignmentSystemInput);
  }
  if (!committed.transition.replayed) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId,
      signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }, { tag: "agentChanged" }],
    });
  }
}

async function runFirstStartPostlude(
  db: AppDb,
  input: {
    task: typeof tasks.$inferSelect;
    committed: CommittedFirstStart;
  },
): Promise<{ agentId: number; spawned: true; replayed: boolean }> {
  if (input.committed.supersededReplay)
    return { agentId: input.committed.agentId, spawned: true, replayed: true };
  if (!input.committed.publicationCollected) {
    await publishFirstStart(db, input.task.id, input.committed);
  }
  runAfterCommit(db, "first start integration mailbox wake", (db) => {
    wakeIntegrationMailbox(db);
    return Promise.resolve();
  });
  // Setup is over, so no brief/content save can bring a detached upload back.
  runAfterCommit(db, "first start detached upload purge", (db) =>
    purgeDetachedTaskUploads(db, input.task.id),
  );
  runAfterCommit(db, "first start spawn and assignment", async (db) => {
    const sweep = await runEffectSweep(db, {
      kinds: ["runtime_spawn"],
      effectIds: [input.committed.effectId],
      limit: 1,
    });
    if (sweep.claimed > 1) {
      throw new Error("First-start exact spawn sweep claimed more than its committed effect");
    }
    const owner = await assertRuntimeSpawnRecoveryOwnership(db, input.committed.spawnAttempt);
    // The replacement launch owns recovery. Its process evidence drains the
    // single assignment row already committed for this agent.
    if (owner === "credential_reissue") return;

    if (input.committed.assignmentPending) {
      await deliverOrQueueToAgent(db, {
        taskId: input.task.id,
        targetAgentId: input.committed.agentId,
        payload: input.committed.assignmentPayload,
        interruptAfterInput: false,
        kind: "task_assignment",
        reservedNotificationId: input.committed.assignmentNotificationId,
        throwOnDirectFailure: true,
      });
    }
  });
  return {
    agentId: input.committed.agentId,
    spawned: true,
    replayed: input.committed.transition.replayed,
  };
}

/**
 * The sole first-start producer. It commits snapshot, exact legacy owners and
 * the runtime effect before any publication, runtime dispatch or assignment.
 */
export function executeCanonicalFirstStart(
  ...args: Parameters<typeof executeCanonicalFirstStartInOutboxBoundary>
): ReturnType<typeof executeCanonicalFirstStartInOutboxBoundary> {
  const [db, { task, ingress, signal }] = args;
  return withOutboxRetryBoundary(() => executeCanonicalFirstStartInOutboxBoundary(...args)).catch(
    async (error: Error) => {
      // Aborts stop the scheduled attempt, even if an earlier rollback carried outbox writes.
      signal?.throwIfAborted();
      if (error instanceof ForgeStartDenied)
        await retryStartContention(db, ingress, () => retireForgeStart(db, task, signal));
      throw error;
    },
  );
}

class FirstStartLegacySnapshotRequired extends Error {}

/** A routed automatic start lost its demand (cleared marker or user-managed child) before admission. */
/**
 * Routed admission of a non-goal orchestrated child (a collab's linked child)
 * requires its parent still executing, locked parent before child. A parent
 * closed ahead of its child cascade keeps the child out of planning; the
 * routed worker retains demand until the cascade closes the child.
 */
async function assertLockedRoutedParentExecuting(tx: Tx, parentTaskId: string | null) {
  if (parentTaskId === null) return;
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, parentTaskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [parentState] = await tx
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, parentTaskId))
    .for("update")
    .limit(1);
  if (parentState?.phase !== "execute")
    throw new Error(`Routed child parent ${parentTaskId} is not executing`);
}

export class RoutedStartDemandWithdrawnError extends Error {
  override readonly name = "RoutedStartDemandWithdrawnError";
}

function firstStartRuntimeEligibilityRefusal(): TRPCError {
  return new TRPCError({
    code: "FORBIDDEN",
    message: "Runtime is not available to this user in this organization",
  });
}

/** DB-only launch materialization; the admission transaction revalidates mutable owners. */
async function prepareFirstStart(
  db: AppDb,
  input: CanonicalFirstStartInput,
  allowLegacyBackfill = false,
) {
  const parsedAction = firstStartActionEnvelopeSchema.parse(input.action);
  const action = { commandId: parsedAction.commandId };

  const [preparation] = await db
    .select({
      task: tasks,
      hasReplayCandidate: sql<boolean>`EXISTS (SELECT 1 FROM events
        WHERE events.task_id = tasks.id AND events.dedupe_key = ${firstStartDedupeKey(action.commandId)})`,
      workflow: workflows,
      coordinatorRole: roles,
      promptRoster: coordinatorPromptRosterSql(
        sql`tasks.id`,
        sql`workflows.id`,
        sql`workflows.coordinator_role_id`,
      ),
      memoryState: {
        phase: taskStates.phase,
        outcome: taskStates.outcome,
        cycle: taskStates.cycle,
      },
      memoryRepairOnly: terminalMemoryRepairOnlySql(db, input.task.id),
      project: projects,
      repositoryFacts: repositoryFactsSelection(),
      savedRemote: projectGitRemotes,
      runtime: runtimes,
      runtimeEligible: runtimeTaskEligibilitySql(),
      recordedAgent: agents,
      recordedEffectPayload: taskEffects.payload,
      promptChannelRows: taskPromptChannelRowsSql(sql`tasks.id`),
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(
      projectGitRemotes,
      and(
        eq(projectGitRemotes.accountId, projects.accountId),
        eq(projectGitRemotes.projectId, projects.id),
        input.task.remoteId === null ? sql`false` : eq(projectGitRemotes.id, input.task.remoteId),
      ),
    )
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .leftJoin(workflows, eq(workflows.id, tasks.workflowId))
    .leftJoin(roles, eq(roles.id, workflows.coordinatorRoleId))
    .leftJoin(runtimes, eq(runtimes.id, input.runtimeId))
    .leftJoin(
      events,
      and(eq(events.taskId, tasks.id), eq(events.dedupeKey, firstStartDedupeKey(action.commandId))),
    )
    .leftJoin(
      taskEffects,
      and(
        eq(taskEffects.taskId, events.taskId),
        eq(taskEffects.originKey, sql`'lifecycle:' || ${events.id}`),
        eq(taskEffects.effectKind, "runtime_spawn"),
      ),
    )
    .leftJoin(
      agents,
      and(
        eq(agents.id, effectAgentIdIntegerSql(taskEffects.agentId)),
        eq(agents.taskId, taskEffects.taskId),
      ),
    )
    .where(eq(tasks.id, input.task.id))
    .limit(1);
  const recordedLaunchOwner = preparation?.recordedAgent
    ? { agent: preparation.recordedAgent, effectPayload: preparation.recordedEffectPayload }
    : undefined;
  if (
    preparation !== undefined &&
    recordedLaunchOwner === undefined &&
    !preparation.runtimeEligible
  )
    throw firstStartRuntimeEligibilityRefusal();

  const currentGoalStartWitness = await resolveGoalStartWitness(db, input.task);
  if (
    input.goalStartWitness !== undefined &&
    JSON.stringify(canonicalJson(currentGoalStartWitness)) !==
      JSON.stringify(canonicalJson(input.goalStartWitness))
  ) {
    throw new Error("Goal child owner changed before first start");
  }
  if (
    currentGoalStartWitness.goalTaskId !== null &&
    currentGoalStartWitness.coordinatorRuntimeId !== input.runtimeId
  ) {
    throw new Error("Goal child and goalie must use the same runtime");
  }
  const project = preparation?.project;
  if (project === undefined) throw new Error("First-start project is missing");
  // Receipt replay compares recorded inputs. Live repository authority is
  // required for new admission and again by every dispatch of a pending receipt.
  const taskRepository = recordedLaunchOwner
    ? null
    : project.id === input.task.projectId && input.task.remoteId && preparation?.savedRemote
      ? taskRepositoryFromRemote(input.task, preparation.savedRemote)
      : await readTaskExecutionRepository(db, input.task, project, preparation?.repositoryFacts);
  const managerAuthority = hasManagerAuthority({
    source: "runtime",
    role: "coordinator",
    roleId: input.coordinatorRoleId,
    managerRoleId: project.managerRoleId,
    isValidator: preparation?.coordinatorRole?.isValidator ?? false,
    taskKind: input.task.kind,
    workflowId: input.task.workflowId,
  });
  const canBrowseForge = !managerAuthority && !preparation?.coordinatorRole?.isValidator;
  const taskRef = formatTaskRef(project.slug, input.task.number);
  const resultPolicy = await resolveResultPolicy(
    db,
    input.task.id,
    preparation
      ? {
          ...preparation,
          ...(preparation.memoryState
            ? { memoryWriteTask: { ...preparation.task, ...preparation.memoryState } }
            : {}),
        }
      : undefined,
  );
  const resultContract = renderResultContract(resultPolicy);
  const promptChannels = taskPromptChannelsFromRows(
    input.task.id,
    preparation?.task.integrationOriginChannelKey ?? null,
    preparation?.promptChannelRows ?? [],
  );
  const assignmentNotificationId = `first-start-assignment:${input.task.id}:${action.commandId}`;
  // A replay must use the immutable launch snapshot owned by the committed
  // first-start effect/agent. Building the prompt again after the winning
  // transaction is not stable: that transaction's postlude can pre-create
  // colleagues, and any same-cycle projection advancement can change prompt
  // context. Re-hashing that later rendering falsely rejects the exact command
  // whose durable effect still owns recovery.
  const recordedPayload = recordedLaunchOwner
    ? firstStartEffectPayloadSchema.safeParse(recordedLaunchOwner.effectPayload)
    : null;
  let assignmentMissingAfterConsumption = false;
  // Task command ids are ingress identities and may be namespaced (for
  // example `routing-start:<taskId>`), while the runtime wire protocol
  // deliberately accepts ULIDs only. Persist a distinct wire identity once;
  // every replay recovers it from the effect payload.
  const runtimeCommandId = recordedPayload?.success ? recordedPayload.data.requestId : ulid();
  const firstStartParentBranch = recordedPayload?.success
    ? recordedPayload.data.firstStartParentBranch
    : currentGoalStartWitness.goalTaskId === null
      ? undefined
      : currentGoalStartWitness.coordinatorBranchName;
  const firstStartExpectedParentSha = recordedPayload?.success
    ? recordedPayload.data.firstStartExpectedParentSha
    : undefined;
  if (
    !allowLegacyBackfill &&
    (recordedLaunchOwner?.agent.executionRepo === null ||
      input.existingAgent?.executionRepo === null)
  ) {
    throw new FirstStartLegacySnapshotRequired();
  }
  const executionTarget = await resolveCodeTargetExecutionTarget(input.task, async () =>
    recordedLaunchOwner?.agent.executionRepo
      ? // Receipt replay compares retained inputs. It cannot grant dispatch authority.
        { snapshot: recordedLaunchOwner.agent.executionRepo, project }
      : recordedLaunchOwner
        ? await resolveStoredAgentExecutionTarget(
            db,
            recordedLaunchOwner.agent,
            undefined,
            undefined,
            input.signal,
          )
        : input.existingAgent
          ? await resolveStoredAgentExecutionTarget(
              db,
              input.existingAgent,
              undefined,
              undefined,
              input.signal,
            )
          : preparation?.coordinatorRole?.id === input.coordinatorRoleId &&
              preparation.coordinatorRole.scopeProjectId === null
            ? resolvePreparedNewAgentExecutionTarget({
                project,
                scopeProjectId: null,
                linkId: null,
                deliveryCode: input.task.codeTarget ? "required" : input.task.deliveryCode,
                ...(taskRepository ? { selection: taskRepository } : {}),
              })
            : await resolveNewAgentExecutionTarget(
                db,
                input.task.projectId,
                input.coordinatorRoleId,
                input.task.codeTarget ? "required" : input.task.deliveryCode,
                input.task,
              ),
  );
  if (!recordedLaunchOwner) assertCodeTargetRepository(input.task, executionTarget);
  const firstStartForgeAvailable =
    canBrowseForge &&
    (recordedLaunchOwner
      ? input.task.remoteId !== null && executionTarget.snapshot.kind === "git"
      : executionTarget.pinnedRepository !== undefined &&
        (await readPinnedRepositoryReadiness(db, executionTarget.pinnedRepository))?.ready ===
          true);
  let assignmentPayload = buildTaskAssignment({
    ...input.task,
    ref: taskRef,
    channelSection: renderChannelSection(promptChannels.descriptions, firstStartForgeAvailable),
    resultContract,
  });
  const codeTargetLaunch = recordedPayload?.success
    ? recordedPayload.data.codeTargetLaunch
    : freezeCodeTargetLaunch(input.task);
  const branchName =
    input.task.codeTarget?.branch ??
    (executionTarget.snapshot.readOnly
      ? ""
      : (recordedLaunchOwner?.agent.branchName ??
        input.existingAgent?.branchName ??
        (await agentBranchName(
          db,
          input.task,
          COORDINATOR_WIRE_NAME,
          "",
          project.branchNameTemplate,
        ))));
  const frozenLinkedRepos = recordedPayload?.success
    ? recordedPayload.data.firstStartLinkedRepos
    : undefined;
  const linkedRepos: LinkedRepoWorkspace[] = frozenLinkedRepos
    ? frozenLinkedRepos.map((repo) => ({
        ...repo,
        expiresAt: repo.expiresAt ? new Date(repo.expiresAt) : null,
      }))
    : managerAuthority && executionTarget.snapshot.kind === "scratch"
      ? await resolveLinkedRepoWorkspaces(db, {
          hostProject: project,
          runtimeId: input.runtimeId,
          actor: { userId: input.task.createdBy },
          signal: input.signal,
        })
      : [];
  const firstStartLinkedRepos =
    managerAuthority && executionTarget.snapshot.kind === "scratch"
      ? linkedRepos.map((repo) => {
          const retained = durableLinkedRepoSchema.parse({
            ...repo,
            expiresAt: repo.expiresAt?.toISOString() ?? null,
          });
          // Runtime envelopes can carry optional undefined fields. A durable
          // effect must contain only the JSON form of this validated data.
          return durableLinkedRepoSchema.parse(JSON.parse(JSON.stringify(retained)));
        })
      : undefined;
  const initialPrompt =
    recordedLaunchOwner?.agent.promptSnapshot ??
    (await buildCoordinatorInitialPrompt(db, {
      branchName,
      promptChannels,
      linkedRepos,
      taskId: input.task.id,
      projectId: input.task.projectId,
      roleId: input.coordinatorRoleId,
      adapterType: input.spawnConfig.type,
      model: input.spawnConfig.model,
      executionTarget,
      projectSnapshot: project,
      stagesMemory: resultPolicy.stagesMemory,
      ...(preparation?.workflow && preparation.coordinatorRole
        ? {
            workflowPreparation: {
              task: preparation.task,
              workflow: preparation.workflow,
              role: preparation.coordinatorRole,
              promptRoster: preparation.promptRoster,
            },
          }
        : {}),
    }));
  const audience = classifyAgentAudience({
    isManager: hasManagerAuthority({
      source: "runtime",
      role: "coordinator",
      roleId: input.coordinatorRoleId,
      managerRoleId: project.managerRoleId,
      isValidator: preparation?.coordinatorRole?.isValidator ?? false,
      taskKind: input.task.kind,
      workflowId: input.task.workflowId,
    }),
    isCoordinator: true,
    isValidator: false,
    taskKind: input.task.kind,
  });
  const promptFingerprint = promptSnapshotFingerprint(audience, input.spawnConfig);
  const hasRecordedCommand = async () => {
    const [recorded] = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.taskId, input.task.id),
          eq(events.dedupeKey, firstStartDedupeKey(action.commandId)),
        ),
      )
      .limit(1);
    return recorded !== undefined;
  };
  const launchRuntime = preparation?.runtime;
  if (!launchRuntime) {
    if (await hasRecordedCommand()) {
      throw new Error("First-start command id was already used with different configuration");
    }
    throw new Error("First-start runtime is missing");
  }
  let effectiveLaunch: EffectiveFirstStartLaunchSpec;
  try {
    effectiveLaunch = await resolveEffectiveFirstStartLaunchSpec({
      runtimeId: launchRuntime.id,
      activeConnectionId: launchRuntime.activeConnectionId,
      activeConnectionSeq: launchRuntime.activeConnectionSeq,
      availableAdapters: launchRuntime.availableAdapters,
      config: input.spawnConfig,
      ...(recordedPayload?.success ? { compatibility: recordedPayload.data.effectiveLaunch } : {}),
    });
  } catch (error) {
    if (await hasRecordedCommand()) {
      throw new Error("First-start command id was already used with different configuration", {
        cause: error,
      });
    }
    throw error;
  }
  if (recordedLaunchOwner !== undefined) {
    const [recordedAssignment] = await db
      .select({ payload: pendingAgentInputs.payload })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, assignmentNotificationId))
      .limit(1);
    const [recordedTask] = await db
      .select({
        handedOffAt: tasks.initialAssignmentHandedOffAt,
        provenance: tasks.integrationProvenance,
      })
      .from(tasks)
      .where(eq(tasks.id, input.task.id))
      .limit(1);
    if (recordedTask?.provenance?.forgeAssignment?.refused) throw new ForgeStartDenied();
    if (recordedAssignment) assignmentPayload = recordedAssignment.payload;
    else if (recordedTask?.provenance?.forgeAssignment)
      assignmentPayload = recordedTask.provenance.forgeAssignment.payload;
    assignmentMissingAfterConsumption =
      recordedAssignment === undefined &&
      recordedTask !== undefined &&
      recordedTask.handedOffAt !== null;
  }
  return {
    action,
    // The task the initial prompt was rendered from; the locked start must agree.
    promptTask: preparation.task,
    firstStartLinkedRepos,
    candidateExists:
      input.task.replacementSourceAttemptId === null && preparation.hasReplayCandidate,
    currentGoalStartWitness,
    firstStartForgeAvailable,
    project,
    taskRepository,
    assignmentPayload,
    assignmentNotificationId,
    executionTarget,
    codeTargetLaunch,
    branchName,
    initialPrompt,
    promptFingerprint,
    runtimeCommandId,
    firstStartParentBranch,
    firstStartExpectedParentSha,
    effectiveLaunch,
    assignmentMissingAfterConsumption,
    taskRef,
    resultContract,
    launchRuntime,
  };
}

async function executeCanonicalFirstStartInOutboxBoundary(
  db: AppDb,
  input: CanonicalFirstStartInput,
): Promise<{ agentId: number; spawned: true; replayed: boolean }> {
  // For the shared code that opens its own transactions: the provider and the legacy backfill.
  const bounded = withLimitedLockWaits(db, input.signal);
  const startDb = input.signal ? withSchedulerAdmission(db, { signal: input.signal }) : db;
  // The legacy backfill is a writer, not an advisory read.
  const prepare = async (reader: AppDb, allowLegacyBackfill = false) => {
    input.signal?.throwIfAborted();
    const prepared = await prepareFirstStart(reader, input, allowLegacyBackfill);
    const { taskRepository, currentGoalStartWitness } = prepared;
    const boundProvision =
      taskRepository?.kind === "pinned" &&
      input.task.codeTarget === null &&
      input.task.goalTaskId === null &&
      input.task.startPointRequestSha === null &&
      input.task.replacementSourceAttemptId === null
        ? await readSelectedBaseProvisionIntent(reader, input.task, taskRepository)
        : null;
    if (taskRepository?.kind === "pinned") {
      // A grant admits an exact prerequisite, not a write. The prerequisite
      // checks signing and confirms absence before it can create anything.
      // Inherited local branches and exact SHAs are checked by checkout, not
      // a forge lookup of a possibly unrelated branch with the same name.
      if (
        !boundProvision &&
        currentGoalStartWitness.goalTaskId === null &&
        input.task.startPointRequestSha === null &&
        input.task.replacementSourceAttemptId === null
      ) {
        const selected = await readSelectedStartBranch(reader, taskRepository);
        assertPinnedRepositoryConnection(taskRepository, selected.connection);
        return {
          prepared,
          boundProvision,
          branchCheck: { ...taskRepository, prepareProvider: () => selected.provider(bounded) },
        };
      }
      await assertPinnedRepositoryReady(reader, taskRepository);
    }
    return { prepared, boundProvision, branchCheck: null };
  };
  const { prepared, boundProvision, branchCheck } = await withReadConnection(startDb, (reader) =>
    prepare(
      input.signal && reader !== startDb
        ? withSchedulerAdmission(reader, { signal: input.signal })
        : reader,
    ),
  ).catch((error: Error) => {
    if (!(error instanceof FirstStartLegacySnapshotRequired)) throw error;
    return retryStartContention(db, input.ingress, () => prepare(bounded, true));
  });
  const {
    action,
    firstStartLinkedRepos,
    currentGoalStartWitness,
    firstStartForgeAvailable,
    project,
    taskRepository,
    assignmentNotificationId,
    executionTarget,
    codeTargetLaunch,
    branchName,
    initialPrompt,
    promptFingerprint,
    runtimeCommandId,
    assignmentMissingAfterConsumption,
    taskRef,
    resultContract,
    launchRuntime,
  } = prepared;
  if (branchCheck) {
    input.signal?.throwIfAborted();
    try {
      // The check only reads from the provider, so all of it can run again.
      const checked = await retryWhileBusy(
        () => {
          input.signal?.throwIfAborted();
          return checkPinnedFirstStartBranch(startDb, branchCheck, input.runtimeId);
        },
        {
          ...startContention(input.ingress),
          isBusy: (error) => error instanceof Error && isLockContention(error),
        },
      );
      if (!checked.exists) throw new Error(`Branch "${branchCheck.baseBranch}" does not exist`);
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof Error && isLockContention(error))
        throw new LockContentionBusyError({ cause: error });
      // A database error message quotes the statement and its values.
      const message =
        error instanceof Error && dbErrorLogText(error) === undefined
          ? error.message
          : "Repository branch could not be checked";
      throw new TRPCError({ code: "PRECONDITION_FAILED", message, cause: error });
    }
  }
  input.signal?.throwIfAborted();
  await input.hooks?.afterPromptPreparation?.();
  let { assignmentPayload, firstStartParentBranch, firstStartExpectedParentSha, effectiveLaunch } =
    prepared;
  const legacyExecutionProjection = effectiveLaunch.runtimeProtocolVersion <= 35;
  const snapshot = executionTarget.snapshot;
  const hashedExecutionRepo =
    legacyExecutionProjection && snapshot.kind === "git"
      ? {
          kind: snapshot.kind,
          projectId: snapshot.projectId,
          repoUrl: snapshot.repoUrl,
          defaultBranch: snapshot.defaultBranch,
          gitProvider: snapshot.gitProvider,
          readOnly: snapshot.readOnly,
        }
      : snapshot;
  const hashStartConfiguration = (launchTask: typeof tasks.$inferSelect) =>
    canonicalSha256({
      action,
      ...(firstStartLinkedRepos === undefined
        ? {}
        : {
            firstStartLinkedRepos: firstStartLinkedRepos.map((repo) => ({
              dirName: repo.dirName,
              repoUrl: repo.repoUrl,
              credentialProjectId: repo.credentialProjectId ?? null,
              ...(legacyExecutionProjection ? {} : { verifiedOwner: repo.verifiedOwner ?? null }),
            })),
          }),
      ingress: input.ingress,
      coordinatorRoleId: input.coordinatorRoleId,
      runtimeId: input.runtimeId,
      spawnConfig: input.spawnConfig,
      autoResumeOnQuota: input.autoResumeOnQuota,
      pinTaskRuntime: input.pinTaskRuntime ?? true,
      branchName,
      initialPrompt,
      promptFingerprint,
      executionRepo: hashedExecutionRepo,
      codeTarget: launchTask.codeTarget,
      ...(launchTask.startPointRequestSha
        ? { startPointRequestSha: launchTask.startPointRequestSha }
        : {}),
      ...(codeTargetLaunch ? { codeTargetLaunch } : {}),
      firstStartParentBranch: firstStartParentBranch ?? null,
      ...(firstStartExpectedParentSha === undefined ? {} : { firstStartExpectedParentSha }),
      goalStartWitness: currentGoalStartWitness,
      assignmentPayload,
      assignmentNotificationId,
      consumer: classifyTaskConsumer(launchTask),
      cycle: startsPlanless(launchTask) ? 0 : 1,
      effectiveLaunch: effectiveFirstStartLaunchSemantics(effectiveLaunch),
    });
  let startConfigurationHash = await hashStartConfiguration(input.task);
  const replay =
    input.task.replacementSourceAttemptId !== null
      ? null
      : await readCommittedFirstStart(db, {
          task: input.task,
          candidateExists: prepared.candidateExists,
          action,
          ingress: input.ingress,
          assignmentPayload,
          assignmentNotificationId,
          coordinatorRoleId: input.coordinatorRoleId,
          runtimeId: input.runtimeId,
          spawnConfig: input.spawnConfig,
          autoResumeOnQuota: input.autoResumeOnQuota,
          branchName,
          initialPrompt,
          runtimeCommandId,
          startConfigurationHash,
          assignmentMissingAfterConsumption,
          effectiveLaunch,
          signal: input.signal,
          goalStartWitness: currentGoalStartWitness,
          ...(firstStartParentBranch === undefined ? {} : { firstStartParentBranch }),
          ...(firstStartExpectedParentSha === undefined ? {} : { firstStartExpectedParentSha }),
        });
  if (replay !== null) {
    if (!(await isRuntimeEligibleForTask(db, input.runtimeId, input.task.id))) {
      throw new Error("First-start runtime is no longer reachable by the task project");
    }
    return runFirstStartPostlude(db, { task: input.task, committed: replay });
  }
  // Prepared inputs are stable; transaction-derived packet/config changes belong to one attempt.
  const forge = await prepareForgeStart(db, prepared.promptTask, {
    contention: startContention(input.ingress),
    signal: input.signal,
  });
  const admissionState = {
    assignmentPayload,
    firstStartParentBranch,
    firstStartExpectedParentSha,
    effectiveLaunch,
    startConfigurationHash,
  };
  const admit = () => {
    input.signal?.throwIfAborted();
    return db.transaction(async (tx) => {
      await limitLockWaits(tx);
      ({
        assignmentPayload,
        firstStartParentBranch,
        firstStartExpectedParentSha,
        effectiveLaunch,
        startConfigurationHash,
      } = admissionState);
      const verifyForge = forge ? await lockForgeStart(tx, input.task.id, forge.key, forge) : null;
      // Lock the host before the member, and both before any task owner. A
      // concurrent replay still completes its already-authorized receipt.
      const actorUserId = input.actorUserId ?? input.participantUserId;
      let actorEligible = true;
      if (actorUserId !== undefined) {
        const [runtime] = await tx
          .select({
            eligible: runtimeTaskEligibleSql(
              "runtimes",
              sql`${project.accountId}`,
              sql`${actorUserId}`,
            ),
          })
          .from(runtimes)
          .where(eq(runtimes.id, input.runtimeId))
          .for("share")
          .limit(1);
        actorEligible = runtime?.eligible === true;
        if (actorEligible) {
          const [membership] = await tx
            .select({ id: members.id })
            .from(members)
            .where(
              and(eq(members.organizationId, project.accountId), eq(members.userId, actorUserId)),
            )
            .for("share")
            .limit(1);
          actorEligible = membership !== undefined;
        }
      }
      if (taskRepository !== null && taskRepository.kind !== "scratch") {
        const [lockedProject] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, project.id), eq(projects.accountId, project.accountId)))
          .for("share")
          .limit(1);
        if (!lockedProject) throw new TaskRepositoryUnavailable();
      }
      const owners = OwnerContext.open(tx);
      await assertLockedGoalStartWitness(tx, input.task, currentGoalStartWitness);
      if (input.requireRoutedStartDemand === true && input.task.goalTaskId === null)
        await assertLockedRoutedParentExecuting(tx, input.task.parentTaskId);
      const task = await lockTaskOwnerRow(tx, owners, input.task.id, "no_key_update");
      if (!task) throw new Error("Task first-start owner is missing");
      if (
        (task.integrationProvenance?.forgeStart || forge) &&
        (!verifyForge?.(task) || task.runtimeId !== input.runtimeId)
      )
        throw new ForgeStartDenied();

      if (
        JSON.stringify(canonicalJson(task.codeTarget)) !==
          JSON.stringify(canonicalJson(input.task.codeTarget)) ||
        (task.codeTarget !== null && task.codeTargetEpoch !== input.task.codeTargetEpoch)
      )
        throw new Error("Code target changed before first start");
      // The prompt names the plan stage (or its absence) from the unlocked
      // preparation read; a setup edit since then would contradict the phase
      // chosen from this locked row.
      if (
        task.kind !== prepared.promptTask.kind ||
        startsPlanless(task) !== startsPlanless(prepared.promptTask)
      )
        throw new Error("Task start mode changed before first start");
      const appendOwner = await lockTaskAppendOwner(
        tx,
        owners,
        input.task.id,
        firstStartDedupeKey(action.commandId),
        { allocateAgentId: actorEligible && input.existingAgent === undefined },
      );
      const stateRow = appendOwner?.state;
      if (!stateRow) throw new Error("Task first-start owner is missing");
      const lockedTaskPrefix = lifecycleTaskPrefixFromLockedRows(tx, task, stateRow);
      if (
        task.projectId !== input.task.projectId ||
        task.goalTaskId !== input.task.goalTaskId ||
        task.replacementSourceAttemptId !== input.task.replacementSourceAttemptId
      ) {
        if (
          input.task.replacementSourceAttemptId !== null &&
          task.replacementSourceAttemptId === null &&
          task.errorArchivedAt !== null &&
          stateRow.phase === "closed" &&
          stateRow.outcome === "abandoned"
        ) {
          throw new Error("Replacement goal child was cancelled before first start");
        }
        throw new Error("Goal child owner changed before first start");
      }
      const replacementSource = await resolveReplacementFirstStartSource(tx, {
        replacementTask: task,
        runtimeId: input.runtimeId,
      });
      await input.hooks?.afterStateLock?.();

      const appendPreparation = readTaskAppendPreparation(
        tx,
        owners,
        task.id,
        firstStartDedupeKey(action.commandId),
        appendOwner,
      );
      const recorded = appendPreparation
        ? appendPreparation.recorded
        : (
            await tx
              .select()
              .from(events)
              .where(
                and(
                  eq(events.taskId, task.id),
                  eq(events.dedupeKey, firstStartDedupeKey(action.commandId)),
                ),
              )
              .limit(1)
          )[0];
      // After the owner waits, read legacy repository facts and the assignment
      // channel section from the same statement snapshot. Pinned launches
      // still resolve the selected remote independently.
      const [writer] =
        !recorded && task.remoteId === null
          ? await tx
              .select({
                repository: repositoryFactsSelection(),
                channels: taskPromptChannelRowsSql(sql`${task.id}`),
              })
              .from(projects)
              .where(eq(projects.id, task.projectId))
          : [];
      const writerChannels = writer
        ? taskPromptChannelsFromRows(task.id, task.integrationOriginChannelKey, writer.channels)
        : await loadTaskChannelInventory(tx, task.id);
      const channelSection = renderChannelSection(
        writerChannels.descriptions,
        firstStartForgeAvailable,
      );
      const currentAssignmentPayload = buildTaskAssignment({
        ...task,
        ref: taskRef,
        channelSection,
        resultContract,
      });
      if (replacementSource !== null) {
        firstStartParentBranch = replacementSource.parentBranch;
        firstStartExpectedParentSha = replacementSource.expectedParentSha;
      }
      if (recorded) {
        const expectedType = startsPlanless(task) ? "TaskExecutionStarted" : "TaskPlanningStarted";
        if (
          recorded.eventType !== expectedType ||
          recorded.source !== (input.ingress === "browser" ? "user" : "system")
        ) {
          throw new Error("First-start command id was already used for another action");
        }
        const [effect] = await tx
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.originKey, lifecycleEffectOriginKey(recorded.id)),
              eq(taskEffects.effectKind, "runtime_spawn"),
            ),
          )
          .limit(1);
        const agentId = Number(effect?.agentId);
        if (!Number.isSafeInteger(agentId) || agentId <= 0) {
          throw new Error("Recorded first-start transition has no coordinator owner");
        }
        if (
          effect?.executionGeneration === null ||
          effect?.executionGeneration === undefined ||
          effect.spawnIncarnationId === null
        ) {
          throw new Error("Recorded first-start transition has no coordinator generation");
        }
        const effectPayload = firstStartEffectPayloadSchema.safeParse(effect.payload);
        let replayMissingConsumedAssignment = false;
        if (replacementSource !== null) {
          const [recordedAssignment] = await tx
            .select({ payload: pendingAgentInputs.payload })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.notificationId, assignmentNotificationId))
            .limit(1);
          if (!recordedAssignment && task.initialAssignmentHandedOffAt === null) {
            throw new Error("Recorded first-start transition has no assignment owner");
          }
          if (recordedAssignment) assignmentPayload = recordedAssignment.payload;
          else replayMissingConsumedAssignment = true;
        } else {
          assignmentPayload = currentAssignmentPayload;
        }
        if (effectPayload.success) {
          effectiveLaunch = await resolveEffectiveFirstStartLaunchSpec({
            runtimeId: launchRuntime.id,
            activeConnectionId: launchRuntime.activeConnectionId,
            activeConnectionSeq: launchRuntime.activeConnectionSeq,
            availableAdapters: launchRuntime.availableAdapters,
            config: input.spawnConfig,
            compatibility: effectPayload.data.effectiveLaunch,
          });
        }
        startConfigurationHash = await hashStartConfiguration(task);
        if (
          !effectPayload.success ||
          (!replayMissingConsumedAssignment &&
            effectPayload.data.startConfigurationHash !== startConfigurationHash) ||
          effectPayload.data.firstStartParentBranch !== firstStartParentBranch ||
          effectPayload.data.firstStartExpectedParentSha !== firstStartExpectedParentSha ||
          !effectiveFirstStartLaunchMatches(effectPayload.data.effectiveLaunch, effectiveLaunch) ||
          JSON.stringify(canonicalJson(effectPayload.data.goalStartWitness)) !==
            JSON.stringify(canonicalJson(currentGoalStartWitness)) ||
          effect.runtimeId !== input.runtimeId
        ) {
          throw new Error(
            "First-start command id was already used with different configuration (concurrent replay)",
          );
        }
        const [currentAgent] = await tx
          .select({
            id: agents.id,
            taskId: agents.taskId,
            runtimeId: agents.runtimeId,
            executionGeneration: agents.executionGeneration,
            turnIncarnationId: agents.turnIncarnationId,
          })
          .from(agents)
          .where(eq(agents.id, agentId))
          .limit(1);
        const supersededReplay =
          currentAgent !== undefined &&
          currentAgent.turnIncarnationId !== effect.spawnIncarnationId &&
          (await hasFirstStartRecoverySuccessor(tx, effect, currentAgent));
        const assignment = supersededReplay
          ? {
              payload: assignmentPayload,
              notificationId: assignmentNotificationId,
              systemInput: undefined,
              pending: false,
            }
          : await ensureInitialAssignmentPendingRow(tx, {
              provenance: task.integrationProvenance,
              authorizeRebuild: verifyForge ?? undefined,
              taskId: task.id,
              agentId,
              executionGeneration: effect.executionGeneration,
              spawnIncarnationId: effect.spawnIncarnationId,
              notificationId: assignmentNotificationId,
              payload: assignmentPayload,
              adoptStored: true,
            });
        return {
          supersededReplay,
          agentId,
          effectId: effect.id,
          spawnAttempt: runtimeSpawnAttemptFromEffect(effect),
          assignmentPayload: assignment.payload,
          assignmentNotificationId: assignment.notificationId,
          assignmentSystemInput: assignment.systemInput,
          assignmentPending: assignment.pending,
          transition: {
            id: recorded.id,
            taskId: task.id,
            eventId: recorded.id,
            revision: stateRow.lifecycleVersion,
            state: firstStartStateFromRow(stateRow),
            replayed: true,
          },
          progressArmed: false,
        };
      }

      if (
        !actorEligible ||
        (actorUserId !== undefined && appendOwner.accountId !== project.accountId)
      )
        throw firstStartRuntimeEligibilityRefusal();
      if (
        input.requireRoutedStartDemand === true &&
        (task.autoStartRequestedAt === null || (task.parentTaskId !== null && task.userManaged))
      )
        throw new RoutedStartDemandWithdrawnError(
          `Task ${task.id} no longer has routed start demand`,
        );

      // Only fresh starts need a live editor witness. The same command
      // can replay its committed result after the cursor advances.
      const cursor = input.action.editorCardChangeSeq;
      if (
        cursor !== undefined &&
        (cursor === null
          ? task.kind !== "manager" && (task.remoteId !== null || writer?.repository.hasRemotes)
          : cursor !== task.cardChangeSeq)
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "Task settings changed. Review them before starting.",
        });
      if (
        task.remoteId !== input.task.remoteId ||
        task.kind !== input.task.kind ||
        task.deliveryCode !== input.task.deliveryCode ||
        task.baseBranch !== input.task.baseBranch
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Task repository or product changed before first start",
        });
      }
      if (taskRepository === null) throw new TaskRepositoryUnavailable();
      const lockedRepository = await readTaskExecutionRepository(
        tx,
        task,
        undefined,
        writer?.repository,
      );
      if (
        !isDeepStrictEqual(
          taskRepositoryIdentity(lockedRepository),
          taskRepositoryIdentity(taskRepository),
        )
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "Task repository changed; reload and retry",
        });
      if (task.codeTarget) {
        await assertCodeTargetExecutionBinding(
          tx,
          task,
          executionTarget.snapshot,
          codeTargetLaunch,
        );
      }
      if (lockedRepository.kind === "pinned") {
        await assertPinnedRepositoryReady(tx, lockedRepository);
        if (replacementSource !== null) {
          const [source] = await tx
            .select({ snapshot: agents.executionRepo })
            .from(agents)
            .where(
              and(
                eq(agents.taskId, replacementSource.sourceTaskId),
                eq(agents.wireName, COORDINATOR_WIRE_NAME),
              ),
            )
            .limit(1);
          if (
            !source?.snapshot ||
            source.snapshot.readOnly ||
            !pinnedRepositoryMatchesSnapshot(lockedRepository, source.snapshot)
          )
            throw new TaskRepositoryUnavailable();
        }
        if (boundProvision) {
          const current = await readSelectedBaseProvisionIntent(tx, task, lockedRepository);
          if (!isDeepStrictEqual(current, boundProvision))
            throw new TRPCError({
              code: "CONFLICT",
              message: "Goal base confirmation changed; retry",
            });
        }
        if (currentGoalStartWitness.goalTaskId !== null) {
          const [source] = await tx
            .select({ snapshot: agents.executionRepo, remoteId: tasks.remoteId })
            .from(tasks)
            .innerJoin(
              agents,
              and(
                eq(agents.taskId, tasks.id),
                eq(agents.id, currentGoalStartWitness.coordinatorAgentId),
              ),
            )
            .where(eq(tasks.id, currentGoalStartWitness.goalTaskId))
            .limit(1);
          if (
            !source?.snapshot ||
            source.snapshot.readOnly ||
            source.remoteId !== lockedRepository.ref.remoteId ||
            lockedRepository.baseBranch !== currentGoalStartWitness.coordinatorBranchName ||
            !pinnedRepositoryMatchesSnapshot(lockedRepository, source.snapshot)
          )
            throw new TaskRepositoryUnavailable();
        }
      }
      assignmentPayload =
        replacementSource === null
          ? task.replacementSourceAttemptId !== null && persistedReplacementFirstAssignment(task)
            ? `${currentAssignmentPayload}\n\n${persistedReplacementFirstAssignment(task) ?? ""}`
            : currentAssignmentPayload
          : (persistedReplacementFirstAssignment(task) ??
            (await renderReplacementFirstAssignment(
              tx,
              replacementSource,
              task.id,
              composeTaskFieldForAgent(task, "content"),
              currentAssignmentPayload,
            )));
      if (
        replacementSource !== null &&
        channelSection &&
        !assignmentPayload.includes(channelSection)
      )
        assignmentPayload += `\n\n${channelSection}`;
      startConfigurationHash = await hashStartConfiguration(task);

      if (stateRow.phase !== "setup") {
        throw new Error("Task is already started");
      }

      const state = firstStartStateFromRow(stateRow);
      const nextAgentIdResult =
        input.existingAgent || appendPreparation?.allocatedAgentId
          ? null
          : await tx.execute<{ id: number }>(
              sql`SELECT nextval(pg_get_serial_sequence('agents', 'id'))::integer AS id`,
            );
      const agentId =
        input.existingAgent?.id ??
        appendPreparation?.allocatedAgentId ??
        nextAgentIdResult?.rows[0]?.id;
      if (!agentId) throw new Error("Failed to allocate coordinator owner");
      const incarnation = crypto.randomUUID();
      const progressArmed = false;

      const ownerMutations: TaskOwnerMutation[] = [
        ...(!startsPlanless(task)
          ? [{ ownerKind: "plan_cycle_claim" as const, ownerId: state.cycle }]
          : []),
        {
          ownerKind: "task",
          ownerId: null,
          expected: { runtimeId: task.runtimeId },
          changes: {
            runtimeId: input.pinTaskRuntime === false ? task.runtimeId : input.runtimeId,
          },
        },
        ...(input.existingAgent
          ? [
              {
                ownerKind: "agent" as const,
                ownerId: agentId,
                expected: {
                  runtimeId: input.existingAgent.runtimeId,
                  state: input.existingAgent.state,
                  pid: input.existingAgent.pid,
                  agentConfig: input.existingAgent.agentConfig,
                  branchName: input.existingAgent.branchName,
                  turnIncarnationId: input.existingAgent.turnIncarnationId,
                  promptSnapshot: input.existingAgent.promptSnapshot,
                  promptSnapshotFingerprint: input.existingAgent.promptSnapshotFingerprint,
                },
                changes: {
                  agentConfig: input.spawnConfig,
                  branchName,
                  promptSnapshot: initialPrompt,
                  promptSnapshotFingerprint: promptFingerprint,
                },
              },
            ]
          : [
              {
                ownerKind: "agent_create" as const,
                ownerId: agentId,
                values: {
                  runtimeId: input.runtimeId,
                  roleId: input.coordinatorRoleId,
                  executionRepo: executionTarget.snapshot,
                  executionProjectId: executionTarget.snapshot.projectId,
                  executionGeneration: 0,
                  state: "unknown" as const,
                  agentConfig: input.spawnConfig,
                  worktreePath: "",
                  branchName,
                  wireName: "coordinator",
                  instanceIndex: 1,
                  sessionId: null,
                  sessionProvisional: false,
                  turnIncarnationId: incarnation,
                  turnEpoch: 0,
                  promptSnapshot: initialPrompt,
                  promptSnapshotFingerprint: promptFingerprint,
                },
              },
            ]),
      ];

      const phase = startsPlanless(task) ? "execute" : "plan";
      const provisionIntent = boundProvision
        ? preallocateEffectIntents([
            {
              kind: "base_branch_provision",
              target: boundProvision.branch,
              payload: boundProvision,
            },
          ])[0]
        : undefined;
      const effectIntents = [
        ...(provisionIntent ? [provisionIntent] : []),
        ...preallocateEffectIntents([
          {
            kind: "runtime_spawn",
            target: String(agentId),
            payload: {
              requestId: runtimeCommandId,
              ...(codeTargetLaunch ? { codeTargetLaunch } : {}),
              restartBudget: "charge",
              autoResumeOnQuota: input.autoResumeOnQuota,
              firstStart: true,
              firstStartProvisionEffectId: provisionIntent?.id ?? null,
              ...(firstStartLinkedRepos === undefined ? {} : { firstStartLinkedRepos }),
              startConfigurationHash,
              effectiveLaunch,
              goalStartWitness: currentGoalStartWitness,
              ...(firstStartParentBranch === undefined ? {} : { firstStartParentBranch }),
              ...(firstStartExpectedParentSha === undefined ? {} : { firstStartExpectedParentSha }),
            },
            runtimeOwner: {
              runtimeId: input.runtimeId,
              agentId: String(agentId),
              executionGeneration: input.existingAgent?.executionGeneration ?? 0,
              spawnIncarnationId: incarnation,
            },
          },
        ]),
      ];
      let workerWorkflow: typeof workflows.$inferSelect | null = null;
      let writerAccountId: string | undefined;
      let armedSpawn: Awaited<ReturnType<typeof armLifecycleEffects>>[number] | undefined;
      const appended = await appendAndProjectTaskLifecycle(tx, {
        appendOwner,
        taskId: task.id,
        owners,
        dedupeKey: firstStartDedupeKey(action.commandId),
        previousLifecycleEventId: stateRow.lastLifecycleEventId,
        source: input.ingress === "browser" ? "user" : "system",
        payload: startsPlanless(task)
          ? {
              type: "TaskExecutionStarted",
              command: browserCommandMetadata(input.action.commandId),
              cycle: state.cycle,
              planId: null,
            }
          : {
              type: "TaskPlanningStarted",
              command: browserCommandMetadata(input.action.commandId),
              cycle: state.cycle,
            },
        lockOwners: () =>
          Promise.resolve({
            currentPlanId: null,
            activePlanValidationRoundId: null,
            currentResultId: null,
            currentResultAttemptId: null,
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          }),
        onApplied: async (ownerTx, event) => {
          if (input.ingress === "browser" && input.participantUserId)
            await recordHumanTaskAction(ownerTx, {
              taskId: task.id,
              userId: input.participantUserId,
              task,
            });

          let createdAgent: typeof agents.$inferSelect | undefined;
          await applyTaskOwnerMutations(ownerTx, task, ownerMutations, {
            onAgentCreated: (agent) => {
              if (agent.id === agentId) createdAgent = agent;
            },
          });
          // Only task/agent owner writes separate the inventory from this use.

          await armHandoffStarted(ownerTx, task.id);
          const spawnConfiguration = createdAgent
            ? {
                agent: createdAgent,
                workflow: appendOwner.workflow,
                accountId: appendOwner.accountId,
              }
            : await lockAgentWorkflowOwner(ownerTx, owners, {
                taskId: task.id,
                agentId,
                workflowId: task.workflowId,
              });
          if (!spawnConfiguration) throw new Error("First-start coordinator owner is missing");
          const spawnOwner = spawnConfiguration.agent;
          workerWorkflow = spawnConfiguration.workflow;
          writerAccountId = spawnConfiguration.accountId;
          let currentSpawnOwner = spawnOwner;
          let agentLifecycleHead = spawnOwner.lastLifecycleEventId;
          if (agentLifecycleHead === null) {
            const created = await appendAndProjectAgentLifecycle(ownerTx, {
              owners,
              lockedSubject: currentSpawnOwner,
              lockedTaskPrefix,
              ownersAlreadyLocked: true,
              onSubjectUpdated: (updated) => {
                currentSpawnOwner = updated;
              },
              taskId: task.id,
              agentId,
              dedupeKey: `first-start-agent-created:${action.commandId}:${String(agentId)}`,
              previousLifecycleEventId: null,
              source: input.ingress === "browser" ? "user" : "system",
              subjectAlreadyLocked: true,
              payload: {
                type: "AgentLifecycleCreated",
                agentId,
                executionGeneration: input.existingAgent?.executionGeneration ?? 0,
              },
            });
            agentLifecycleHead = created.event.id;
          }
          const spawnRequested = await appendAndProjectAgentLifecycle(ownerTx, {
            owners,
            lockedSubject: currentSpawnOwner,
            lockedTaskPrefix,
            ownersAlreadyLocked: true,
            onSubjectUpdated: (updated) => {
              currentSpawnOwner = updated;
            },
            taskId: task.id,
            agentId,
            dedupeKey: `first-start-agent-spawn:${action.commandId}:${String(agentId)}`,
            previousLifecycleEventId: agentLifecycleHead,
            source: input.ingress === "browser" ? "user" : "system",
            subjectAlreadyLocked: true,
            payload: {
              type: "AgentLifecycleSpawnRequested",
              agentId,
              runtimeId: input.runtimeId,
              executionGeneration: input.existingAgent?.executionGeneration ?? 0,
              spawnIncarnationId: incarnation,
            },
          });
          if (!spawnRequested.applied) {
            throw new Error("First-start agent spawn fact did not apply");
          }
          const nextState: TaskState = {
            ...state,
            ...firstStartProposal(state, phase),
            revision: state.revision + 1,
            transitionId: event.id,
            phaseChangedAt: event.createdAt,
            finishedAt: null,
          };
          await ownerTx
            .update(taskStates)
            .set({ lifecycleVersion: nextState.revision })
            .where(eq(taskStates.taskId, task.id));
          owners.invalidate(ownerTx, "taskState", task.id, ["lifecycleVersion"]);
          registerTaskCardUpsert(ownerTx, {
            projectId: task.projectId,
            taskId: task.id,
          });
          if (task.goalTaskId !== null) {
            registerTaskCardUpsert(ownerTx, {
              projectId: task.projectId,
              taskId: task.goalTaskId,
            });
          }
          const armed = await armLifecycleEffects(
            ownerTx,
            {
              taskId: task.id,
              lifecycleEventId: event.id,
              originCycle: state.cycle,
            },
            effectIntents,
            undefined,
            { task, agents: [currentSpawnOwner] },
          );
          armedSpawn = armed.find((effect) => effect.effectKind === "runtime_spawn");
          return { value: nextState, taskViewsChanged: true };
        },
      });
      if (!appended.applied) {
        throw new Error("First-start lifecycle fact did not apply");
      }
      const appliedResult = appended.appliedResult;
      if (appliedResult === undefined) throw new Error("First-start lifecycle result is missing");
      const transition: FirstStartLifecycleResult = {
        id: appended.event.id,
        taskId: task.id,
        eventId: appended.event.id,
        revision: appliedResult.revision,
        state: appliedResult,
        replayed: false,
      };
      const frozenAssignment = await freezeDocumentAwareInput(tx, {
        taskId: task.id,
        agentId,
        agentWireName: input.existingAgent?.wireName ?? "coordinator",
        payload: assignmentPayload,
      });
      assignmentPayload = frozenAssignment.payload;
      const assignment = await ensureInitialAssignmentPendingRow(tx, {
        provenance: task.integrationProvenance,
        taskId: task.id,
        agentId,
        executionGeneration: input.existingAgent?.executionGeneration ?? 0,
        spawnIncarnationId: incarnation,
        notificationId: assignmentNotificationId,
        payload: assignmentPayload,
        documentManifest: frozenAssignment.documentManifest,
      });
      await preCreateWorkflowAgents(tx as AppDb & Tx, task.id, tx, lockedTaskPrefix, {
        task,
        workflow: workerWorkflow,
        repository: lockedRepository,
      });
      await armTaskInputMailbox(tx, task.id);
      await markChannelStatusDirty(tx, task.id);
      // Assignment repair takeover only updates terminal_memory_repair effects; the
      // runtime_spawn row returned by this admission retains its frozen launch payload.
      const effect = armedSpawn;
      if (!effect || effect.originKey !== lifecycleEffectOriginKey(transition.id))
        throw new Error("First-start transition did not arm its exact spawn effect");
      if (writerAccountId === undefined)
        throw new Error("First-start publication owner is missing");
      seedTaskOwnerForPublication(tx, task.id, {
        projectId: task.projectId,
        accountId: writerAccountId,
      });
      const publicationCollected = collectPostcommitPublication(
        tx,
        `task-entity:${task.id}:zz-publish:first-start`,
        (root) =>
          publishFirstStart(root, task.id, {
            assignmentSystemInput: assignment.systemInput,
            transition,
          }),
      );
      await checkRetainedAccess(tx);
      return {
        publicationCollected,
        agentId,
        effectId: effect.id,
        spawnAttempt: runtimeSpawnAttemptFromEffect(effect),
        assignmentPayload: assignment.payload,
        assignmentNotificationId: assignment.notificationId,
        assignmentSystemInput: assignment.systemInput,
        assignmentPending: assignment.pending,
        transition,
        progressArmed,
      };
    });
  };
  const committed = await retryStartContention(db, input.ingress, admit);
  if (!committed.transition.replayed)
    input.onCommittedFirstStart?.({
      eventId: committed.transition.eventId,
      effectId: committed.effectId,
    });
  // Every post-commit step is replayable. The transition transaction above
  // owns the assignment outbox row, so a crash at any point here leaves the
  // exact generation-bound input available to the next command replay.
  return runFirstStartPostlude(db, {
    task: input.task,
    committed,
  });
}
