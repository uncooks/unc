import { lockForgeStart, ForgeStartDenied } from "@/server/integrations/forge/start-authority";
import { checkRetainedAccess } from "@/server/git/remote-connection";
import { assertParkDispatch, preparePendingPark } from "@/server/engine/legacy-park";
import { RetiredParkSiblingError } from "@/server/runtime/command-errors";
import { lockExecutionCredentialCoverage } from "@/server/git/remote-credentials";
import { limitLockWaits } from "@/server/runtime/authority-gate";
import {
  spawnCoverageSchema,
  spawnRepoExpiriesSchema,
  spawnRepoOwnerSchema,
} from "@/server/task-state/spawn-dispatch-contract";
import {
  assertParkedSpawn,
  durableExpiries,
  assertSpawnRepositoryCredentials,
  hasBoundMainCredential,
  isBoundLinkedCredential,
  spawnCredentialAccounts,
} from "@/server/engine/spawn-repository-credentials";
import {
  FIRST_START_PROVISION_FAILURE,
  FIRST_START_PROVISION_UNVERIFIED,
} from "@/lib/agent-error-copy";
import {
  freezeFirstStartPrerequisiteRefusal,
  readFirstStartRecovery,
} from "./first-start-provision-recovery";
import { clearLegacyFirstStartProvisionWait } from "./runtime-retry";
import {
  firstStartProvisionEffectIdSchema,
  firstStartRecoverySchema,
  refineFirstStartProvision,
  LOST_ORIGINAL_FIRST_START,
  type FirstStartPrerequisiteRefusal,
} from "@/lib/task-state/first-start-provision";
import { FIRST_START_CATALOG_FAILURE } from "@/lib/agent-error-copy";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { AUTO_START_MAX, clearAutoStartCharges } from "@/server/engine/auto-start-budget";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { describeLockContention } from "@/server/db/error";
import { deferEffectForContention } from "./lease";
import {
  createSendWitness,
  classifyUnsentContention,
  isLockContention,
  withUnsentDispatchContention,
  type SendWitness,
} from "./lock-contention";
import { withLockSite } from "@/server/db/error";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { settleTaskResumeStartFailure } from "@/server/runtime/task-pause";
import { TaskExecutionPausedBeforeDispatchError } from "@/server/runtime/command-errors";
import {
  readTaskExecutionPaused,
  taskExecutionUnpausedSql,
} from "@/server/task-state/pause-policy";
import { agentPromptSnapshotFingerprintSchema } from "@/lib/agent-rules";
import {
  AccountDeletionStartedError,
  admitLockedAccountNotDeleting,
} from "@/server/db/account-deletion-authority";
import type { AppDb } from "@/server/db/client";
import { codeTargetLaunchSchema } from "@/server/db/json-types";
import {
  ProjectDeletionStartedError,
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  normalWorkProjectAccount,
} from "@/server/db/normal-work-authority";
import { withReadConnection } from "@/server/db/read-connection";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { isRetiredAgent } from "@/server/db/lifecycle";
import {
  agents,
  events,
  gitPushRequests,
  pendingAgentInputs,
  projects,
  runtimes,
  spawnCredentialWitnesses,
  taskAgentResumeOwners,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import {
  assertSpawnGitExecution,
  failSpawnExecutionGeneration,
  hasUnverifiedRemovedCheckout,
  insertSpawnFailureMarkerEvent,
  spawnFailureMarkerFields,
  parkUnsentSpawnExecutionGeneration,
  REMOVED_CHECKOUT_UNVERIFIED,
  spawnFailureMarker,
  unverifiedWritableCheckout,
  type SpawnFailureMarker,
} from "@/server/engine/agent-execution-repo";
import {
  AgentLaunchSessionSnapshotChangedError,
  isCompatibleAgentLaunchSessionAdvance,
  type PreparedAgentLaunch,
} from "@/server/engine/agent-launch";
import { assertCodeTargetExecutionBinding } from "@/server/engine/code-target-launch";
import { attributedCredentialExpired } from "@/server/engine/credential-expiry";
import { recordDreamWakeNoSend } from "@/server/engine/dream-wake";
import { dispatchDurableSpawnLaunch } from "@/server/engine/durable-spawn";
import {} from "@/server/engine/linked-repos";
import { replacementStartFailureReason } from "@/server/engine/goal-child-replacement-start-failure";
import { respawnAgent } from "@/server/engine/lifecycle";
import { settleLostRuntimeCommands } from "@/server/engine/lost-runtime-commands";
import { agentManagerAuthoritySql } from "@/server/engine/manager-authority";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
  unclaimPendingInputsForIncarnation,
} from "@/server/engine/pending-input-outbox";
import { armReplacementStartFailureRepair } from "@/server/engine/replacement-start-failure-repair";
import { activeConversationBranchRolloverIdSql } from "@/server/engine/results/conversation-branch-rollover-query";
import {
  isRuntimeEligibleForTask,
  isRuntimeOfflineError,
  isRuntimePlacementRefusedError,
  lockRuntimeEligibilityForTask,
  lockRuntimeReachabilityForProject,
  runtimeTaskEligibilitySql,
} from "@/server/engine/runtime-pinning";
import { settleRequestSpawnChildFailure } from "@/server/engine/spawn-repair";
import { endedSpawnReservationValues } from "@/server/engine/spawn-reservation";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { assertCoverageFences } from "@/server/git/connection";
import { isTypedRuntimeCommandError, normalizeMcpToolError } from "@/server/mcp/tool-errors";
import { reportPublicFailure, reportRuntimeDispatchFailure } from "@/server/public-error";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import {
  isRuntimeDrainingError,
  isTaskExecutionPausedError,
} from "@/server/runtime/command-errors";
import { wireCommandId, type WireCommandId } from "@/server/runtime/command-id";
import {
  CommandAckLostError,
  CommandNotDispatchedError,
  authorityForRuntime,
  localReadySessions,
} from "@/server/runtime/connection";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import {
  AGENT_DATA_REMOVAL_FAILURE_CODE,
  agentDataLaunchDecision,
  assertAgentDataRemovalCleared,
  isAgentDataRemovalPendingError,
  noAgentDataRemovalSql,
} from "@/server/engine/agent-data-removal";
import {
  isRuntimeAsleep,
  isRuntimeConnectedDb,
  runtimeConnectedSql,
} from "@/server/runtime/presence";
import { SessionSupersededError, type SessionAuthority } from "@/server/runtime/session-authority";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeup-lease-lost-error";
import {
  durableLinkedRepoSchema,
  durableSpawnLaunchSchema,
} from "@/server/task-state/durable-spawn-launch";
import {
  effectiveFirstStartLaunchSpecSchema,
  supportsEffectiveFirstStartLaunch,
} from "@/server/task-state/effective-launch";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import {
  assertLockedGoalStartWitness,
  goalStartWitnessSchema,
  resolveGoalStartWitness,
} from "@/server/task-state/goal-start-witness";
import {
  admitRuntimeLiveTransitions,
  lockRuntimeCapacity,
} from "@/server/task-state/runtime-capacity";
import { RuntimeCapacityExhaustedError } from "@/server/task-state/runtime-capacity-error";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import type { Tx } from "@/server/task-state/tx";
import { and, eq, getColumns, inArray, like, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { claimEffects, effectOwnedLocallySql, type TaskEffectRow } from "./claim";
import {
  effectDispatchWitness,
  effectDispatchWitnessSchema,
  loadDispatchEffect,
} from "./dispatch-policy";
import { runEffectSweep } from "./dispatcher";
import { settleRejectedFirstStart } from "./first-start-finalization";
import { FIRST_START_TRANSIENT_RETRY_LIMIT } from "./first-start-retry-policy";
import {
  deferEffectForRuntime,
  failEffect,
  killEffect,
  lockActiveEffectLeaseForCommit,
  lockEffectLeaseForSend,
  markAmbiguous,
  markDispatched,
} from "./lease";
import {
  readTaskResumeBoundLaunch,
  recheckEffectExecution,
  recheckRuntimeSpawnBeforeDispatch,
  runtimeEffectExecutionPaused,
  validateFirstStartRuntimeSpawnOwner,
} from "./pre-execution";
import type { EffectHandlerContext, EffectHandlerResult } from "./routing";
import {
  RuntimeSpawnPostAckError,
  runtimeRestartBudgetSchema,
  type RuntimeSpawnAttempt,
} from "./runtime-spawn-contract";
import { settleExactRuntimeSpawnEffectFromEvidence } from "./runtime-spawn-settlement";
import { noteEffectWaiting } from "@/server/logging/effect-waiting";

class RuntimeSpawnLeaseLostError extends Error {
  constructor() {
    super("runtime_spawn lease was lost before dispatch");
    this.name = "RuntimeSpawnLeaseLostError";
  }
}

/**
 * Arming a spawn clears every stop marker, so a row that reads retired at
 * dispatch was retired after this spawn was armed. Retirement wins: no
 * automatic path brings a retired agent back.
 */
class RuntimeSpawnOwnerRetiredError extends Error {
  constructor() {
    super("runtime_spawn owner was retired before dispatch");
    this.name = "RuntimeSpawnOwnerRetiredError";
  }
}

class FirstStartCatalogUnsupportedError extends Error {
  constructor() {
    super(FIRST_START_CATALOG_FAILURE);
    this.name = "FirstStartCatalogUnsupportedError";
  }
}

class FirstStartSpawnOwnerStaleError extends Error {
  constructor(field: string) {
    super(`first-start runtime_spawn lost its exact ${field} owner`);
    this.name = "FirstStartSpawnOwnerStaleError";
  }
}

class RuntimeSpawnFencedError extends Error {
  constructor() {
    super("Automatic start requires user recovery");
    this.name = "RuntimeSpawnFencedError";
  }
}

export class RuntimeSpawnBudgetExhaustedError extends Error {
  constructor(readonly autoStartCount: number) {
    super("automatic restart budget is exhausted; manual recovery is required");
    this.name = "RuntimeSpawnBudgetExhaustedError";
  }
}

function isAgentLaunchSessionSnapshotChangedError(error: object): boolean {
  if (error instanceof AgentLaunchSessionSnapshotChangedError) return true;
  const name = "name" in error ? String(error.name) : "";
  return name === "AgentLaunchSessionSnapshotChangedError";
}

const payloadSchema = z
  .object({
    requestId: z.string().min(1),
    codeTargetLaunch: codeTargetLaunchSchema.optional(),
    credentialReissueRoot: z.string().min(1).optional(),
    launch: durableSpawnLaunchSchema.optional(),
    credentialReissueRepo: z.string().min(1).optional(),
    restartBudget: runtimeRestartBudgetSchema.optional(),
    recoveryRequestId: z.string().min(1).optional(),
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
    // Legacy persisted identity: decode/replay only; never select placement or mint a claim.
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
    /**
     * Charged transient failures of an in-place re-armed first start. Present
     * (0 included, after an uncharged shutdown-cancelled re-arm) once the effect
     * has been re-armed, so every re-armed incarnation gets its own command id.
     */
    transientRetries: z.number().int().min(0).max(FIRST_START_TRANSIENT_RETRY_LIMIT).optional(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    refineFirstStartProvision(payload, ctx);
    if (payload.firstStartLinkedRepos !== undefined && payload.firstStart !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["firstStartLinkedRepos"],
        message: "Frozen linked repositories require canonical first start",
      });
    }
    if (payload.transientRetries !== undefined && payload.firstStart !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["transientRetries"],
        message: "Only a first-start spawn is re-armed in place after a transient failure",
      });
    }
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
    if (
      payload.firstStart === true &&
      payload.firstStartParentBranch !== undefined &&
      payload.goalStartWitness === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["goalStartWitness"],
        message: "Goal-child first-start effects require an exact goal-start witness",
      });
    }
  });

const wakePayloadSchema = z.union([
  z
    .object({
      reason: z.string().min(1),
      codeTargetLaunch: codeTargetLaunchSchema.optional(),
      freshBranch: z.literal(true).optional(),
      firstStartParentBranch: z.string().min(1).optional(),
      credentialReissueRoot: z.string().min(1).optional(),
      credentialReissueRepo: z.string().min(1).optional(),
      restartBudget: runtimeRestartBudgetSchema.optional(),
      schedulerClaimId: z.string().min(1).optional(),
      schedulerClaimSlotKey: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      codeTargetLaunch: codeTargetLaunchSchema.optional(),
      credentialReissueRoot: z.string().min(1).optional(),
      credentialReissueRepo: z.string().min(1).optional(),
      restartBudget: runtimeRestartBudgetSchema.optional(),
    })
    .strict(),
]);

/**
 * The wire command id of one spawn attempt. `requestId` stays the first-start
 * replay identity; an in-place re-arm sends a new incarnation, and the
 * runtime's completed-command cache refuses a reused id for a different
 * command, so each re-armed incarnation gets its own derived id.
 */
