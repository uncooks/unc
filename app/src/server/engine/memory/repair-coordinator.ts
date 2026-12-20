import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import {
  lockNormalTaskCreation,
  ProjectDeletionStartedError,
} from "@/server/db/normal-work-authority";
import { handOffRestrictedMemoryRepair, MANAGER_MEMORY_REPAIR_REQUIRED } from "./conflict-access";
import type { TerminalMemoryRepairAuthority } from "./terminal-repair-contract";
import { terminalMemoryRepairMayReopen } from "./terminal-repair-owner";
import { armMemoryRetentionAfterPinRelease } from "@/server/engine/memory/stage-retention";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  memoryStages,
  pendingAgentInputs,
  resultAttempts,
  taskResults,
  roles,
  taskEffects,
  taskStates,
  tasks,
  workflows,
} from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { promptSnapshotFingerprint } from "@/lib/agent-rules";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { classifyAgentAudience } from "../agent-rule-prompts";
import {
  resolveNewAgentExecutionTarget,
  ExecutionRepoUnavailableError,
} from "../agent-execution-repo";
import { buildCoordinatorInitialPrompt } from "../lifecycle";
import { resolveGoalChildCoordinatorConfig } from "../goal-child-workflows";
import { McpToolError } from "../mcp-tool-error";
import { agentBranchName } from "../branch-names";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import { resolveTaskRuntimeCandidates } from "../runtime-pinning";
import {
  armAgentSpawnRepairInTransaction,
  armSpawnForQueuedInputInTransaction,
} from "../spawn-repair";
import { insertPendingAgentInput } from "../pending-input-insert";
import { formatMemoryConflictMessage, MEMORY_REPAIR_CONTINUE_MESSAGE } from "../messages";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import type { Tx } from "@/server/task-state/tx";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { productionTaskEntityMutationBoundary } from "../user-signals";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import {
  armMemoryConflictMaterialize,
  supersedeMemoryConflictNoticesAfterManagerRepair,
} from "./conflict-materialization";
import {
  repairCoordinatorPayloadSchema,
  type RepairCoordinatorObligationInput,
} from "./repair-coordinator-contract";
import { collectMemoryChangesPublication } from "./stage-publication";
import { DORMANCY_PARK_STOP_REASON } from "../dormancy-wake";

export type RepairCoordinatorResult =
  | { kind: "agent"; agentId: number }
  | { kind: "unavailable"; reason: string };