function runtimeSpawnCommandId(
  requestId: string,
  transientRetries: number | undefined,
  spawnIncarnationId: string,
): WireCommandId {
  return transientRetries === undefined
    ? wireCommandId(requestId)
    : derivedWireCommandId(`first-start-retry:${requestId}:${spawnIncarnationId}`);
}

/** The in-place retry count of a first-start spawn effect, or null for any other effect. */
export function firstStartTransientRetries(effect: TaskEffectRow): number | null {
  if (effect.effectKind !== "runtime_spawn") return null;
  const payload = payloadSchema.safeParse(effect.payload);
  if (!payload.success || payload.data.firstStart !== true) return null;
  return payload.data.transientRetries ?? 0;
}

export function runtimeSpawnAttemptFromEffect(effect: TaskEffectRow): RuntimeSpawnAttempt {
  if (
    effect.effectKind !== "runtime_spawn" ||
    effect.runtimeId === null ||
    effect.agentId === null ||
    effect.executionGeneration === null ||
    effect.spawnIncarnationId === null
  ) {
    throw new Error("runtime_spawn effect is missing its durable owner identity");
  }
  const agentId = Number.parseInt(effect.agentId, 10);
  if (!Number.isSafeInteger(agentId) || String(agentId) !== effect.agentId) {
    throw new Error(`runtime_spawn effect has invalid agent id: ${effect.agentId}`);
  }
  const payload = payloadSchema.parse(effect.payload);
  const restartBudget =
    payload.restartBudget ?? (payload.firstStart === true ? "none" : "already_charged");
  return {
    effectId: effect.id,
    taskId: effect.taskId,
    agentId,
    runtimeId: effect.runtimeId,
    executionGeneration: effect.executionGeneration,
    spawnIncarnationId: effect.spawnIncarnationId,
    codeTargetLaunch: payload.codeTargetLaunch,
    credentialReissueRoot: payload.credentialReissueRoot,
    launch: payload.launch,
    credentialReissueRepo: payload.credentialReissueRepo,
    commandId: payload.credentialReissueRoot
      ? derivedWireCommandId(
          `credential-reissue:${payload.credentialReissueRoot}:${effect.spawnIncarnationId}`,
        )
      : runtimeSpawnCommandId(
          payload.requestId,
          payload.transientRetries,
          effect.spawnIncarnationId,
        ),
    originKey: effect.originKey,
    originCycle: effect.originCycle,
    restartBudget,
    ...(payload.recoveryRequestId === undefined
      ? {}
      : { recoveryRequestId: payload.recoveryRequestId }),
    ...(payload.continueInput === undefined ? {} : { continueInput: payload.continueInput }),
    ...(payload.autoResumeOnQuota === undefined
      ? {}
      : { autoResumeOnQuota: payload.autoResumeOnQuota }),
    ...(payload.firstStart === undefined ? {} : { firstStart: payload.firstStart }),
    ...(payload.firstStartLinkedRepos === undefined
      ? {}
      : { firstStartLinkedRepos: payload.firstStartLinkedRepos }),
    ...(payload.firstStartParentBranch === undefined
      ? {}
      : { firstStartParentBranch: payload.firstStartParentBranch }),
    ...(payload.firstStartExpectedParentSha === undefined
      ? {}
      : { firstStartExpectedParentSha: payload.firstStartExpectedParentSha }),
    ...(payload.goalStartWitness === undefined
      ? {}
      : { goalStartWitness: payload.goalStartWitness }),
    ...(payload.effectiveLaunch === undefined ? {} : { effectiveLaunch: payload.effectiveLaunch }),
    ...(payload.schedulerClaimId === undefined
      ? {}
      : { schedulerClaimId: payload.schedulerClaimId }),
    ...(payload.schedulerClaim === undefined ? {} : { schedulerClaim: payload.schedulerClaim }),
  };
}

export function runtimeWakeAttemptFromEffect(effect: TaskEffectRow): RuntimeSpawnAttempt {
  if (
    effect.effectKind !== "runtime_wake" ||
    effect.runtimeId === null ||
    effect.agentId === null ||
    effect.executionGeneration === null ||
    effect.spawnIncarnationId === null
  ) {
    throw new Error("runtime_wake effect is missing its durable owner identity");
  }
  const agentId = Number.parseInt(effect.agentId, 10);
  if (!Number.isSafeInteger(agentId) || agentId <= 0 || String(agentId) !== effect.agentId) {
    throw new Error(`runtime_wake effect has invalid agent id: ${effect.agentId}`);
  }
  const payload = wakePayloadSchema.parse(effect.payload);
  let commandId: WireCommandId;
  try {
    commandId = wireCommandId(effect.id);
  } catch {
    throw new Error(`runtime_wake effect has invalid wire command id: ${effect.id}`);
  }
  return {
    effectId: effect.id,
    taskId: effect.taskId,
    agentId,
    runtimeId: effect.runtimeId,
    executionGeneration: effect.executionGeneration,
    spawnIncarnationId: effect.spawnIncarnationId,
    commandId: payload.credentialReissueRoot
      ? derivedWireCommandId(
          `credential-reissue:${payload.credentialReissueRoot}:${effect.spawnIncarnationId}`,
        )
      : commandId,
    codeTargetLaunch: payload.codeTargetLaunch,
    credentialReissueRoot: payload.credentialReissueRoot,
    credentialReissueRepo: payload.credentialReissueRepo,
    originKey: effect.originKey,
    originCycle: effect.originCycle,
    firstStartParentBranch:
      "firstStartParentBranch" in payload ? payload.firstStartParentBranch : undefined,
    restartBudget: payload.restartBudget ?? "none",
    ...("reason" in payload &&
    (payload.freshBranch === true || payload.reason === "successful follow-up")
      ? { freshBranch: true }
      : {}),
  };
}

async function compensateProvenFailure(
  db: AppDb,
  attempt: RuntimeSpawnAttempt,
  authority: SessionAuthority,
  leaseToken: string,
  error?: Error,
): Promise<void> {
  await failSpawnExecutionGeneration(
    db,
    {
      agentId: attempt.agentId,
      generation: attempt.executionGeneration,
      runtimeId: attempt.runtimeId,
      spawnIncarnationId: attempt.spawnIncarnationId,
    },
    authority,
    // A repository without a usable connection waits for the user: the marker
    // refuses automatic revival and carries the problem copy to the task.
    spawnFailureMarker(error),
    {
      lease: { id: attempt.effectId, leaseToken },
      ...(error === undefined
        ? {}
        : {
            chatFailure: {
              cause: isRuntimeOfflineError(error)
                ? "runtime_unavailable"
                : error instanceof CommandAckRejectedError &&
                    (error.errorClass === "auth_rejected" ||
                      error.ackError === "secret_unavailable")
                  ? "access_missing"
                  : "unknown",
            },
          }),
    },
  );
}

/** Whether a task's Forge route, if it has one, still authorizes its first launch. */
async function forgeRouteHolds(db: AppDb, taskId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const read = async () => (await tx.select().from(tasks).where(eq(tasks.id, taskId)))[0];
    const key = (await read())?.integrationProvenance?.forgeStart;
    if (!key) return true;
    const check = await lockForgeStart(tx, taskId, key);
    const task = await read();
    return task !== undefined && check?.(task) === true;
  });
}

async function readFirstStartAssignment(db: AppDb, attempt: RuntimeSpawnAttempt) {
  const [assignment] = await db
    .select({
      id: pendingAgentInputs.id,
      deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
      sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
    })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, attempt.taskId),
        eq(pendingAgentInputs.targetAgentId, attempt.agentId),
        like(pendingAgentInputs.notificationId, "first-start-assignment:%"),
      ),
    )
    .limit(1);
  return assignment;
}

/**
 * An unsent first launch whose Forge route is gone can never run. Its refused
 * assignment leaves the queue, which fails the task, before the agent is marked
 * errored: recovery launches the coordinator for any input it still owns.
 */
async function retireRevokedForgeStart(
  db: AppDb,
  attempt: RuntimeSpawnAttempt,
  denied = false,
): Promise<"authorized" | "retired" | "busy"> {
  if (attempt.firstStart !== true) return "authorized";
  if (!denied && (await forgeRouteHolds(db, attempt.taskId))) return "authorized";
  const assignment = await readFirstStartAssignment(db, attempt);
  try {
    if (assignment)
      await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(assignment),
        reason: "dropped",
        cause: "refused",
      });
  } catch (error) {
    if (error instanceof TaskTerminalLeaseBusyError) return "busy";
    throw error;
  }
  return "retired";
}

async function readLockedFirstStartSpawnOwners(
  tx: Tx,
  input: {
    effect: TaskEffectRow;
    taskId: string;
  },
) {
  const lifecycleOriginId = input.effect.originKey.startsWith("lifecycle:")
    ? input.effect.originKey.slice("lifecycle:".length)
    : null;
  const agentId = Number(input.effect.agentId);
  const [owners] = await tx
    .select({
      resume: { id: taskAgentResumeOwners.id },
      origin: { id: events.id, eventType: events.eventType, payload: events.payload },
    })
    .from(sql`(SELECT 1) AS locked_first_start`)
    .leftJoin(
      taskAgentResumeOwners,
      Number.isSafeInteger(agentId) && String(agentId) === input.effect.agentId
        ? and(
            eq(taskAgentResumeOwners.agentId, agentId),
            eq(taskAgentResumeOwners.launchEffectId, input.effect.id),
            eq(taskAgentResumeOwners.state, "launching"),
          )
        : sql`false`,
    )
    .leftJoin(
      events,
      lifecycleOriginId === null
        ? sql`false`
        : and(
            eq(events.id, lifecycleOriginId),
            eq(events.taskId, input.taskId),
            eq(events.lifecycleSubjectKind, "task"),
          ),
    )
    .limit(1);
  return owners;
}

/**
 * The base-branch provision a first start waits for, or null when a
 * Resume-bound launch lost its original first start. Canonical first start arms
 * its provision under the same task-start origin. A Resume launch carries an
 * agent-lifecycle origin instead; its owner's retained accepted payload names
 * the exact original first start.
 */
async function readFirstStartProvision(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<{ paused: true } | { provision: TaskEffectRow | undefined } | null> {
  const payload = payloadSchema.parse(effect.payload);
  const recovery = payload.firstStartRecovery;
  if (recovery && (await runtimeEffectExecutionPaused(db, effect))) return { paused: true };
  if (recovery?.provisionEffectId === null) return { provision: undefined };
  if (recovery) {
    const [provision] = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.id, recovery.provisionEffectId),
          eq(taskEffects.taskId, effect.taskId),
          eq(taskEffects.originCycle, effect.originCycle),
          eq(taskEffects.effectKind, "base_branch_provision"),
        ),
      )
      .limit(1);
    return provision ? { provision } : null;
  }
  const provisionAt = (originKey: string) =>
    and(
      eq(taskEffects.taskId, effect.taskId),
      eq(taskEffects.originKey, originKey),
      eq(taskEffects.originCycle, effect.originCycle),
      eq(taskEffects.effectKind, "base_branch_provision"),
      typeof payload.firstStartProvisionEffectId === "string"
        ? eq(taskEffects.id, payload.firstStartProvisionEffectId)
        : undefined,
    );
  const result = (provision: TaskEffectRow | undefined) =>
    typeof payload.firstStartProvisionEffectId === "string" && !provision ? null : { provision };
  const lifecycleOriginId = effect.originKey.startsWith("lifecycle:")
    ? effect.originKey.slice("lifecycle:".length)
    : "";
  const agentId = Number(effect.agentId ?? effect.target.split(":")[0]);
  const [own] = await db
    .select({
      provision: taskEffects,
      taskStartOriginId: events.id,
      unpaused: taskExecutionUnpausedSql({
        taskId: sql`${effect.taskId}`,
        ...(Number.isSafeInteger(agentId) && agentId > 0 ? { agentId: sql`${agentId}` } : {}),
      }),
    })
    .from(tasks)
    .leftJoin(taskEffects, provisionAt(effect.originKey))
    .leftJoin(
      events,
      and(
        eq(events.id, lifecycleOriginId),
        eq(events.taskId, tasks.id),
        eq(events.lifecycleSubjectKind, "task"),
      ),
    )
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (own?.unpaused === false || (!own && (await runtimeEffectExecutionPaused(db, effect))))
    return { paused: true };
  if (own?.provision || own?.taskStartOriginId != null) return result(own.provision ?? undefined);
  const owner = await readTaskResumeBoundLaunch(db, effect);
  if (!owner || effect.agentId === null) return result(undefined);
  const requestId = owner.acceptedLaunch?.requestId;
  if (typeof requestId !== "string") return null;
  const [original] = await db
    .select({ originKey: taskEffects.originKey })
    .from(taskEffects)
    .innerJoin(
      events,
      and(
        eq(events.taskId, taskEffects.taskId),
        eq(events.lifecycleSubjectKind, "task"),
        sql`${taskEffects.originKey} = 'lifecycle:' || ${events.id}`,
      ),
    )
    .where(
      and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.originCycle, effect.originCycle),
        eq(taskEffects.agentId, effect.agentId),
        eq(taskEffects.effectKind, "runtime_spawn"),
        sql`${taskEffects.payload}->>'requestId' = ${requestId}`,
        sql`${taskEffects.payload}->>'firstStart' = 'true'`,
        sql`${taskEffects.originKey} LIKE 'lifecycle:%'`,
      ),
    )
    .limit(1);
  if (!original) return null;
  const [provision] = await db
    .select()
    .from(taskEffects)
    .where(provisionAt(original.originKey))
    .limit(1);
  return result(provision);
}

function pausedRuntimeStartResult(
  effect: TaskEffectRow,
): Extract<EffectHandlerResult, { outcome: "waiting" | "ambiguous" }> {
  return effect.dispatchedAt === null
    ? { outcome: "waiting", reason: "Task paused by user." }
    : {
        outcome: "ambiguous",
        detail: {
          kind: "dispatch_outcome_unresolved",
          summary: "Paused execution retains prior dispatch evidence",
          context: { effectKind: effect.effectKind },
        },
      };
}

/**
 * A first start whose prerequisite (base-branch provision, or a Resume launch's
 * original first start) was refused never sends. Fencing the agent stops the
 * ownerless-input sweep from arming an ordinary spawn that would skip the gate;
 * the queued assignment waits for the user. The fence commits only while this
 * effect still holds its exact lease, so a Pause that already cancelled the
 * launch keeps its remembered Resume owner unfenced.
 */
async function refuseFirstStartPrerequisite(
  db: AppDb,
  effect: TaskEffectRow,
  attempt: RuntimeSpawnAttempt,
  error: string,
  provision?: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const proof = await withReadConnection(db, (reader) =>
    freezeFirstStartPrerequisiteRefusal(reader, effect, provision),
  );
  const settled = await settleRefusedRuntimeStart(db, effect, attempt, error, {
    marker: {
      errorType: "spawn_failed",
      message:
        proof.provision === "unverified"
          ? FIRST_START_PROVISION_UNVERIFIED
          : FIRST_START_PROVISION_FAILURE,
    },
    firstStartPrerequisiteRefusal: proof,
  });
  return settled ? { outcome: "already_settled" } : { outcome: "lost_lease" };
}

/**
 * Dispatch exactly one armed logical spawn.  Accepted or lost ACKs are both
 * unresolved until AgentSpawned/ActiveAgents supplies matching owner evidence.
 */
export async function handleRuntimeSpawnEffect(
  db: AppDb,
  effect: TaskEffectRow,
  context?: EffectHandlerContext,
): Promise<EffectHandlerResult> {
  let attempt;
  try {
    attempt = runtimeSpawnAttemptFromEffect(effect);
  } catch (error) {
    if (await runtimeEffectExecutionPaused(db, effect)) return pausedRuntimeStartResult(effect);
    throw error;
  }
  if (!attempt.firstStart && (await runtimeEffectExecutionPaused(db, effect)))
    return pausedRuntimeStartResult(effect);
  if (attempt.firstStart) {
    // One read checkout resolves the provision and, for a Resume launch, its original origin.
    const lookup = await withReadConnection(db, (reader) =>
      readFirstStartProvision(reader, effect),
    );
    if (lookup === null)
      return refuseFirstStartPrerequisite(db, effect, attempt, LOST_ORIGINAL_FIRST_START);
    if ("paused" in lookup) return pausedRuntimeStartResult(effect);
    const provision = lookup.provision;
    if (provision && provision.state !== "succeeded") {
      if (provision.state === "dead" || provision.state === "ambiguous")
        return refuseFirstStartPrerequisite(
          db,
          effect,
          attempt,
          provision.lastError ?? "Base branch provisioning failed",
          provision,
        );

      await runEffectSweep(db, {
        kinds: NORMAL_RUNTIME_EFFECT_KINDS,
        effectIds: [provision.id],
        limit: 1,
      });
      const [settled] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, provision.id))
        .limit(1);
      if (settled?.state === "dead" || settled?.state === "ambiguous")
        return refuseFirstStartPrerequisite(
          db,
          effect,
          attempt,
          settled.lastError ?? "Base branch provisioning failed",
          settled,
        );
      if (!settled)
        return refuseFirstStartPrerequisite(
          db,
          effect,
          attempt,
          LOST_ORIGINAL_FIRST_START,
          provision,
        );
      if (settled.state !== "succeeded")
        return {
          outcome: "waiting",
          reason: "Waiting for base branch provisioning",
          provisionWaitUntil:
            settled.state === "pending"
              ? new Date(
                  Math.max(settled.availableAt.getTime(), settled.retryNotBefore?.getTime() ?? 0),
                )
              : null,
        };
    }
  }
  const ready = attempt.firstStart ? await clearLegacyFirstStartProvisionWait(db, effect) : effect;
  if (!ready) return { outcome: "lost_lease" };
  return handleRuntimeStartAttempt(
    db,
    ready,
    attempt,
    context?.recordEffectSnapshot,
    context?.afterRuntimeDispatchMarked,
    context?.now,
    context?.sendWitness,
  );
}

/**
 * A runtime_wake uses the same durable spawn command contract as runtime_spawn:
 * the effect id is its stable logical request id and the persisted generation /
 * incarnation are the only acceptable runtime evidence. Keeping the common
 * handler also gives wakes the same commit-before-dispatch, lost-ACK and
 * session-replacement classification as first/ordinary spawns.
 */
export async function handleRuntimeWakeEffect(
  db: AppDb,
  effect: TaskEffectRow,
  context?: EffectHandlerContext,
): Promise<EffectHandlerResult> {
  let attempt: RuntimeSpawnAttempt;
  try {
    attempt = runtimeWakeAttemptFromEffect(effect);
  } catch (error) {
    return {
      outcome: "compensated",
      error: reportPublicFailure(error, "runtime-spawn"),
    };
  }
  const result = await handleRuntimeStartAttempt(
    db,
    effect,
    attempt,
    context?.recordEffectSnapshot,
    context?.afterRuntimeDispatchMarked,
    context?.now,
    context?.sendWitness,
  );
  if (result.outcome === "compensated") {
    await recordDreamWakeNoSend(db, effect);
  }
  return result;
}