/** Caller holds the task row. No runtime locks or transport may follow that lock. */
export async function provisionRepairCoordinator(
  tx: Tx,
  input: {
    projectId: string;
    taskId: string;
    closedRepair?: TerminalMemoryRepairAuthority;
    resumeAfterManagerRepair?: boolean;
  },
): Promise<RepairCoordinatorResult> {
  const [task] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .limit(1);
  if (!task) return { kind: "unavailable", reason: "Task is unavailable" };
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, task.id)).limit(1);
  const closedRepair =
    input.closedRepair && (await terminalMemoryRepairMayReopen(tx, task.id, input.closedRepair));
  if (!state || (state.phase === "closed" && !closedRepair) || task.errorArchivedAt !== null)
    return { kind: "unavailable", reason: "Task is closed or archived" };
  if (await handOffRestrictedMemoryRepair(tx, task.id))
    return { kind: "unavailable", reason: MANAGER_MEMORY_REPAIR_REQUIRED };
  const [existing] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")))
    .limit(1);
  if (existing) {
    if (closedRepair) return { kind: "agent", agentId: existing.id };
    const resumePark =
      input.resumeAfterManagerRepair && existing.stopReason === DORMANCY_PARK_STOP_REASON;
    if (resumePark)
      await mutateTaskPresentationInTransaction(
        tx,
        {
          taskId: task.id,
          commandId: `manager-memory-repair-unpark:${String(existing.id)}:${String(state.cycle)}:${String(existing.intentionalStopAt?.getTime() ?? 0)}`,
          kind: "recompute_projections",
          ingress: "effect_callback",
        },
        serializeProjectionMutationInput({
          ownerMutations: [
            {
              ownerKind: "agent",
              ownerId: existing.id,
              expected: {
                intentionalStopAt: existing.intentionalStopAt,
                stopReason: existing.stopReason,
              },
              changes: { intentionalStopAt: null, stopReason: null },
            },
          ],
        }),
      );
    const route = await armSpawnForQueuedInputInTransaction(tx, {
      agent: resumePark ? { ...existing, intentionalStopAt: null, stopReason: null } : existing,
    });
    if (route.kind === "refused" || route.kind === "dormant_wake")
      return { kind: "unavailable", reason: "Coordinator recovery is unavailable" };
    return { kind: "agent", agentId: existing.id };
  }
  if (!task.workflowId) return { kind: "unavailable", reason: "Task has no workflow" };
  const [workflow] = await tx
    .select()
    .from(workflows)
    .where(and(eq(workflows.id, task.workflowId), eq(workflows.projectId, input.projectId)))
    .limit(1);
  if (!workflow) return { kind: "unavailable", reason: "Workflow is unavailable" };
  const [role] = await tx
    .select()
    .from(roles)
    .where(eq(roles.id, workflow.coordinatorRoleId))
    .limit(1);
  if (!role) return { kind: "unavailable", reason: "Coordinator role is unavailable" };
  let unavailableReason = "No eligible runtime";
  const placement = await bestEffortInSavepoint(
    tx,
    "memory-repair-coordinator.placement",
    async (sp) => {
      const [runtime] = await resolveTaskRuntimeCandidates(sp, task);
      const target = await resolveNewAgentExecutionTarget(
        sp,
        input.projectId,
        role.id,
        task.codeTarget ? "required" : task.deliveryCode,
        task,
      );
      return { runtime, target };
    },
    {
      // Policy and missing configuration can decline placement without failing repair.
      isExpected: (error) => {
        if (
          !(error instanceof ExecutionRepoUnavailableError) &&
          !(error instanceof McpToolError && !error.failure && error.cause === undefined)
        )
          return false;
        unavailableReason = error.message;
        return true;
      },
    },
  );
  if (!placement.ok) return { kind: "unavailable", reason: unavailableReason };
  const { runtime, target } = placement.value;
  if (!runtime) return { kind: "unavailable", reason: "No eligible runtime" };
  const config =
    (await resolveGoalChildCoordinatorConfig(tx as AppDb & Tx, task, role.id)) ??
    workflow.agentOverrides?.[role.id] ??
    role.agent;
  const adapter = runtime.availableAdapters.find((entry) => entry.id === config.type);
  if (!adapter?.models.some((model) => model.id === config.model))
    return { kind: "unavailable", reason: "Runtime lacks the coordinator adapter or model" };
  const branchName = target.snapshot.readOnly
    ? ""
    : (task.codeTarget?.branch ?? (await agentBranchName(tx, task, COORDINATOR_WIRE_NAME)));
  const prompt = await buildCoordinatorInitialPrompt(tx as AppDb & Tx, {
    branchName,
    taskId: task.id,
    projectId: input.projectId,
    roleId: role.id,
    adapterType: config.type,
    model: config.model,
    executionTarget: target,
  });
  const allocated = await tx.execute<{ id: number }>(
    sql`SELECT nextval(pg_get_serial_sequence('agents', 'id'))::integer AS id`,
  );
  const agentId = allocated.rows[0]?.id;
  if (!agentId) throw new Error("Failed to allocate repair coordinator");
  const incarnation = crypto.randomUUID();
  await mutateTaskPresentationInTransaction(
    tx,
    {
      taskId: task.id,
      commandId: `memory-repair-coordinator:${String(agentId)}`,
      kind: "recompute_projections",
      ingress: "effect_callback",
      onApplied: async (ownerTx) => {
        await appendAndProjectAgentLifecycle(ownerTx, {
          taskId: task.id,
          agentId,
          dedupeKey: `memory-repair-agent-created:${String(agentId)}`,
          previousLifecycleEventId: null,
          source: "system",
          subjectAlreadyLocked: true,
          payload: { type: "AgentLifecycleCreated", agentId, executionGeneration: 0 },
        });
      },
    },
    serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "task",
          ownerId: null,
          expected: { runtimeId: task.runtimeId },
          changes: { runtimeId: runtime.id },
        },
        {
          ownerKind: "agent_create",
          ownerId: agentId,
          values: {
            runtimeId: runtime.id,
            roleId: role.id,
            executionRepo: target.snapshot,
            executionProjectId: target.snapshot.projectId,
            executionGeneration: 0,
            state: "unknown",
            agentConfig: config,
            worktreePath: "",
            branchName,
            wireName: "coordinator",
            instanceIndex: 1,
            sessionId: null,
            sessionProvisional: false,
            turnIncarnationId: closedRepair ? null : incarnation,
            turnEpoch: 0,
            promptSnapshot: prompt,
            promptSnapshotFingerprint: promptSnapshotFingerprint(
              classifyAgentAudience({
                isManager: false,
                isCoordinator: true,
                isValidator: false,
                taskKind: task.kind,
              }),
              config,
            ),
          },
        },
      ],
    }),
  );
  // The converter owns capacity admission, SpawnRequested and runtime transport after commit.
  const armed = closedRepair
    ? true
    : await armAgentSpawnRepairInTransaction(tx, {
        taskId: task.id,
        agentId,
        executionGeneration: 0,
        purpose: "pending_input",
      });
  if (!armed) throw new Error("Repair coordinator has no spawn owner");
  await declareTaskEntitySources(tx, task.id, ["tasks", "agents", "task_effects"]);
  return { kind: "agent", agentId };
}