async function lockRuntimeStartDispatchOwners(
  tx: Tx,
  input: {
    effect: TaskEffectRow;
    attempt: RuntimeSpawnAttempt;
    authority: SessionAuthority;
    launch: RuntimeStartLaunch;
    phase: "mark" | "send";
    leaseToken: string;
    now?: Date;
    allowCompatibleSessionAdvance?: boolean;
  },
): Promise<{
  effect: TaskEffectRow;
  autoStartChargedAt?: SQL;
  assertBoundCredentials: () => Promise<void>;
}> {
  return withLockSite("runtime start dispatch owners", async () => {
    await limitLockWaits(tx);
    const [scope] = await tx
      .select({
        projectId: tasks.projectId,
        goalTaskId: tasks.goalTaskId,
        provenance: tasks.integrationProvenance,
        accountId: projects.accountId,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(eq(tasks.id, input.attempt.taskId))
      .limit(1);
    if (!scope) throw new SessionSupersededError("Task disappeared before spawn dispatch");
    const expiries = input.launch.repoExpiries ?? [];
    const requireCurrentLinkedSlug =
      input.launch.requireCurrentLinkedSlug ?? input.attempt.firstStart === true;
    const route = input.attempt.firstStart ? scope.provenance?.forgeStart : undefined;
    const credentials = spawnCredentialAccounts(expiries);
    const credentialAccount = await lockExecutionCredentialCoverage(
      tx,
      scope.accountId,
      credentials,
      async () => {
        await input.authority.assertHeld(tx);
      },
      {
        ...(expiries.length === 1 && expiries[0]?.remote?.witness.anchor.kind === "pat"
          ? { batchSpawnCredentialLocks: true }
          : {}),
        ...(route ? { forgeRoute: true } : {}),
      },
    );
    const verifyRoute = route && (await lockForgeStart(tx, input.attempt.taskId, route));
    if (route && !verifyRoute) throw new ForgeStartDenied();
    if (credentialAccount && !route) admitLockedAccountNotDeleting(tx, credentialAccount);
    else await lockNormalWorkAccounts(tx, { accountIds: [scope.accountId] });
    await assertCoverageFences(tx, input.launch.coverageFences ?? []);
    // assertHeld above retains the authority gate; capacity still gets its own fresh row lock.
    const [runtimeOwner] = await tx
      .select({ runtime: runtimes, dbNow: sql`now()`.mapWith(taskStates.phaseChangedAt) })
      .from(runtimes)
      .where(eq(runtimes.id, input.attempt.runtimeId))
      .for("no key update")
      .limit(1);
    if (!runtimeOwner)
      throw new SessionSupersededError("Runtime disappeared before spawn dispatch");
    const runtime = runtimeOwner.runtime;
    if (
      runtime.activeConnectionId !== input.authority.connectionId ||
      runtime.activeConnectionSeq !== input.authority.activeConnectionSeq
    ) {
      throw new SessionSupersededError("Runtime session changed before spawn dispatch");
    }
    // `markRuntimeIdleIfQuiet` and `markRuntimeQueued` write their status under
    // this same row lock. An asleep row here means the runtime is going down or
    // held by its host: the spawn stays durable demand until it is back.
    if (isRuntimeAsleep(runtime.status)) {
      throw new CommandNotDispatchedError(`Runtime is ${runtime.status} before spawn dispatch`);
    }
    // Membership is retained before project/task owners; the task creator is
    // checked again against the locked task below.
    if (
      !(await lockRuntimeReachabilityForProject(tx, runtime.id, scope.projectId, {
        accountId: scope.accountId,
        lockedRuntime: runtime,
      }))
    )
      throw new SessionSupersededError("Runtime is no longer reachable by the task project");
    // Runtime capacity precedes project readers, including queued project writers.
    await lockNormalWorkProjects(
      tx,
      [
        scope.projectId,
        ...expiries.flatMap(({ remote }) => (remote ? [remote.witness.anchor.projectId] : [])),
      ],
      "share",
      { retainIdentity: true },
    );
    if (input.launch.gitRepoOwner && !hasBoundMainCredential(expiries))
      throw new SessionSupersededError("Spawn repository requires bound credential evidence");
    const legacyLinked = (input.launch.linkedRepoOwners ?? []).filter(
      (repo) => !isBoundLinkedCredential(expiries, repo),
    );
    if (legacyLinked.length)
      throw new SessionSupersededError(
        "Linked spawn repository requires bound credential evidence",
      );
    if (input.attempt.goalStartWitness !== undefined) {
      await assertLockedGoalStartWitness(tx, scope, input.attempt.goalStartWitness);
    }
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, input.attempt.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, input.attempt.taskId))
      .for("update")
      .limit(1);
    if (task === undefined || state === undefined || task.errorArchivedAt !== null) {
      throw new SessionSupersededError("Task no longer permits spawn dispatch");
    }
    if (task.projectId !== scope.projectId || task.goalTaskId !== scope.goalTaskId) {
      throw new SessionSupersededError("Task placement changed while acquiring spawn owners");
    }
    if (input.attempt.launch && (state.phase === "closed" || state.outcome !== null)) {
      throw new FirstStartSpawnOwnerStaleError("task_outcome");
    }
    if (
      !(await lockRuntimeEligibilityForTask(
        tx,
        input.attempt.runtimeId,
        { ...task, accountId: normalWorkProjectAccount(tx, task.projectId) },
        runtime,
      ))
    ) {
      throw new SessionSupersededError(
        "Runtime placement denied: a dedicated runtime must be assigned to the task creator",
      );
    }
    const [agent] = await tx
      .select({ ...getColumns(agents), managerAuthority: agentManagerAuthoritySql(agents.id) })
      .from(agents)
      .where(
        and(
          eq(agents.id, input.attempt.agentId),
          eq(agents.taskId, input.attempt.taskId),
          eq(agents.runtimeId, input.attempt.runtimeId),
          eq(agents.executionGeneration, input.attempt.executionGeneration),
          eq(agents.turnIncarnationId, input.attempt.spawnIncarnationId),
          sql`${agents.pid} IS NULL`,
        ),
      )
      .for("update")
      .limit(1);
    if (agent === undefined)
      throw new SessionSupersededError("Spawn owner changed before dispatch");
    assertParkedSpawn(agent, expiries);
    await assertParkDispatch(
      tx,
      task,
      agent.id,
      agent.wireName,
      expiries.find((e) => e.legacyPark)?.legacyPark,
      input.attempt.codeTargetLaunch ?? input.attempt.launch?.codeTargetLaunch,
      input.phase,
    );
    if (input.launch.gitRepoOwner)
      assertSpawnGitExecution(input.launch.gitRepoOwner, agent.executionRepo);
    if (input.attempt.restartBudget !== "manual_reset" && isSpawnFailureFence(agent.errorType))
      throw new RuntimeSpawnFencedError();
    if (await readTaskExecutionPaused(tx, { taskId: agent.taskId, agentId: agent.id }))
      throw new TaskExecutionPausedBeforeDispatchError();
    if (agent.managerAuthority !== (input.launch.fingerprint.audience === "manager"))
      throw new SessionSupersededError("Manager authority changed before spawn dispatch");
    const [currentEffect] = await tx
      .select({
        ...getColumns(taskEffects),
        rolloverId: activeConversationBranchRolloverIdSql(taskEffects.taskId),
        ...(input.phase === "mark"
          ? {
              removalClear: noAgentDataRemovalSql(input.attempt.runtimeId, sql`${agent.id}`),
            }
          : {}),
      })
      .from(taskEffects)
      .where(eq(taskEffects.id, input.effect.id))
      .for("update");
    if (!currentEffect) throw new RuntimeSpawnLeaseLostError();
    if (currentEffect.effectKind === "runtime_wake") wakePayloadSchema.parse(currentEffect.payload);
    else payloadSchema.parse(currentEffect.payload);
    if (task.codeTarget && agent.wireName === "coordinator") {
      const frozen = input.attempt.codeTargetLaunch ?? input.attempt.launch?.codeTargetLaunch;
      if (!frozen) throw new Error("Code target launch owner is missing");

      await assertCodeTargetExecutionBinding(tx, task, agent.executionRepo, frozen);
    }
    const rolloverId = currentEffect.rolloverId;
    if (
      rolloverId &&
      input.attempt.originKey !==
        `conversation_rollover_spawn:${rolloverId}:${input.attempt.agentId}`
    ) {
      throw new CommandNotDispatchedError("Spawn waits for conversation branch rollover");
    }
    if (agent.stopReason?.startsWith("manual_replacement:")) {
      throw new CommandNotDispatchedError("Spawn waits for its manual replacement stop");
    }
    if (isRetiredAgent(agent)) {
      throw new RuntimeSpawnOwnerRetiredError();
    }
    if (
      agent.sessionId !== (input.launch.sessionId ?? null) ||
      agent.sessionProvisional !== input.launch.sessionProvisional
    ) {
      if (isCompatibleAgentLaunchSessionAdvance(input.launch, agent)) {
        if (!input.allowCompatibleSessionAdvance) {
          throw new AgentLaunchSessionSnapshotChangedError();
        }
      } else {
        throw new SessionSupersededError("Prepared session changed before dispatch");
      }
    }
    const firstStartOwners =
      input.attempt.firstStart === true && !readFirstStartRecovery(currentEffect.payload)
        ? await readLockedFirstStartSpawnOwners(tx, {
            effect: input.effect,
            taskId: input.attempt.taskId,
          })
        : undefined;
    const resumeOwner = firstStartOwners
      ? firstStartOwners.resume
      : await readTaskResumeBoundLaunch(tx, input.effect);
    // The launching Resume owner fences the first-start successor.
    if (firstStartOwners && !resumeOwner) {
      const failure = validateFirstStartRuntimeSpawnOwner(input.effect, {
        task,
        state,
        origin: firstStartOwners.origin ?? undefined,
      });
      if (failure !== null) throw new FirstStartSpawnOwnerStaleError(failure.field);
    } else {
      const ownerFence = await recheckEffectExecution(
        tx,
        input.effect,
        undefined,
        resumeOwner !== null,
      );
      if (ownerFence.outcome === "rejected") {
        throw new FirstStartSpawnOwnerStaleError(ownerFence.field);
      }
    }
    if (currentEffect.state !== "leased" || currentEffect.leaseToken !== input.leaseToken)
      throw new RuntimeSpawnLeaseLostError();
    // The mark pass can reset launch flags and restart counters. Its effect read
    // follows the agent lock; the socket pass needs its own fresh removal check.
    if (input.phase === "send" || currentEffect.removalClear === false)
      await assertAgentDataRemovalCleared(tx, input.attempt.runtimeId, agent.id);
    const assertBoundCredentials = async () => {
      await assertSpawnRepositoryCredentials(
        tx,
        task,
        agent.executionRepo,
        expiries,
        input.launch.linkedRepoOwners,
        requireCurrentLinkedSlug,
      );
      if (
        input.attempt.firstStart &&
        (route || task.integrationProvenance?.forgeStart) &&
        !verifyRoute?.(task)
      )
        throw new ForgeStartDenied();
      await checkRetainedAccess(
        tx,
        credentials.map((c) => c.anchor),
      );
    };
    const committedLaunch = input.attempt.effectiveLaunch;
    if (committedLaunch !== undefined) {
      if (committedLaunch.runtimeId !== runtime.id)
        throw new FirstStartSpawnOwnerStaleError("runtime_id");
      if (!supportsEffectiveFirstStartLaunch(committedLaunch, runtime.availableAdapters))
        throw new FirstStartCatalogUnsupportedError();
    }
    await admitRuntimeLiveTransitions(tx, {
      runtimeSpawnAdmissionEffectId: input.effect.id,
      runtime,
      dbNow: runtimeOwner.dbNow,
      candidates: [
        {
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
          taskId: agent.taskId,
          wireName: agent.wireName,
          runtimeId: agent.runtimeId,
          state: agent.state,
          nextRuntimeId: input.attempt.runtimeId,
          nextState: "working",
        },
      ],
      capacity: resumeOwner
        ? {
            kind: "task_resume_reservation",
            resumeOwnerId: resumeOwner.id,
            launchEffectId: input.effect.id,
          }
        : { kind: "unreserved" },
    });
    // Both changes target the same locked incarnation and roll back together.
    // A fresh incarnation consumes shutdown and crash-continuation flags.
    const resetFlags = { shutdownRequestedAt: null, resumeNudgePending: false };
    const charge =
      input.attempt.restartBudget === "charge" && currentEffect.autoStartChargedAt === null;
    if (!charge && (agent.shutdownRequestedAt !== null || agent.resumeNudgePending))
      await tx
        .update(agents)
        .set(resetFlags)
        .where(
          and(
            eq(agents.id, agent.id),
            eq(agents.runtimeId, input.attempt.runtimeId),
            eq(agents.executionGeneration, input.attempt.executionGeneration),
            eq(agents.turnIncarnationId, input.attempt.spawnIncarnationId),
          ),
        );
    if (input.attempt.restartBudget === "charge") {
      // Both fences check the locked record: a human reset between the marker
      // and the socket write clears the debit for this attempt.
      if (currentEffect.autoStartChargedAt !== null)
        return { effect: currentEffect, assertBoundCredentials };
      const clock = input.now ? sql`${input.now}::timestamptz` : dbNow();
      const [charged] = await tx
        .update(agents)
        .set({
          ...resetFlags,
          autoStartCount: sql`${agents.autoStartCount} + 1`,
        })
        .where(
          and(
            eq(agents.id, agent.id),
            eq(agents.runtimeId, input.attempt.runtimeId),
            eq(agents.executionGeneration, input.attempt.executionGeneration),
            eq(agents.turnIncarnationId, input.attempt.spawnIncarnationId),
            sql`${agents.pid} IS NULL`,
            sql`${agents.autoStartCount} < ${AUTO_START_MAX}`,
          ),
        )
        .returning({ id: agents.id });
      if (charged === undefined) throw new RuntimeSpawnBudgetExhaustedError(agent.autoStartCount);
      if (input.phase === "mark")
        return { effect: currentEffect, autoStartChargedAt: clock, assertBoundCredentials };
      // The final fence is already marked; persist any debit after a reset before sending.
      await tx
        .update(taskEffects)
        .set({
          autoStartChargedAt: clock,
        })
        .where(eq(taskEffects.id, input.effect.id));
    } else if (input.phase === "mark" && input.attempt.restartBudget === "manual_reset") {
      await tx
        .update(agents)
        .set({ restartAttempts: 0, autoStartCount: 0 })
        .where(eq(agents.id, agent.id));
      await clearAutoStartCharges(tx, agent);
    }
    return { effect: currentEffect, assertBoundCredentials };
  });
}

async function assertExactBoundWitness(
  tx: Tx,
  {
    attempt,
    effect,
    launch,
  }: { attempt: RuntimeSpawnAttempt; effect: TaskEffectRow; launch: RuntimeStartLaunch },
) {
  if (!launch.repoExpiries?.some(({ remote }) => remote !== undefined)) return;
  const [original] = await tx
    .select({ commandId: spawnCredentialWitnesses.commandId })
    .from(spawnCredentialWitnesses)
    .where(
      and(
        eq(spawnCredentialWitnesses.commandId, attempt.commandId),
        eq(
          spawnCredentialWitnesses.rootCommandId,
          attempt.credentialReissueRoot ?? attempt.commandId,
        ),
        eq(spawnCredentialWitnesses.reissued, attempt.credentialReissueRoot !== undefined),
        eq(spawnCredentialWitnesses.kind, effect.effectKind === "runtime_wake" ? "wake" : "start"),
        eq(spawnCredentialWitnesses.effectId, attempt.effectId),
        eq(spawnCredentialWitnesses.taskId, attempt.taskId),
        eq(spawnCredentialWitnesses.agentId, attempt.agentId),
        eq(spawnCredentialWitnesses.runtimeId, attempt.runtimeId),
        eq(spawnCredentialWitnesses.generation, attempt.executionGeneration),
        eq(spawnCredentialWitnesses.incarnation, attempt.spawnIncarnationId),
        sql`${spawnCredentialWitnesses.repoExpiries} = ${JSON.stringify(durableExpiries(launch.repoExpiries))}::jsonb`,
      ),
    )
    .for("share");
  if (!original)
    throw new SessionSupersededError("Spawn credential witness changed for this command");
}

async function dispatchRuntimeStartFenced(
  db: AppDb,
  input: {
    effect: TaskEffectRow;
    attempt: RuntimeSpawnAttempt;
    leaseToken: string;
    authority: SessionAuthority;
    launch: RuntimeStartLaunch;
    allowCompatibleSessionAdvance?: boolean;
    now?: Date;
  },
  dispatch: () => void,
  onMarked: (effect: TaskEffectRow) => void,
  afterMarked?: (effect: TaskEffectRow) => Promise<void>,
  witness: SendWitness = createSendWitness(),
): Promise<TaskEffectRow> {
  return withUnsentDispatchContention(
    "runtime start fence",
    async (send) => {
      const marked = await db.transaction(async (tx) => {
        const lock = await lockRuntimeStartDispatchOwners(tx, {
          ...input,
          phase: "mark",
        });
        const [insertedWitness] = await tx
          .insert(spawnCredentialWitnesses)
          .values({
            commandId: input.attempt.commandId,
            rootCommandId: input.attempt.credentialReissueRoot ?? input.attempt.commandId,
            effectId: input.effect.id,
            taskId: input.attempt.taskId,
            agentId: input.attempt.agentId,
            runtimeId: input.attempt.runtimeId,
            generation: input.attempt.executionGeneration,
            incarnation: input.attempt.spawnIncarnationId,
            kind: input.effect.effectKind === "runtime_wake" ? "wake" : "start",
            repoExpiries: durableExpiries(input.launch.repoExpiries ?? []),
            reissued: input.attempt.credentialReissueRoot !== undefined,
          })
          .onConflictDoNothing()
          .returning();
        if (insertedWitness?.effectId !== input.attempt.effectId)
          await assertExactBoundWitness(tx, input);
        if (
          (
            await lockActiveEffectLeaseForCommit(
              tx,
              {
                id: input.effect.id,
                leaseToken: input.leaseToken,
              },
              lock.effect,
            )
          ).outcome !== "applied"
        )
          throw new RuntimeSpawnLeaseLostError();
        await lock.assertBoundCredentials();
        const mutation = await markDispatched(
          tx,
          { id: input.effect.id, leaseToken: input.leaseToken },
          {
            runtimeId: input.authority.runtimeId,
            connectionSeq: input.authority.activeConnectionSeq,
          },
          lock.autoStartChargedAt,
        );
        if (mutation.outcome === "lost_lease") throw new RuntimeSpawnLeaseLostError();
        if (lock.effect.capacityWaitingSince !== null)
          await declareTaskEntitySources(tx, mutation.effect.taskId, ["task_effects.start_owner"]);
        return mutation.effect;
      });
      onMarked(marked);
      await afterMarked?.(marked);

      for (;;) {
        try {
          await db.transaction(async (tx) => {
            const lock = await lockRuntimeStartDispatchOwners(tx, {
              ...input,
              effect: marked,
              phase: "send",
            });
            if (
              (
                await lockEffectLeaseForSend(
                  tx,
                  {
                    id: marked.id,
                    leaseToken: input.leaseToken,
                    attemptState: "dispatched",
                  },
                  { heldEffect: lock.effect },
                )
              ).outcome !== "applied"
            )
              throw new RuntimeSpawnLeaseLostError();
            await assertExactBoundWitness(tx, input);
            await lock.assertBoundCredentials();
            send?.();
          });
          break;
        } catch (error) {
          if (
            typeof error !== "object" ||
            error === null ||
            !isAgentLaunchSessionSnapshotChangedError(error)
          ) {
            throw error;
          }
          input.allowCompatibleSessionAdvance = true;
        }
      }
      return marked;
    },
    dispatch,
    witness,
  );
}