/** One immutable obligation per server-owned Result attempt; no recipientless pending input. */
export async function armRepairCoordinatorObligation(
  tx: Tx,
  input: RepairCoordinatorObligationInput,
): Promise<void> {
  const payload = repairCoordinatorPayloadSchema.parse({
    projectId: input.projectId,
    notice: input.notice,
  });
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId));
  if (!state) throw new Error("Repair coordinator task state is missing");
  await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originCycle: state.cycle,
      originKey: stableTaskEffectOriginKey("memory_repair", input.notice.resultAttemptId),
    },
    preallocateEffectIntents([
      { kind: "memory_repair_coordinator", target: input.notice.resultAttemptId, payload },
    ]),
  );
  collectMemoryChangesPublication(tx, input.projectId, [input.taskId]);
}

class RepairCoordinatorLeaseLostError extends Error {}

/** Caller holds the owner task and exact head; preserve the attempt's continuation across repair. */
export async function rearmResultMemoryRepairAfterManagerResolution(
  tx: Tx,
  input: { taskId: string; stageId: string; priorRevision: number; revision: number },
): Promise<void> {
  const owners = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "memory_repair_coordinator"),
        inArray(taskEffects.state, ["pending", "leased", "succeeded"]),
      ),
    );
  for (const owner of owners) {
    const payload = repairCoordinatorPayloadSchema.parse(owner.payload);
    if (
      !payload.notice.heads.some(
        (head) =>
          head.stageId === input.stageId &&
          head.revision === input.priorRevision &&
          !head.managerResolved,
      )
    )
      continue;
    await rearmEffect(tx, owner.id, {
      predicate: inArray(taskEffects.state, ["pending", "leased", "succeeded"]),
      changes: {
        payload: {
          ...payload,
          notice: {
            ...payload.notice,
            heads: payload.notice.heads.map((head) =>
              head.stageId === input.stageId
                ? { ...head, revision: input.revision, managerResolved: true as const }
                : head,
            ),
          },
        },
        lastError: null,
        attemptState: null,
        ...effectRetryReset,
      },
    });
  }
}

/** Coordinator provisioning remains a durable obligation until recovery or retirement. */
export async function handleRepairCoordinatorObligation(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  if (!effect.leaseToken) return { outcome: "lost_lease" };
  const payload = repairCoordinatorPayloadSchema.parse(effect.payload);
  const lease = { id: effect.id, leaseToken: effect.leaseToken };
  try {
    const boundary = productionTaskEntityMutationBoundary(db);
    return await boundary.settle(
      db.transaction(async (tx) => {
        await lockNormalTaskCreation(tx, payload.projectId);
        return boundary.mutateInTransaction(
          tx,
          effect.taskId,
          async (
            tx,
          ): Promise<{ value: EffectHandlerResult; sources: ("agents" | "task_effects")[] }> => {
            const [task] = await tx
              .select()
              .from(tasks)
              .where(eq(tasks.id, effect.taskId))
              .for(TASK_ROW_LOCK)
              .limit(1);
            const [state] = await tx
              .select({ cycle: taskStates.cycle, phase: taskStates.phase })
              .from(taskStates)
              .where(eq(taskStates.taskId, effect.taskId))
              .for("update")
              .limit(1);
            const [attempt] = await tx
              .select({
                taskId: resultAttempts.taskId,
                state: resultAttempts.state,
                currentAttemptId: taskResults.currentAttemptId,
              })
              .from(resultAttempts)
              .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
              .where(eq(resultAttempts.id, payload.notice.resultAttemptId))
              .limit(1);
            const heads = await tx
              .select({
                id: memoryStages.id,
                revision: memoryStages.revision,
                seq: memoryStages.seq,
                status: memoryStages.status,
              })
              .from(memoryStages)
              .where(
                and(
                  eq(memoryStages.projectId, payload.projectId),
                  eq(memoryStages.ownerTaskId, effect.taskId),
                  inArray(
                    memoryStages.id,
                    payload.notice.heads.map((head) => head.stageId),
                  ),
                ),
              )
              .orderBy(asc(memoryStages.id))
              .for("update");
            const applicable =
              task?.projectId === payload.projectId &&
              task.errorArchivedAt === null &&
              state?.phase !== "closed" &&
              state?.cycle === effect.originCycle &&
              attempt?.taskId === effect.taskId &&
              attempt.currentAttemptId === payload.notice.resultAttemptId &&
              attempt.state === "changes_requested" &&
              heads.length === payload.notice.heads.length &&
              payload.notice.heads.every((head) =>
                heads.some(
                  (row) =>
                    row.id === head.stageId &&
                    row.revision === head.revision &&
                    row.seq === head.seq &&
                    row.status === (head.managerResolved ? "pending" : "conflict"),
                ),
              );
            const noticeBacked =
              applicable &&
              payload.notice.noticeBacked &&
              !payload.notice.heads.some((head) => head.managerResolved);
            const recipient = noticeBacked
              ? {
                  kind: "unavailable" as const,
                  reason: (await handOffRestrictedMemoryRepair(tx, effect.taskId))
                    ? MANAGER_MEMORY_REPAIR_REQUIRED
                    : "Coordinator repair in progress",
                }
              : applicable
                ? await provisionRepairCoordinator(tx, {
                    projectId: payload.projectId,
                    taskId: effect.taskId,
                    resumeAfterManagerRepair: payload.notice.heads.some(
                      (head) => head.managerResolved,
                    ),
                  })
                : null;
            const owned = await lockActiveEffectLeaseForCommit(tx, lease);
            if (owned.outcome === "lost_lease") throw new RepairCoordinatorLeaseLostError();
            if (recipient?.kind === "unavailable") {
              const attempts = owned.effect.retryAttempts + 1;
              const reason = recipient.reason;
              await rearmEffect(tx, effect.id, {
                availableAt: dbNowPlus(
                  sql`(${Math.min(600, 10 * 2 ** Math.min(6, attempts - 1))} * interval '1 second')`,
                ),
                changes: {
                  retryAttempts: attempts,
                  retryFirstFailedAt: owned.effect.retryFirstFailedAt ?? dbNow(),
                  retryLastError: reason,
                  lastError: reason,
                  attemptState: null,
                },
                predicate: eq(taskEffects.leaseToken, lease.leaseToken),
              });
              collectMemoryChangesPublication(tx, payload.projectId, [effect.taskId]);
              return { value: { outcome: "retry_scheduled" }, sources: ["task_effects"] };
            }
            if (recipient?.kind === "agent") {
              const unresolvedHeads = payload.notice.heads.filter((head) => !head.managerResolved);
              const continuing = unresolvedHeads.length === 0;
              const notificationId = `${continuing ? "memory-repair-resume" : "memory-repair"}:${payload.notice.resultAttemptId}`;
              const inserted = await insertPendingAgentInput(
                tx,
                {
                  id: ulid(),
                  taskId: effect.taskId,
                  targetAgentId: recipient.agentId,
                  notificationId,
                  kind: "memory_repair_notice",
                  payload: continuing
                    ? MEMORY_REPAIR_CONTINUE_MESSAGE
                    : formatMemoryConflictMessage(payload.notice.variant, {
                        seqs: payload.notice.seqs.filter((entry) =>
                          unresolvedHeads.some((head) => head.seq === entry.seq),
                        ),
                      }),
                },
                { emit: { kind: "memory_repair_notice" } },
                { ignoreConflict: true },
              );
              const pending =
                inserted.row ??
                (
                  await tx
                    .select()
                    .from(pendingAgentInputs)
                    .where(eq(pendingAgentInputs.notificationId, notificationId))
                    .limit(1)
                )[0];
              if (
                !pending ||
                pending.taskId !== effect.taskId ||
                pending.targetAgentId !== recipient.agentId
              )
                throw new Error("Memory repair notice recipient changed");
              if (!continuing)
                await armMemoryConflictMaterialize(tx, {
                  taskId: effect.taskId,
                  pendingInputId: pending.id,
                  recipientAgentId: recipient.agentId,
                  heads: unresolvedHeads,
                });
              await supersedeMemoryConflictNoticesAfterManagerRepair(tx, {
                taskId: effect.taskId,
                replacementPendingInputId: pending.id,
                resolvedHeads: payload.notice.heads.filter((head) => head.managerResolved),
                unresolvedHeads,
              });
            }
            await tx
              .update(taskEffects)
              .set({
                state: "succeeded",
                lastError: null,
                leaseToken: null,
                leaseExpiresAt: null,
                attemptState: "acked",
                updatedAt: dbNow(),
                ...effectRetryReset,
              })
              .where(eq(taskEffects.id, effect.id));
            await armMemoryRetentionAfterPinRelease(tx, effect.taskId);
            collectMemoryChangesPublication(tx, payload.projectId, [effect.taskId]);
            return { value: { outcome: "settled" }, sources: ["agents", "task_effects"] };
          },
        );
      }),
      [effect.taskId],
    );
  } catch (error) {
    if (error instanceof RepairCoordinatorLeaseLostError) return { outcome: "lost_lease" };
    if (
      error instanceof AccountDeletionStartedError ||
      error instanceof ProjectDeletionStartedError
    )
      return { outcome: "compensated", error: error.code };
    throw error;
  }
}