const runtimeStartLaunchSchema = z.object({
  initialPrompt: z.string(),
  sessionId: z.string().optional(),
  sessionProvisional: z.boolean(),
  fingerprint: agentPromptSnapshotFingerprintSchema,
  coverageFences: spawnCoverageSchema.optional(),
  gitRepoOwner: spawnRepoOwnerSchema.optional(),
  linkedRepoOwners: z.array(spawnRepoOwnerSchema).max(64).optional(),
  requireCurrentLinkedSlug: z.boolean().optional(),
  repoExpiries: spawnRepoExpiriesSchema.optional(),
});
type RuntimeStartLaunch = Pick<
  PreparedAgentLaunch,
  | "initialPrompt"
  | "sessionId"
  | "sessionProvisional"
  | "fingerprint"
  | "coverageFences"
  | "gitRepoOwner"
  | "linkedRepoOwners"
  | "requireCurrentLinkedSlug"
  | "repoExpiries"
>;
const runtimeStartPlacementPolicy = defineDispatchPolicy(
  "runtime-start-placement",
  z.object({ runtimeId: z.string(), taskId: z.string() }),
  async ({ db }, args) => {
    if (!(await isRuntimeEligibleForTask(db, args.runtimeId, args.taskId)))
      throw new SessionSupersededError(
        "Runtime placement denied: a dedicated runtime must be assigned to the task creator",
      );
  },
);
const runtimeStartPolicy = defineDispatchPolicy(
  "runtime-start",
  effectDispatchWitnessSchema.extend({
    launch: runtimeStartLaunchSchema,
    now: z.date().optional(),
  }),
  async ({ db, authority }, args, dispatch) => {
    if (!dispatch) return;
    return withUnsentDispatchContention(
      "runtime start policy",
      async (dispatch) => {
        if (!dispatch) return;
        const effect = await loadDispatchEffect(db, args);
        const attempt =
          effect.effectKind === "runtime_wake"
            ? runtimeWakeAttemptFromEffect(effect)
            : runtimeSpawnAttemptFromEffect(effect);
        await dispatchRuntimeStartFenced(
          db,
          {
            effect,
            attempt,
            leaseToken: args.leaseToken,
            authority,
            launch: { ...args.launch, sessionId: args.launch.sessionId },
            now: args.now,
          },
          dispatch,
          () => {
            /* The caller reloads committed dispatch evidence. */
          },
        );
      },
      dispatch,
    );
  },
);
registerRuntimePolicyError(
  "FirstStartCatalogUnsupportedError",
  FirstStartCatalogUnsupportedError.prototype,
);
registerRuntimePolicyError("AccountDeletionStartedError", AccountDeletionStartedError.prototype);
registerRuntimePolicyError("ProjectDeletionStartedError", ProjectDeletionStartedError.prototype);
registerRuntimePolicyError("RuntimeSpawnLeaseLostError", RuntimeSpawnLeaseLostError.prototype);
registerRuntimePolicyError("RuntimeSpawnFencedError", RuntimeSpawnFencedError.prototype);
registerRuntimePolicyError(
  "RuntimeSpawnOwnerRetiredError",
  RuntimeSpawnOwnerRetiredError.prototype,
);
registerRuntimePolicyError(
  "FirstStartSpawnOwnerStaleError",
  FirstStartSpawnOwnerStaleError.prototype,
);
registerRuntimePolicyError(
  "RuntimeSpawnBudgetExhaustedError",
  RuntimeSpawnBudgetExhaustedError.prototype,
);
registerRuntimePolicyError(
  "RuntimeCapacityExhaustedError",
  RuntimeCapacityExhaustedError.prototype,
);
registerRuntimePolicyError(
  "AgentLaunchSessionSnapshotChangedError",
  AgentLaunchSessionSnapshotChangedError.prototype,
);

/**
 * No-send refusal (deletion, or a retire that outran the spawn) is terminal
 * cleanup, never new recovery demand.
 * The original caller lease owns cleanup; a post-dispatch reload cannot transfer it.
 */
async function settleRefusedRuntimeStart(
  db: AppDb,
  effect: TaskEffectRow,
  attempt: RuntimeSpawnAttempt,
  error: string,
  /**
   * A refusal that waits for the user: the agent is fenced with `marker` in the
   * same transaction that holds the exact lease and kills the effect.
   * Typed no-send evidence identifies the exact recovery path for Manual Start.
   */
  refusal?: {
    marker: SpawnFailureMarker;
    parked?: true;
    catalogRefusedBeforeSend?: true;
    removalRefusedBeforeSend?: true;
    firstStartPrerequisiteRefusal?: FirstStartPrerequisiteRefusal;
  },
): Promise<boolean | "prepared" | "uncertain"> {
  if (!effect.leaseToken) return false;
  const leaseToken = effect.leaseToken;
  const boundary = productionTaskEntityMutationBoundary(db);
  let markerEvent: Awaited<ReturnType<typeof insertSpawnFailureMarkerEvent>>;
  const settled = await boundary.settle(
    db.transaction(async (tx) => {
      await lockRuntimeCapacity(tx, attempt.runtimeId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, attempt.taskId))
        .for(TASK_ROW_LOCK);
      if (!task) return { value: false, installs: [] };
      return boundary.mutateInTransaction<boolean | "prepared" | "uncertain">(
        tx,
        attempt.taskId,
        async (ownerTx) => {
          await ownerTx
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, attempt.taskId))
            .for("update");
          const [agent] = await ownerTx
            .select()
            .from(agents)
            .where(and(eq(agents.id, attempt.agentId), eq(agents.taskId, attempt.taskId)))
            .for("update");
          const locked = await lockActiveEffectLeaseForCommit(ownerTx, {
            id: effect.id,
            leaseToken,
          });
          if (
            locked.outcome !== "applied" ||
            locked.effect.taskId !== attempt.taskId ||
            locked.effect.runtimeId !== attempt.runtimeId ||
            locked.effect.agentId !== String(attempt.agentId) ||
            locked.effect.executionGeneration !== attempt.executionGeneration ||
            locked.effect.spawnIncarnationId !== attempt.spawnIncarnationId ||
            locked.effect.effectKind !== effect.effectKind ||
            locked.effect.originKey !== effect.originKey ||
            locked.effect.originCycle !== effect.originCycle ||
            JSON.stringify(locked.effect.payload) !== JSON.stringify(effect.payload)
          ) {
            return { value: false, sources: [] };
          }
          const exactUnsent =
            agent?.runtimeId === attempt.runtimeId &&
            agent.executionGeneration === attempt.executionGeneration &&
            agent.turnIncarnationId === attempt.spawnIncarnationId &&
            agent.pid === null &&
            agent.runtimeSpawnAcceptedIncarnationId !== attempt.spawnIncarnationId;
          if (
            refusal?.firstStartPrerequisiteRefusal &&
            (!exactUnsent ||
              locked.effect.dispatchedAt !== null ||
              locked.effect.dispatchConnectionSeq !== null ||
              locked.effect.dispatchInstanceId !== null ||
              locked.effect.attemptState === "dispatched")
          )
            return { value: false, sources: [] };
          if (refusal?.parked) {
            if (!exactUnsent || isRetiredAgent(agent)) return { value: false, sources: [] };
            const result = await preparePendingPark(
              ownerTx,
              task,
              agent,
              locked.effect,
              attempt.commandId,
              attempt.codeTargetLaunch ?? attempt.launch?.codeTargetLaunch,
            );
            if (result !== "missing")
              return {
                value: result === "lost" ? false : result,
                sources: result === "prepared" ? ["agents"] : [],
              };
          }
          let marker = refusal?.marker ?? null;
          let reason = error;
          if (refusal?.removalRefusedBeforeSend) {
            const decision = await agentDataLaunchDecision(
              ownerTx,
              attempt.runtimeId,
              attempt.agentId,
            );
            if (decision.kind !== "failed") {
              const deferred = await deferEffectForRuntime(ownerTx, {
                effect: locked.effect,
                leaseToken,
                refundAttempt: true,
                parkUnsent: false,
                waitUntil: decision.kind === "wait" ? decision.until : undefined,
              });
              return {
                value: deferred.outcome === "applied" ? "prepared" : false,
                sources: ["task_effects.start_owner"],
              };
            }
            reason = decision.error;
            marker = { errorType: "spawn_failed", message: reason };
          }
          if (exactUnsent && (!marker || !isRetiredAgent(agent))) {
            await ownerTx
              .update(agents)
              .set({
                state: marker ? "errored" : "unknown",
                runningSince: null,
                stoppedAt: dbNow(),
                ...(marker ? spawnFailureMarkerFields(marker) : {}),
                ...(refusal?.removalRefusedBeforeSend
                  ? { lastErrorProviderCode: AGENT_DATA_REMOVAL_FAILURE_CODE }
                  : {}),
                ...(marker && locked.effect.autoStartChargedAt !== null
                  ? { autoStartCount: sql`greatest(0, ${agents.autoStartCount} - 1)` }
                  : {}),
                ...endedSpawnReservationValues(attempt.spawnIncarnationId),
              })
              .where(eq(agents.id, attempt.agentId));
            if (marker) {
              await ownerTx
                .update(taskEffects)
                .set({
                  autoStartChargedAt: null,
                  ...(refusal?.removalRefusedBeforeSend
                    ? {
                        attempts: sql`greatest(0, ${taskEffects.attempts} - 1)`,
                        attemptState: "claimed" as const,
                        dispatchedAt: null,
                        dispatchConnectionSeq: null,
                        dispatchInstanceId: null,
                      }
                    : {}),
                  ...(attempt.firstStart === true && refusal?.catalogRefusedBeforeSend
                    ? { result: { catalogRefusedBeforeSend: true } }
                    : refusal?.firstStartPrerequisiteRefusal
                      ? {
                          result: {
                            firstStartPrerequisiteRefusal: refusal.firstStartPrerequisiteRefusal,
                          },
                        }
                      : {}),
                })
                .where(eq(taskEffects.id, locked.effect.id));
              markerEvent = await insertSpawnFailureMarkerEvent(ownerTx, agent, marker);
            }
          }
          // A newer/live reservation is not evidence that this older incarnation consumed its inputs.
          if (
            (!refusal?.parked || (agent && hasUnverifiedRemovedCheckout(agent))) &&
            (exactUnsent || agent?.turnIncarnationId !== attempt.spawnIncarnationId)
          ) {
            await unclaimPendingInputsForIncarnation(
              ownerTx,
              attempt.agentId,
              attempt.spawnIncarnationId,
            );
          }
          const killed = await killEffect(ownerTx, { id: effect.id, leaseToken }, reason);
          if (killed.outcome !== "applied") throw new RuntimeSpawnLeaseLostError();
          if (refusal) await requestRuntimeSlotWake(ownerTx, attempt.runtimeId);
          return { value: true, sources: ["agents", "task_effects", "pending_agent_inputs"] };
        },
      );
    }),
    [attempt.taskId],
  );
  if (markerEvent) await publishInsertedTaskEvent(db, markerEvent);
  return settled;
}

async function settleRemovalBlockedStart(
  db: AppDb,
  effect: TaskEffectRow,
  attempt: RuntimeSpawnAttempt,
  now?: Date,
  recheckAfterRefusal = false,
): Promise<EffectHandlerResult | undefined> {
  const leaseToken = effect.leaseToken;
  if (!leaseToken) return { outcome: "lost_lease" };
  const boundary = productionTaskEntityMutationBoundary(db);
  const blocked = await boundary.settle(
    db.transaction(async (tx) => {
      await lockRuntimeCapacity(tx, attempt.runtimeId);
      return boundary.mutateInTransaction<
        | Exclude<Awaited<ReturnType<typeof agentDataLaunchDecision>>, { kind: "wait" }>
        | { kind: "stale"; error: FirstStartSpawnOwnerStaleError }
        | { kind: "deferred"; applied: boolean }
      >(tx, attempt.taskId, async (ownerTx) => {
        await ownerTx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, attempt.agentId))
          .for("update");
        const owner = await recheckEffectExecution(ownerTx, effect);
        if (owner.outcome === "rejected")
          return {
            value: { kind: "stale", error: new FirstStartSpawnOwnerStaleError(owner.field) },
            sources: [],
          };
        const decision = await agentDataLaunchDecision(ownerTx, attempt.runtimeId, attempt.agentId);
        if (decision.kind === "failed" || (decision.kind === "clear" && !recheckAfterRefusal))
          return { value: decision, sources: [] };
        // Keep the agent lock through deferral so removal completion cannot miss this waiter.
        const deferred = await deferEffectForRuntime(ownerTx, {
          effect,
          leaseToken,
          now,
          refundAttempt: true,
          parkUnsent: false,
          waitUntil: decision.kind === "wait" ? decision.until : undefined,
        });
        return {
          value: { kind: "deferred" as const, applied: deferred.outcome === "applied" },
          sources: ["task_effects.start_owner"],
        };
      });
    }),
    [attempt.taskId],
  );
  if (blocked.kind === "clear") return;
  if (blocked.kind === "stale")
    return settleStaleRuntimeStart(db, effect, attempt, leaseToken, blocked.error);
  if (blocked.kind === "deferred")
    return { outcome: blocked.applied ? "wait_deferred" : "lost_lease" };
  const settled = await settleRefusedRuntimeStart(db, effect, attempt, blocked.error, {
    marker: { errorType: "spawn_failed", message: blocked.error },
    removalRefusedBeforeSend: true,
  });
  return {
    outcome: settled === "prepared" ? "wait_deferred" : settled ? "already_settled" : "lost_lease",
  };
}

async function settleStaleRuntimeStart(
  db: AppDb,
  effect: TaskEffectRow,
  attempt: RuntimeSpawnAttempt,
  leaseToken: string,
  error: FirstStartSpawnOwnerStaleError,
): Promise<EffectHandlerResult> {
  if (attempt.firstStart !== true) return { outcome: "compensated", error: error.message };
  const finalized = await settleRejectedFirstStart(db, {
    effect,
    leaseToken,
    error: error.message,
  });
  return finalized === "settled" ? { outcome: "settled" } : { outcome: "lost_lease" };
}

async function handleRuntimeStartAttempt(
  db: AppDb,
  effect: TaskEffectRow,
  attempt: RuntimeSpawnAttempt,
  recordEffectSnapshot?: (effect: TaskEffectRow) => void,
  afterRuntimeDispatchMarked?: (effect: TaskEffectRow) => Promise<void>,
  now?: Date,
  witness: SendWitness = createSendWitness(),
): Promise<EffectHandlerResult> {
  try {
    let settlementEffect = effect;
    const projectPause =
      effect.taskId === attempt.taskId && effect.agentId === String(attempt.agentId);
    const [preflight] = await db
      .select({
        task: tasks,
        accountId: projects.accountId,
        connected: runtimeConnectedSql(now),
        eligible: runtimeTaskEligibilitySql(),
        removalClear: noAgentDataRemovalSql(attempt.runtimeId, sql`${attempt.agentId}`),
        ...(projectPause
          ? {
              unpaused: taskExecutionUnpausedSql({
                taskId: sql`${attempt.taskId}`,
                agentId: sql`${attempt.agentId}`,
              }),
            }
          : {}),
        processEvidence: {
          id: agents.id,
          pid: agents.pid,
          state: agents.state,
          errorType: agents.errorType,
          executionRepo: agents.executionRepo,
          worktreePath: agents.worktreePath,
        },
      })
      .from(runtimes)
      .leftJoin(tasks, eq(tasks.id, attempt.taskId))
      .leftJoin(projects, eq(projects.id, tasks.projectId))
      .leftJoin(
        agents,
        and(
          eq(agents.id, attempt.agentId),
          eq(agents.taskId, attempt.taskId),
          eq(agents.runtimeId, attempt.runtimeId),
          eq(agents.executionGeneration, attempt.executionGeneration),
          eq(agents.turnIncarnationId, attempt.spawnIncarnationId),
        ),
      )
      .where(eq(runtimes.id, attempt.runtimeId))
      .limit(1);
    const processEvidence = preflight?.processEvidence;
    if (processEvidence?.pid != null) {
      const settled = await settleExactRuntimeSpawnEffectFromEvidence(db, effect.id, {
        runtimeId: attempt.runtimeId,
        agentId: attempt.agentId,
        executionGeneration: attempt.executionGeneration,
        spawnIncarnationId: attempt.spawnIncarnationId,
      });
      return settled ? { outcome: "already_settled" } : { outcome: "lost_lease" };
    }
    if (
      preflight?.unpaused === false ||
      (preflight?.unpaused === undefined && (await runtimeEffectExecutionPaused(db, effect)))
    )
      return pausedRuntimeStartResult(effect);
    if (preflight?.removalClear === false) {
      const blocked = await settleRemovalBlockedStart(db, effect, attempt, now);
      if (blocked) return blocked;
    }
    const resolvePreparationRefusal = async (
      db: AppDb,
    ): Promise<EffectHandlerResult | undefined> => {
      if (attempt.codeTargetLaunch?.mode === "adopt") {
        const [push] = await db
          .select({ id: gitPushRequests.id })
          .from(gitPushRequests)
          .where(
            and(
              eq(gitPushRequests.taskId, attempt.taskId),
              inArray(gitPushRequests.state, ["dispatching", "awaiting_result", "running"]),
            ),
          )
          .limit(1);
        if (push)
          return {
            outcome: "waiting",
            reason: "Code target reopen waits for a push already in progress",
          };
      }
      if (!preflight?.connected) {
        return {
          outcome: "waiting",
          reason: `Runtime offline before spawn dispatch: ${attempt.runtimeId}`,
        };
      }
      const task =
        preflight.task === null
          ? undefined
          : { ...preflight.task, accountId: preflight.accountId ?? undefined };
      if (attempt.goalStartWitness !== undefined) {
        if (task === undefined) {
          return {
            outcome: "compensated",
            error: "First-start task owner is missing",
          };
        }
        try {
          const current = await resolveGoalStartWitness(db, task);
          if (JSON.stringify(current) !== JSON.stringify(attempt.goalStartWitness)) {
            return {
              outcome: "compensated",
              error: "Goal child owner changed before spawn dispatch",
            };
          }
        } catch {
          return {
            outcome: "compensated",
            error: "Goal child owner is no longer authorized",
          };
        }
      }
      if (task === undefined || !preflight.eligible) {
        if (attempt.recoveryRequestId !== undefined) {
          return {
            outcome: "compensated",
            error:
              task === undefined
                ? "Recovery task disappeared before spawn dispatch"
                : "Recovery runtime is no longer reachable by the task project",
          };
        }
        return {
          outcome: "retryable",
          error:
            "Runtime placement denied: a dedicated runtime must be assigned to the task creator",
        };
      }
      return undefined;
    };
    const preparationRefusal =
      attempt.codeTargetLaunch?.mode === "adopt" ||
      (attempt.goalStartWitness !== undefined && preflight?.task?.goalTaskId != null)
        ? await withReadConnection(db, resolvePreparationRefusal)
        : await resolvePreparationRefusal(db);
    if (preparationRefusal) return preparationRefusal;
    const checkoutRemoved =
      processEvidence != null && hasUnverifiedRemovedCheckout(processEvidence);
    if (
      checkoutRemoved ||
      (processEvidence?.worktreePath && unverifiedWritableCheckout(processEvidence.executionRepo))
    ) {
      const message = checkoutRemoved
        ? REMOVED_CHECKOUT_UNVERIFIED
        : "Parked checkout cannot start: its original repository or execution could not be verified";
      const result = await settleRefusedRuntimeStart(db, effect, attempt, message, {
        parked: true,
        marker: { errorType: "spawn_failed", message },
      });
      if (result === "uncertain")
        return { outcome: "waiting", reason: "Waiting for exact parked execution receipt" };
      if (result !== "prepared")
        return result ? { outcome: "already_settled" } : { outcome: "lost_lease" };
    }
    let authority;
    try {
      authority = authorityForRuntime(attempt.runtimeId);
    } catch (error) {
      return {
        outcome: "retryable",
        error: reportPublicFailure(error, "runtime-spawn"),
      };
    }
    if (!authority) {
      return {
        outcome: "waiting",
        reason: `Runtime not connected before spawn dispatch: ${attempt.runtimeId}`,
      };
    }

    if (
      attempt.recoveryRequestId !== undefined &&
      processEvidence?.pid === null &&
      processEvidence.state !== "unknown" &&
      processEvidence.state !== "errored"
    ) {
      const reverted = await parkUnsentSpawnExecutionGeneration(
        db,
        {
          agentId: attempt.agentId,
          generation: attempt.executionGeneration,
          runtimeId: attempt.runtimeId,
          spawnIncarnationId: attempt.spawnIncarnationId,
        },
        authority,
      );
      if (!reverted) return { outcome: "lost_lease" };
    }

    if (effect.leaseToken === null) {
      return { outcome: "lost_lease" };
    }
    const leaseToken = effect.leaseToken;

    try {
      let sessionReprepare = false;
      let prepared: RuntimeStartLaunch | undefined;
      for (;;) {
        try {
          const dispatchOptions: NonNullable<Parameters<typeof respawnAgent>[2]> = {
            authority,
            spawnAttempt: attempt,
            spawnAttemptLeaseToken: leaseToken,
            codeTargetLaunch: attempt.codeTargetLaunch ?? attempt.launch?.codeTargetLaunch,
            now,
            ...(attempt.restartBudget === "manual_reset" ? { manual: true } : {}),
            ...(attempt.recoveryRequestId === undefined || sessionReprepare
              ? {}
              : { expectedStates: ["unknown", "errored"] as const }),
            ...(attempt.autoResumeOnQuota === undefined
              ? {}
              : { autoResumeOnQuota: attempt.autoResumeOnQuota }),
            ...(attempt.firstStart === undefined ? {} : { firstStart: attempt.firstStart }),
            ...(attempt.firstStartLinkedRepos === undefined
              ? {}
              : {
                  firstStartLinkedRepos: attempt.firstStartLinkedRepos.map((repo) => ({
                    ...repo,
                    expiresAt: repo.expiresAt ? new Date(repo.expiresAt) : null,
                  })),
                }),
            ...(attempt.freshBranch === undefined ? {} : { freshBranch: attempt.freshBranch }),
            ...(attempt.firstStartParentBranch === undefined
              ? {}
              : { firstStartParentBranch: attempt.firstStartParentBranch }),
            ...(attempt.firstStartExpectedParentSha === undefined
              ? {}
              : { firstStartExpectedParentSha: attempt.firstStartExpectedParentSha }),
            beforeSpawnDispatch: runtimeStartPlacementPolicy.before(
              { db, authority },
              { runtimeId: attempt.runtimeId, taskId: attempt.taskId },
            ),
            spawnDispatchPolicyForLaunch: (launch) => {
              prepared = launch;
              return runtimeStartPolicy.descriptor({
                ...effectDispatchWitness(effect),
                launch: runtimeStartLaunchSchema.parse(launch),
                now,
              });
            },
            spawnDispatchFenceForLaunch: async (dispatch, launch) => {
              settlementEffect = await dispatchRuntimeStartFenced(
                db,
                { effect, attempt, leaseToken, authority, launch, now },
                dispatch,
                (marked) => {
                  settlementEffect = marked;
                  recordEffectSnapshot?.(marked);
                },
                afterRuntimeDispatchMarked,
                witness,
              );
            },
          };
          const dispatchStart = () =>
            attempt.launch
              ? dispatchDurableSpawnLaunch(db, attempt, authority, dispatchOptions)
              : respawnAgent(db, attempt.agentId, dispatchOptions);
          const dispatchAndReadEvidence = async () => {
            try {
              const result = await dispatchStart();
              witness.sendStarted = true;
              return result;
            } finally {
              // Remote preparation commits its marker on the socket owner. Reload it
              // even when the relay loses the ACK after that commit.
              const [marked] = await db
                .select()
                .from(taskEffects)
                .where(eq(taskEffects.id, effect.id))
                .limit(1);
              if (marked?.dispatchedAt != null) {
                settlementEffect = marked;
                recordEffectSnapshot?.(marked);
              }
            }
          };
          const result = await dispatchAndReadEvidence();
          if (result === "stale" && settlementEffect.attemptState === "claimed") {
            return !(await isRuntimeConnectedDb(db, attempt.runtimeId, { now })) ||
              authorityForRuntime(attempt.runtimeId) === null
              ? { outcome: "waiting", reason: "Runtime went offline before spawn preparation" }
              : { outcome: "retryable", error: "Spawn owner changed before dispatch" };
          }
          return {
            outcome: "ambiguous",
            detail: {
              kind: result === "stale" ? "spawn_owner_changed" : "spawn_ack_without_evidence",
              summary:
                result === "stale"
                  ? "runtime_spawn owner changed after reservation acceptance"
                  : "SpawnAgent was accepted; matching runtime evidence has not settled it yet",
              context: {
                runtimeId: attempt.runtimeId,
                agentId: String(attempt.agentId),
                commandId: attempt.commandId,
                spawnIncarnationId: attempt.spawnIncarnationId,
              },
            },
          };
        } catch (error) {
          if (error instanceof RetiredParkSiblingError && prepared) {
            const marked = settlementEffect;
            const launch = prepared;
            // Only a delivered pre-send refusal can release this exact mark.
            // A lost relay response leaves the stamp intact for reconciliation.
            const reset = await db.transaction(async (tx) => {
              const lock = await lockActiveEffectLeaseForCommit(tx, {
                id: effect.id,
                leaseToken,
                attemptState: "dispatched",
              });
              if (
                lock.outcome !== "applied" ||
                !marked.dispatchedAt ||
                lock.effect.dispatchedAt?.getTime() !== marked.dispatchedAt.getTime() ||
                lock.effect.dispatchConnectionSeq !== marked.dispatchConnectionSeq ||
                lock.effect.dispatchInstanceId !== marked.dispatchInstanceId ||
                lock.effect.spawnIncarnationId !== attempt.spawnIncarnationId
              )
                return;
              await assertExactBoundWitness(tx, { effect: marked, attempt, launch });
              const [row] = await tx
                .update(taskEffects)
                .set({
                  attemptState: "claimed",
                  dispatchedAt: null,
                  dispatchConnectionSeq: null,
                  dispatchInstanceId: null,
                  updatedAt: dbNow(),
                })
                .where(and(eq(taskEffects.id, marked.id), eq(taskEffects.leaseToken, leaseToken)))
                .returning();
              return row;
            });
            if (!reset) return { outcome: "lost_lease" };
            recordEffectSnapshot?.(reset);
            settlementEffect = reset;
          } else if (
            typeof error !== "object" ||
            error === null ||
            !isAgentLaunchSessionSnapshotChangedError(error)
          ) {
            throw error;
          }
          sessionReprepare = true;
          // The lease remains claimed and the final dispatch marker is still
          // clear. Prepare from the newly committed session snapshot without
          // changing this effect's command, generation, or incarnation.
        }
      }
    } catch (error) {
      if (isAgentDataRemovalPendingError(error)) {
        return (
          (await settleRemovalBlockedStart(db, settlementEffect, attempt, now, true)) ?? {
            outcome: "lost_lease",
          }
        );
      }
      if (
        error instanceof Error &&
        !(error instanceof RuntimeSpawnPostAckError) &&
        !(error instanceof CommandAckLostError) &&
        classifyUnsentContention(error, { witness, claimedDispatchedAt: effect.dispatchedAt })
      )
        return {
          outcome: "contention_waiting",
          site: describeLockContention(error, "runtime start dispatch"),
        };
      if (error instanceof Error && witness.sendStarted && isLockContention(error))
        return {
          outcome: "ambiguous",
          detail: {
            kind: "dispatch_outcome_unresolved",
            summary: "Runtime command was invoked before owner contention",
            context: { effectId: effect.id },
          },
        };
      if (
        error instanceof CommandAckRejectedError &&
        error.errorCode === "workspace_cleanup_in_progress"
      ) {
        // This ACK proves no reservation or process exists for this send. Retain
        // the logical command identity, but remove the witness of an uncertain send.
        const reset = await db.transaction(async (tx) => {
          const locked = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
          if (locked.outcome !== "applied") return null;
          const [updated] = await tx
            .update(taskEffects)
            .set({
              attemptState: "claimed",
              dispatchedAt: null,
              dispatchConnectionSeq: null,
              dispatchInstanceId: null,
              processAbsentAtSeq: null,
              processAbsentInstanceId: null,
              updatedAt: now ?? dbNow(),
            })
            .where(and(eq(taskEffects.id, effect.id), eq(taskEffects.leaseToken, leaseToken)))
            .returning();
          return updated ?? null;
        });
        if (!reset) return { outcome: "lost_lease" };
        recordEffectSnapshot?.(reset);
        return { outcome: "retryable", error: "workspace cleanup is in progress" };
      }
      if (typeof error === "object" && error !== null && isTaskExecutionPausedError(error)) {
        return pausedRuntimeStartResult(effect);
      }
      if (
        error instanceof AccountDeletionStartedError ||
        error instanceof ProjectDeletionStartedError ||
        error instanceof RuntimeSpawnOwnerRetiredError
      ) {
        const settled = await settleRefusedRuntimeStart(db, effect, attempt, error.name);
        return settled ? { outcome: "already_settled" } : { outcome: "lost_lease" };
      }
      if (error instanceof FirstStartCatalogUnsupportedError) {
        const settled = await settleRefusedRuntimeStart(
          db,
          effect,
          attempt,
          FIRST_START_CATALOG_FAILURE,
          {
            marker: { errorType: "spawn_failed", message: FIRST_START_CATALOG_FAILURE },
            catalogRefusedBeforeSend: true,
          },
        );
        return settled ? { outcome: "already_settled" } : { outcome: "lost_lease" };
      }
      if (error instanceof RuntimeSpawnLeaseLostError) {
        return { outcome: "lost_lease" };
      }
      if (error instanceof FirstStartSpawnOwnerStaleError) {
        return await settleStaleRuntimeStart(db, effect, attempt, leaseToken, error);
      }
      const errorName =
        typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
      const errorMessage =
        typeof error === "object" && error !== null && "message" in error
          ? String(error.message)
          : String(error);
      const errorText = String(error);
      if (attempt.firstStart === true) {
        const replacementFailure = replacementStartFailureReason(errorText);
        if (replacementFailure !== null) {
          const assignment = await readFirstStartAssignment(db, attempt);
          const repairId = assignment
            ? await armReplacementStartFailureRepair(db, {
                taskId: attempt.taskId,
                agentId: attempt.agentId,
                identity: pendingInputTerminalRemovalIdentity(assignment),
                executionGeneration: attempt.executionGeneration,
                spawnIncarnationId: attempt.spawnIncarnationId,
                error: replacementFailure,
                commandId: `${effect.id}:replacement-start-failure`,
              })
            : null;
          if (attempt.recoveryRequestId === undefined)
            await compensateProvenFailure(db, attempt, authority, leaseToken);
          let removal;
          try {
            removal = assignment
              ? await terminallyRemovePendingInput(db, {
                  identity: pendingInputTerminalRemovalIdentity(assignment),
                  reason: "dropped",
                  cause: "refused",
                  replacementFailure: {
                    executionGeneration: attempt.executionGeneration,
                    spawnIncarnationId: attempt.spawnIncarnationId,
                    error: replacementFailure,
                    commandId: `${effect.id}:replacement-start-failure`,
                  },
                })
              : null;
          } catch (error) {
            if (!(error instanceof TaskTerminalLeaseBusyError) || !repairId) throw error;
            // The socket-free continuation owns the exact failure; never resend the spawn.
            return { outcome: "compensated", settlementEffect, error: replacementFailure };
          }
          const replacementOutcome = removal?.replacementOutcome ?? "not_replacement";
          if (replacementOutcome === "closed" || replacementOutcome === "already_closed") {
            return { outcome: "compensated", settlementEffect, error: replacementFailure };
          }
        }
      }
      if (
        error instanceof CommandAckLostError ||
        error instanceof RuntimeSpawnPostAckError ||
        errorName === "CommandAckLostError" ||
        errorName === "CommandAckTimeoutError" ||
        errorName === "RuntimeSpawnPostAckError"
      ) {
        return {
          outcome: "ambiguous",
          detail: {
            kind: "spawn_dispatch_outcome_unresolved",
            summary: reportRuntimeDispatchFailure(error, "runtime-spawn"),
            context: {
              runtimeId: attempt.runtimeId,
              agentId: String(attempt.agentId),
              commandId: attempt.commandId,
              spawnIncarnationId: attempt.spawnIncarnationId,
            },
          },
        };
      }
      const sessionSnapshotRetry =
        typeof error === "object" &&
        error !== null &&
        isAgentLaunchSessionSnapshotChangedError(error);
      const provenNoSend =
        sessionSnapshotRetry ||
        error instanceof CommandNotDispatchedError ||
        error instanceof SessionSupersededError ||
        // An ended scheduler lease refuses the send before any runtime reservation.
        error instanceof WakeupLeaseLostError ||
        errorName === "CommandNotDispatchedError" ||
        errorName === "SessionSupersededError" ||
        errorName === "WakeupLeaseLostError" ||
        errorText.startsWith("CommandNotDispatchedError:") ||
        errorText.startsWith("SessionSupersededError:");
      if (
        (typeof error === "object" && error !== null && isRuntimeOfflineError(error)) ||
        provenNoSend
      ) {
        // The ready successor can make presence look healthy after refusing this send.
        // Defer through the exact lease to refund a debit made by this claim.
        if (
          provenNoSend &&
          effect.autoStartChargedAt === null &&
          settlementEffect.autoStartChargedAt !== null
        ) {
          return {
            outcome: "waiting",
            reason: reportRuntimeDispatchFailure(error, "runtime-spawn"),
          };
        }
        // A draining session keeps its socket and authority until shutdown, but
        // it is offline for dispatch: wait uncharged for the next ready session.
        if (typeof error === "object" && error !== null && isRuntimeDrainingError(error)) {
          return {
            outcome: "waiting",
            reason: reportRuntimeDispatchFailure(error, "runtime-spawn"),
          };
        }
        const disconnected =
          !(await isRuntimeConnectedDb(db, attempt.runtimeId, { now })) ||
          authorityForRuntime(attempt.runtimeId) === null;
        if (disconnected || errorMessage.startsWith("Runtime not connected:")) {
          return {
            outcome: "waiting",
            reason: reportRuntimeDispatchFailure(error, "runtime-spawn"),
          };
        }
        return {
          outcome: "retryable",
          error: reportRuntimeDispatchFailure(error, "runtime-spawn"),
        };
      }
      if (error instanceof RuntimeCapacityExhaustedError) {
        return { outcome: "capacity_waiting", reason: error.message };
      }

      if (error instanceof RuntimeSpawnBudgetExhaustedError) {
        return {
          outcome: "compensated",
          reason: "auto_start_cap",
          autoStartCount: error.autoStartCount,
          settlementEffect,
          error: error.message,
        };
      }
      if (error instanceof RuntimeSpawnFencedError) {
        return {
          outcome: "compensated",
          reason: "spawn_fenced",
          settlementEffect,
          error: error.message,
        };
      }

      // A negative ACK or deterministic preparation failure proves this logical
      // request did not become an accepted runtime reservation. Lost access can fail
      // the checkout before the send fence reads the route, so read it here as well.
      let failure = error;
      const denied = error instanceof ForgeStartDenied;
      if (denied || !witness.sendStarted) {
        const retired = await retireRevokedForgeStart(db, attempt, denied);
        if (retired === "busy")
          return { outcome: "retryable", error: "Task owner is busy with a terminal write" };
        if (retired === "retired") failure = new ForgeStartDenied();
      }
      if (attempt.recoveryRequestId === undefined) {
        await compensateProvenFailure(
          db,
          attempt,
          authority,
          leaseToken,
          failure instanceof Error ? failure : new Error("Spawn preparation failed"),
        );
      }
      const normalized =
        failure instanceof Error && isTypedRuntimeCommandError(failure)
          ? normalizeMcpToolError(failure)
          : null;
      if (normalized !== null) {
        const persisted = await db.transaction(async (tx) => {
          const locked = await lockActiveEffectLeaseForCommit(tx, {
            id: settlementEffect.id,
            leaseToken,
          });
          if (locked.outcome !== "applied") return false;
          await tx
            .update(taskEffects)
            .set({
              result: { typedRuntimeFailure: { message: normalized.message } },
            })
            .where(
              and(eq(taskEffects.id, locked.effect.id), eq(taskEffects.leaseToken, leaseToken)),
            );
          return true;
        });
        if (!persisted) return { outcome: "lost_lease" };
      }
      return {
        outcome: "compensated",
        settlementEffect,
        ...(normalized !== null && failure instanceof Error
          ? { typedRuntimeFailure: { message: normalized.message, error: failure } }
          : {}),
        marker: spawnFailureMarker(failure as Error),
        ...(typeof failure === "object" &&
        failure !== null &&
        isRuntimePlacementRefusedError(failure)
          ? {}
          : { startFailed: true }),
        error: reportPublicFailure(normalized ?? failure, "runtime-spawn"),
      };
    }
  } catch (error) {
    if (
      error instanceof Error &&
      !(error instanceof RuntimeSpawnPostAckError) &&
      !(error instanceof CommandAckLostError) &&
      classifyUnsentContention(error, { witness, claimedDispatchedAt: effect.dispatchedAt })
    )
      return {
        outcome: "contention_waiting",
        site: describeLockContention(error, "runtime start preparation"),
      };
    throw error;
  }
}

export type RuntimeSpawnDispatchOutcome =
  | "accepted_unsettled"
  | "settled"
  | "compensated"
  | "retryable"
  | "ambiguous"
  | "stale"
  | "handed_off";

/** A consumed witness and its lifecycle edge authorize exactly one incarnation change. */
async function ownsFirstStartCredentialReissue(
  db: AppDb,
  effect: TaskEffectRow,
  original: RuntimeSpawnAttempt,
  replacement: RuntimeSpawnAttempt,
): Promise<boolean> {
  if (
    original.firstStart !== true ||
    original.credentialReissueRoot !== undefined ||
    original.spawnIncarnationId === replacement.spawnIncarnationId ||
    replacement.credentialReissueRoot !== original.commandId ||
    replacement.restartBudget !== "charge"
  )
    return false;
  const { requestId, transientRetries } = payloadSchema.parse(effect.payload);
  if (
    runtimeSpawnCommandId(requestId, transientRetries, original.spawnIncarnationId) !==
    original.commandId
  )
    return false;

  const failed = alias(events, "credential_reissue_failure");
  const [proof] = await db
    .select({ repoExpiries: spawnCredentialWitnesses.repoExpiries })
    .from(spawnCredentialWitnesses)
    .innerJoin(
      agents,
      and(
        eq(agents.id, spawnCredentialWitnesses.agentId),
        eq(agents.taskId, original.taskId),
        eq(agents.runtimeId, original.runtimeId),
        eq(agents.executionGeneration, original.executionGeneration),
        eq(agents.turnIncarnationId, replacement.spawnIncarnationId),
      ),
    )
    .innerJoin(
      taskStates,
      and(eq(taskStates.taskId, agents.taskId), eq(taskStates.cycle, original.originCycle)),
    )
    .innerJoin(
      events,
      and(
        eq(events.lifecycleTaskId, agents.taskId),
        eq(events.lifecycleAgentId, agents.id),
        eq(events.eventType, "AgentLifecycleSpawnRequested"),
        eq(events.source, "system"),
        like(events.dedupeKey, "runtime-signal:%:credential-reissue"),
        sql`${events.payload}->>'spawnIncarnationId' = ${replacement.spawnIncarnationId}`,
      ),
    )
    .innerJoin(
      failed,
      and(
        eq(failed.id, events.previousLifecycleEventId),
        eq(failed.lifecycleTaskId, events.lifecycleTaskId),
        eq(failed.lifecycleAgentId, events.lifecycleAgentId),
        eq(failed.eventType, "AgentLifecycleSpawnFailed"),
        sql`${failed.payload}->>'spawnIncarnationId' = ${original.spawnIncarnationId}`,
      ),
    )
    .where(
      and(
        eq(spawnCredentialWitnesses.commandId, original.commandId),
        eq(spawnCredentialWitnesses.rootCommandId, original.commandId),
        eq(spawnCredentialWitnesses.kind, "start"),
        eq(spawnCredentialWitnesses.effectId, original.effectId),
        eq(spawnCredentialWitnesses.taskId, original.taskId),
        eq(spawnCredentialWitnesses.agentId, original.agentId),
        eq(spawnCredentialWitnesses.runtimeId, original.runtimeId),
        eq(spawnCredentialWitnesses.generation, original.executionGeneration),
        eq(spawnCredentialWitnesses.incarnation, original.spawnIncarnationId),
        eq(spawnCredentialWitnesses.reissued, true),
      ),
    )
    .limit(1);
  return (
    proof !== undefined &&
    attributedCredentialExpired(proof.repoExpiries, replacement.credentialReissueRepo)
  );
}

/**
 * Prove that the exact logical spawn remains durably owned after an inline
 * dispatch attempt. Pending work belongs to the recovery sweeper, a live lease
 * belongs to its current dispatcher (and is recoverable after expiry), and an
 * ambiguous attempt belongs to runtime-evidence settlement. A proven
 * credential reissue hands off recovery and assignment delivery to its
 * successor. A dead owner still reports its actual failure.
 */
export async function assertRuntimeSpawnRecoveryOwnership(
  db: AppDb,
  attempt: RuntimeSpawnAttempt,
): Promise<"exact" | "credential_reissue"> {
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, attempt.effectId))
    .limit(1);
  if (effect?.effectKind !== "runtime_spawn") {
    throw new Error("Runtime spawn effect ownership was lost");
  }

  const persisted = runtimeSpawnAttemptFromEffect(effect);
  if (
    persisted.taskId !== attempt.taskId ||
    persisted.originKey !== attempt.originKey ||
    persisted.agentId !== attempt.agentId ||
    persisted.runtimeId !== attempt.runtimeId ||
    persisted.executionGeneration !== attempt.executionGeneration ||
    JSON.stringify(persisted.launch) !== JSON.stringify(attempt.launch) ||
    JSON.stringify(persisted.codeTargetLaunch) !== JSON.stringify(attempt.codeTargetLaunch) ||
    persisted.originCycle !== attempt.originCycle ||
    persisted.autoResumeOnQuota !== attempt.autoResumeOnQuota ||
    persisted.firstStart !== attempt.firstStart ||
    JSON.stringify(persisted.firstStartLinkedRepos) !==
      JSON.stringify(attempt.firstStartLinkedRepos) ||
    persisted.firstStartParentBranch !== attempt.firstStartParentBranch ||
    persisted.firstStartExpectedParentSha !== attempt.firstStartExpectedParentSha ||
    persisted.recoveryRequestId !== attempt.recoveryRequestId ||
    JSON.stringify(persisted.goalStartWitness) !== JSON.stringify(attempt.goalStartWitness) ||
    JSON.stringify(persisted.continueInput) !== JSON.stringify(attempt.continueInput) ||
    JSON.stringify(persisted.effectiveLaunch) !== JSON.stringify(attempt.effectiveLaunch) ||
    persisted.schedulerClaimId !== attempt.schedulerClaimId ||
    JSON.stringify(persisted.schedulerClaim) !== JSON.stringify(attempt.schedulerClaim)
  ) {
    throw new Error("Runtime spawn effect identity changed before ownership was established");
  }
  const exact =
    persisted.spawnIncarnationId === attempt.spawnIncarnationId &&
    persisted.commandId === attempt.commandId &&
    persisted.credentialReissueRoot === attempt.credentialReissueRoot &&
    persisted.credentialReissueRepo === attempt.credentialReissueRepo &&
    persisted.restartBudget === attempt.restartBudget;
  if (!exact && !(await ownsFirstStartCredentialReissue(db, effect, attempt, persisted))) {
    throw new Error("Runtime spawn effect identity changed before ownership was established");
  }

  if (effect.state === "dead") {
    throw new Error(effect.lastError ?? "Runtime spawn effect has no recovery owner");
  }
  if (
    (effect.state === "leased" && (effect.leaseToken === null || effect.leaseExpiresAt === null)) ||
    (effect.state !== "leased" && (effect.leaseToken !== null || effect.leaseExpiresAt !== null))
  ) {
    throw new Error("Runtime spawn effect has invalid durable recovery ownership");
  }
  if (
    effect.state === "ambiguous" &&
    !(effect.attemptState === "dispatched" && effect.dispatchedAt !== null)
  ) {
    throw new Error(
      effect.lastError ?? "Runtime spawn effect became ambiguous before exact dispatch",
    );
  }
  return exact ? "exact" : "credential_reissue";
}

/** Claim and dispatch one already-committed auto-resume effect by exact id. */
export async function dispatchArmedRuntimeSpawn(
  db: AppDb,
  attempt: RuntimeSpawnAttempt,
  options: { now?: Date } = {},
): Promise<RuntimeSpawnDispatchOutcome> {
  const [claimed] = await claimEffects(db, {
    effectIds: [attempt.effectId],
    kinds: ["runtime_spawn"],
    now: options.now,
    limit: 1,
  });
  if (!claimed) {
    const [pending] = await db
      .select({ state: taskEffects.state, owned: effectOwnedLocallySql(localReadySessions()) })
      .from(taskEffects)
      .where(eq(taskEffects.id, attempt.effectId))
      .limit(1);
    return pending?.state === "pending" ? (pending.owned ? "retryable" : "handed_off") : "stale";
  }
  const leaseToken = claimed.leaseToken;
  const witness = createSendWitness();
  try {
    const fence = await recheckRuntimeSpawnBeforeDispatch(db, claimed);
    if (fence.outcome === "paused") {
      const result = pausedRuntimeStartResult(claimed);
      if (result.outcome === "ambiguous") {
        const mutation = await markAmbiguous(db, { id: claimed.id, leaseToken }, result.detail);
        return mutation.outcome === "applied"
          ? "ambiguous"
          : await effectOutcomeAfterLeaseLoss(db, claimed.id);
      }
      const mutation = await deferEffectForRuntime(db, {
        effect: claimed,
        leaseToken,
        now: options.now,
      });
      if (mutation.outcome !== "applied") return await effectOutcomeAfterLeaseLoss(db, claimed.id);
      noteEffectWaiting(claimed, result, options.now);
      return "retryable";
    }

    if (fence.outcome === "rejected") {
      const error = `runtime_spawn ${fence.field} fence rejected the armed effect`;
      if (attempt.recoveryRequestId !== undefined) {
        await settleRequestSpawnChildFailure(db, {
          effect: claimed,
          leaseToken,
          error,
        });
      } else {
        await settleTaskResumeStartFailure(db, claimed, leaseToken, error);
      }
      return "stale";
    }

    const routed = await handleRuntimeSpawnEffect(db, claimed, {
      db,
      now: options.now,
      sendWitness: witness,
    });
    if (routed.outcome === "contention_waiting") {
      const deferred = await deferEffectForContention(db, claimed, {
        site: routed.site,
        now: options.now,
      });
      return deferred.outcome === "applied"
        ? "retryable"
        : await effectOutcomeAfterLeaseLoss(db, claimed.id);
    }
    if (routed.outcome === "lost_lease") return "stale";
    if (routed.outcome === "already_settled") return "settled";
    if (routed.outcome === "wait_deferred") return "retryable";
    if (routed.outcome === "waiting" || routed.outcome === "capacity_waiting") {
      const mutation = await deferEffectForRuntime(db, {
        effect: claimed,
        leaseToken,
        now: options.now,
        capacityWaiting: routed.outcome === "capacity_waiting",
        provisionWaitUntil: routed.outcome === "waiting" ? routed.provisionWaitUntil : undefined,
      });
      if (mutation.outcome !== "applied") return await effectOutcomeAfterLeaseLoss(db, claimed.id);
      noteEffectWaiting(claimed, routed, options.now);
      return "retryable";
    }
    if (routed.outcome === "retryable") {
      const mutation = await failEffect(db, {
        effect: claimed,
        leaseToken,
        error: routed.error,
        reconciliation: null,
      });
      return mutation.outcome === "applied"
        ? "retryable"
        : await effectOutcomeAfterLeaseLoss(db, claimed.id);
    }
    if (routed.outcome === "compensated") {
      const settlementEffect = routed.settlementEffect ?? claimed;
      const mutation =
        attempt.recoveryRequestId === undefined
          ? await settleTaskResumeStartFailure(
              db,
              settlementEffect,
              leaseToken,
              routed.error,
              routed.reason,
              routed.startFailed,
            )
          : await (async () => {
              const outcome = await settleRequestSpawnChildFailure(db, {
                effect: settlementEffect,
                leaseToken,
                error: routed.error,
                reason: routed.reason,
                marker: routed.marker,
                startFailed: routed.startFailed,
              });
              return {
                outcome: outcome === "lost_lease" ? "lost_lease" : "applied",
              } as const;
            })();
      return mutation.outcome === "applied"
        ? "compensated"
        : await effectOutcomeAfterLeaseLoss(db, claimed.id);
    }
    if (routed.outcome === "ambiguous") {
      const accepted = routed.detail.kind === "spawn_ack_without_evidence";
      const mutation = await markAmbiguous(db, { id: claimed.id, leaseToken }, routed.detail);
      if (mutation.outcome === "applied" && accepted) {
        // A same-process snapshot can stamp absence during this start
        // lease; the ACK completes the loss proof.

        await settleLostRuntimeCommands(db, { effectId: claimed.id, limit: 1 });
      }
      if (mutation.outcome === "applied") return accepted ? "accepted_unsettled" : "ambiguous";
      return await effectOutcomeAfterLeaseLoss(db, claimed.id);
    }
    if (routed.outcome === "succeeded") return "settled";
    const mutation = await settleTaskResumeStartFailure(
      db,
      claimed,
      leaseToken,
      routed.outcome === "failed" ? routed.error : "runtime_spawn handler unavailable",
    );
    return mutation.outcome === "applied"
      ? "compensated"
      : await effectOutcomeAfterLeaseLoss(db, claimed.id);
  } catch (error) {
    if (
      error instanceof Error &&
      classifyUnsentContention(error, { witness, claimedDispatchedAt: claimed.dispatchedAt })
    ) {
      const deferred = await deferEffectForContention(db, claimed, {
        site: describeLockContention(error, "inline spawn"),
        now: options.now,
      });
      return deferred.outcome === "applied"
        ? "retryable"
        : await effectOutcomeAfterLeaseLoss(db, claimed.id);
    }
    throw error;
  }
}

/** Dispatch a pending runtime_spawn by its durable identity. */
export async function dispatchRuntimeSpawnEffectById(
  db: AppDb,
  effectId: string,
  options: { now?: Date } = {},
): Promise<RuntimeSpawnDispatchOutcome> {
  const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)).limit(1);
  if (effect?.effectKind !== "runtime_spawn") return "stale";
  return dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(effect), options);
}

async function effectOutcomeAfterLeaseLoss(
  db: AppDb,
  effectId: string,
): Promise<RuntimeSpawnDispatchOutcome> {
  const [effect] = await db
    .select({ state: taskEffects.state })
    .from(taskEffects)
    .where(eq(taskEffects.id, effectId))
    .limit(1);
  return effect?.state === "succeeded" ? "settled" : "stale";
}
