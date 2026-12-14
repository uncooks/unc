import { acquireGoalChildEntry } from "../goal-child-entry";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import {
  lockNormalTaskCreation,
  ProjectDeletionStartedError,
} from "@/server/db/normal-work-authority";
/* oxlint-disable unc/no-owner-write-outside-task-boundary -- mutate wraps every owner write in productionTaskEntityMutationBoundary under the task lock; renew only changes lease metadata. */
import { createHash } from "node:crypto";
import { and, eq, gt, inArray, notExists, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  memoryStages,
  pendingAgentInputs,
  projects,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNowPlus } from "@/server/db/sql-clock";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { reopenCompletedTaskForAgent, reopenConversationalTaskForAgent } from "../review";
import { hasConversationRetention } from "@/lib/task-policy";
import { insertPendingAgentInput } from "../pending-input-insert";
import { productionTaskEntityMutationBoundary } from "../user-signals";
import { formatMemoryConflictMessage } from "../messages/memory-conflicts";
import { terminalMemoryRepairPayloadSchema } from "./terminal-repair-contract";
import {
  armMemoryConflictMaterialize,
  retractObsoleteMemoryConflictNotices,
  supersedeMemoryConflictNoticesAfterManagerRepair,
  type MemoryConflictHead,
} from "./conflict-materialization";
import { provisionRepairCoordinator } from "./repair-coordinator";
import {
  analyzeTaskMemoryHeads,
  publishTaskMemoryHeads,
  recordMemoryConflicts,
  memoryClosureMatches,
  LeaseLostError,
  hasUnsettledHeads,
  memoryApplicationLeaseInterval,
} from "./stage-apply";
import { memoryVisibleOwnerTaskIds } from "./stage-context";
import { collectMemoryChangesPublication } from "./stage-publication";
import { armMemoryRetentionAfterPinRelease } from "./stage-retention";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";

export const terminalMemoryRepairHooks: { beforeReclose?: () => Promise<void> } = {};

/** Conflict recording and repair ownership commit together, without a Result witness. */
export async function armTerminalMemoryRepair(
  tx: Tx,
  input: {
    taskId: string;
    projectId: string;
    closureStamp: { kind: "success"; stamp: string };
    heads: readonly MemoryConflictHead[];
  },
): Promise<void> {
  if (!input.heads.length) return;
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, input.taskId));
  if (state?.phase !== "closed" || state.outcome !== "success") throw new LeaseLostError();
  const payload = terminalMemoryRepairPayloadSchema.parse({
    projectId: input.projectId,
    closureStamp: input.closureStamp,
    closedCycle: state.cycle,
    closureCause: state.closureCause,
    heads: input.heads.map(({ stageId, revision, seq }) => ({ stageId, revision, seq })),
    repairCycle: null,
    repairOnly: false,
  });
  await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originCycle: state.cycle,
      originKey: stableTaskEffectOriginKey(
        "terminal_memory_repair",
        `${input.taskId}:${input.closureStamp.stamp}`,
      ),
    },
    preallocateEffectIntents([
      { kind: "terminal_memory_repair", target: input.closureStamp.stamp, payload },
    ]),
  );
  collectMemoryChangesPublication(tx, input.projectId, [input.taskId]);
}

export async function handleTerminalMemoryRepair(
  db: AppDb,
  initialEffect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  if (!initialEffect.leaseToken) return { outcome: "lost_lease" };
  const authority = { effectId: initialEffect.id, leaseToken: initialEffect.leaseToken };
  const leaseRef = { id: authority.effectId, leaseToken: authority.leaseToken };
  let effect = initialEffect;
  let payload = terminalMemoryRepairPayloadSchema.parse(effect.payload);
  const boundary = productionTaskEntityMutationBoundary(db);
  const mutate = async <T>(
    fn: (tx: Tx) => Promise<T>,
    parentTaskId: string | null = null,
  ): Promise<T> =>
    boundary.settle(
      db.transaction(async (tx) => {
        await lockNormalTaskCreation(tx, payload.projectId);
        if (parentTaskId !== null) await acquireGoalChildEntry(tx, effect.taskId, parentTaskId);
        return boundary.mutateInTransaction(tx, effect.taskId, async (tx) => ({
          value: await fn(tx),
          sources: ["tasks", "agents", "task_effects", "pending_agent_inputs"],
        }));
      }),
      [effect.taskId],
    );
  const lockTask = async (tx: Tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, effect.taskId))
      .for("update");
    return state;
  };
  const assertLease = async (tx: Tx) => {
    const owned = await lockActiveEffectLeaseForCommit(tx, leaseRef);
    if (
      owned.outcome !== "applied" ||
      owned.effect.taskId !== effect.taskId ||
      owned.effect.originCycle !== effect.originCycle
    )
      throw new LeaseLostError();
    return owned.effect;
  };
  const retry = async (reason: string | null): Promise<EffectHandlerResult> =>
    mutate(async (tx) => {
      await lockTask(tx);
      const owned = await assertLease(tx);
      const attempts = reason ? owned.retryAttempts + 1 : 0;
      await rearmEffect(tx, effect.id, {
        availableAt: dbNowPlus(
          sql`(${reason ? Math.min(600, 10 * 2 ** Math.min(attempts - 1, 6)) : 10} * interval '1 second')`,
        ),
        changes: {
          leaseToken: null,
          leaseExpiresAt: null,
          attemptState: null,
          retryAttempts: attempts,
          retryFirstFailedAt: reason ? (owned.retryFirstFailedAt ?? new Date()) : null,
          retryLastError: reason,
          lastError: reason,
          retryNotBefore: null,
        },
        predicate: eq(taskEffects.leaseToken, authority.leaseToken),
      });
      collectMemoryChangesPublication(tx, payload.projectId, [effect.taskId]);
      return { outcome: "retry_scheduled" };
    });
  const finish = async (tx: Tx) => {
    await tx
      .update(taskEffects)
      .set({
        state: "succeeded",
        leaseToken: null,
        leaseExpiresAt: null,
        attemptState: "acked",
        lastError: null,
        ...effectRetryReset,
      })
      .where(and(eq(taskEffects.id, effect.id), eq(taskEffects.leaseToken, authority.leaseToken)));
    await armMemoryRetentionAfterPinRelease(tx, effect.taskId);
    collectMemoryChangesPublication(tx, payload.projectId, [effect.taskId]);
  };
  const lease = {
    renew: async (tx?: Tx) => {
      const [row] = await (tx ?? db)
        .update(taskEffects)
        .set({ leaseExpiresAt: sql`clock_timestamp() + ${memoryApplicationLeaseInterval()}` })
        .where(
          and(
            eq(taskEffects.id, effect.id),
            eq(taskEffects.state, "leased"),
            eq(taskEffects.leaseToken, authority.leaseToken),
            gt(taskEffects.leaseExpiresAt, sql`clock_timestamp()`),
          ),
        )
        .returning({ id: taskEffects.id });
      if (!row) throw new LeaseLostError();
    },
  };
  try {
    await lease.renew();
    const [task] = await db.select().from(tasks).where(eq(tasks.id, effect.taskId));
    if (!task || task.projectId !== payload.projectId) return { outcome: "succeeded" };
    const [unresolved] = await db
      .select({ id: memoryStages.id })
      .from(memoryStages)
      .where(and(eq(memoryStages.ownerTaskId, task.id), eq(memoryStages.status, "conflict")))
      .limit(1);
    if (
      payload.repairCycle === null &&
      unresolved !== undefined &&
      (await memoryClosureMatches(db, effect.taskId, payload.closureStamp))
    ) {
      const recipient = await mutate(async (tx) => {
        await lockTask(tx);
        await assertLease(tx);
        return provisionRepairCoordinator(tx, {
          projectId: payload.projectId,
          taskId: effect.taskId,
          closedRepair: authority,
        });
      });
      if (recipient.kind === "unavailable") return await retry(recipient.reason);
      const [agent] = await db.select().from(agents).where(eq(agents.id, recipient.agentId));
      if (!agent) return await retry("Repair coordinator is unavailable");
      if (
        hasConversationRetention(task) ||
        (await db.select().from(taskStates).where(eq(taskStates.taskId, task.id)))[0]
          ?.closureCause === "conversation"
      ) {
        await reopenConversationalTaskForAgent(db, task.id, agent, {
          userId: "",
          source: "system",
          terminalMemoryRepair: authority,
        });
      } else {
        await reopenCompletedTaskForAgent(db, task.id, agent, {
          userId: "",
          source: "system",
          terminalMemoryRepair: authority,
        });
      }
      const [reloaded] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      if (!reloaded || reloaded.leaseToken !== authority.leaseToken) throw new LeaseLostError();
      effect = reloaded;
      payload = terminalMemoryRepairPayloadSchema.parse(effect.payload);
      if (payload.repairCycle === null)
        return await retry("Waiting for successful closure teardown before memory repair reopen");
    }
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
    if (
      state &&
      payload.repairCycle === null &&
      state.cycle === payload.closedCycle + 1 &&
      state.phase !== "closed"
    ) {
      await mutate(async (tx) => {
        const fresh = await lockTask(tx);
        await assertLease(tx);
        if (fresh?.cycle !== state.cycle || fresh.phase === "closed") throw new LeaseLostError();
        payload = { ...payload, repairCycle: state.cycle, repairOnly: false };
        await tx
          .update(taskEffects)
          .set({ payload, originCycle: state.cycle })
          .where(eq(taskEffects.id, effect.id));
        effect = { ...effect, originCycle: state.cycle };
      });
    }
    if (
      !state ||
      task.errorArchivedAt !== null ||
      state.outcome === "abandoned" ||
      state.cycle !== effect.originCycle
    )
      return { outcome: "succeeded" };
    if (state.phase !== "closed" && payload.repairCycle === null) {
      await mutate(async (tx) => {
        await lockTask(tx);
        await assertLease(tx);
        payload = { ...payload, repairCycle: state.cycle, repairOnly: false };
        await tx.update(taskEffects).set({ payload }).where(eq(taskEffects.id, effect.id));
      });
    }
    const conflicts = await db
      .select()
      .from(memoryStages)
      .where(and(eq(memoryStages.ownerTaskId, task.id), eq(memoryStages.status, "conflict")))
      .orderBy(memoryStages.id);
    if (conflicts.length) {
      const unavailable = await mutate(async (tx) => {
        await lockTask(tx);
        const activeHeads = await tx
          .select()
          .from(memoryStages)
          .where(
            and(
              eq(memoryStages.ownerTaskId, task.id),
              inArray(memoryStages.status, ["pending", "conflict"]),
            ),
          )
          .orderBy(memoryStages.id)
          .for("update");
        const owned = await assertLease(tx);
        const currentPayload = terminalMemoryRepairPayloadSchema.parse(owned.payload);
        const heads = activeHeads.filter((head) => head.status === "conflict");
        if (!heads.length) return null;
        const resolvedHeads = currentPayload.heads.flatMap((prior) => {
          const clean = activeHeads.find(
            (head) =>
              head.id === prior.stageId &&
              head.seq === prior.seq &&
              head.status === "pending" &&
              head.revision === prior.revision + 1,
          );
          return clean ? [{ stageId: clean.id, revision: clean.revision, seq: clean.seq }] : [];
        });
        const recipient = await provisionRepairCoordinator(tx, {
          projectId: task.projectId,
          taskId: task.id,
        });
        if (recipient.kind === "unavailable") return recipient.reason;
        const [project] = await tx
          .select({ slug: projects.slug })
          .from(projects)
          .where(eq(projects.id, task.projectId));
        const exactHeads = heads.map((head) => ({
          stageId: head.id,
          revision: head.revision,
          seq: head.seq,
        }));
        const noticeId = stableTaskEffectOriginKey(
          "terminal_memory_notice",
          `${effect.id}:${createHash("sha256").update(JSON.stringify(exactHeads)).digest("hex")}`,
        );
        if (!resolvedHeads.length) {
          const [delivered] = await tx
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .innerJoin(agents, eq(agents.id, recipient.agentId))
            .where(
              and(
                eq(taskEffects.taskId, task.id),
                eq(taskEffects.originCycle, effect.originCycle),
                eq(taskEffects.effectKind, "memory_conflict_materialize"),
                eq(taskEffects.state, "succeeded"),
                eq(taskEffects.attemptState, "acked"),
                eq(taskEffects.target, String(recipient.agentId)),
                sql`${taskEffects.payload}->'heads' = ${JSON.stringify(exactHeads)}::jsonb`,
                sql`${taskEffects.payload}->>'incarnationId' = ${agents.turnIncarnationId}::text`,
                sql`(${taskEffects.payload}->>'executionGeneration')::integer = ${agents.executionGeneration}`,
                notExists(
                  tx
                    .select({ id: pendingAgentInputs.id })
                    .from(pendingAgentInputs)
                    .where(
                      sql`${pendingAgentInputs.id} = ${taskEffects.payload}->>'pendingInputId'`,
                    ),
                ),
              ),
            )
            .limit(1);
          // Exact ACKed files with no held notice remain usable by the same process.
          if (delivered) return null;
        }
        const inserted = await insertPendingAgentInput(
          tx,
          {
            id: ulid(),
            taskId: task.id,
            targetAgentId: recipient.agentId,
            notificationId: noticeId,
            kind: "memory_repair_notice",
            payload: formatMemoryConflictMessage("terminal", {
              seqs: heads.map((head) => ({
                seq: head.seq,
                categories: head.conflict?.categories ?? [],
                path: `$UNC_AGENT_DIR/${project?.slug ?? task.projectId}/mem/${String(head.seq)}.md`,
                currentDescription: head.conflict?.current?.description,
                proposedDescription: head.description,
              })),
            }),
          },
          { emit: { kind: "memory_repair_notice" } },
          { ignoreConflict: true, memoryRepair: true },
        );
        const pending =
          inserted.row ??
          (
            await tx
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.notificationId, noticeId))
              .limit(1)
          )[0];
        if (!pending || pending.taskId !== task.id || pending.targetAgentId !== recipient.agentId)
          throw new Error("Terminal memory repair notice recipient changed");
        await armMemoryConflictMaterialize(tx, {
          taskId: task.id,
          pendingInputId: pending.id,
          recipientAgentId: recipient.agentId,
          heads: exactHeads,
        });
        await supersedeMemoryConflictNoticesAfterManagerRepair(tx, {
          taskId: task.id,
          replacementPendingInputId: pending.id,
          resolvedHeads,
          unresolvedHeads: exactHeads,
        });
        await assertLease(tx);
        await tx
          .update(taskEffects)
          .set({ payload: { ...currentPayload, heads: exactHeads } })
          .where(eq(taskEffects.id, effect.id));
        return null;
      });
      return await retry(unavailable);
    }
    const owners = await memoryVisibleOwnerTaskIds(db, task.projectId, task.id);
    const destination = owners[1] ? { goalTaskId: owners[1] } : ("shared" as const);
    const assertOwner = async (tx: Tx) => {
      await assertLease(tx);
      const [current] = await tx.select().from(taskStates).where(eq(taskStates.taskId, task.id));
      if (
        current?.cycle !== effect.originCycle ||
        current.outcome === "abandoned" ||
        current.outcome === "error"
      )
        throw new LeaseLostError();
    };
    const analysis = await analyzeTaskMemoryHeads(db, {
      ownerTaskId: task.id,
      destination,
      lease,
      mode: "direct",
    });
    const published = analysis.conflicts.length
      ? { status: "conflict" as const, conflicts: analysis.conflicts }
      : await publishTaskMemoryHeads(db, {
          ownerTaskId: task.id,
          destination,
          lease,
          assertOwner,
          accepted: analysis.accepted,
          noops: analysis.noops,
        });
    if (published.status === "conflict") {
      await mutate(async (tx) => {
        await lockTask(tx);
        await assertOwner(tx);
        await recordMemoryConflicts(tx, { ownerTaskId: task.id, conflicts: published.conflicts });
      });
      return await retry(null);
    }
    const settled = await mutate(
      async (tx) => {
        const currentState = await lockTask(tx);
        const owned = await assertLease(tx);
        const currentPayload = terminalMemoryRepairPayloadSchema.parse(owned.payload);
        if (await hasUnsettledHeads(tx, task.id)) return false;
        await retractObsoleteMemoryConflictNotices(tx, task.id);
        if (
          currentPayload.repairOnly &&
          currentState?.phase !== "closed" &&
          currentState?.cycle === currentPayload.repairCycle
        ) {
          const [pending] = await tx
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, task.id))
            .limit(1);
          if (pending) return false;
          await terminalMemoryRepairHooks.beforeReclose?.();
          await runGuardedTerminalCommand(tx, {
            taskId: task.id,
            commandId: `terminal-memory-repair:${effect.id}`,
            expectedCycle: currentState.cycle,
            ingress: "effect_callback",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: {
              type: "close",
              fromPhase: currentState.phase,
              closure: { outcome: "success", cause: currentPayload.closureCause },
            },
            terminalEvidence: {
              kind: "effect_callback",
              effectId: effect.id,
              leaseToken: authority.leaseToken,
            },
          });
        }
        await finish(tx);
        return true;
      },
      payload.repairOnly ? task.parentTaskId : null,
    );
    return settled ? { outcome: "settled" } : await retry(null);
  } catch (error) {
    if (error instanceof LeaseLostError) return { outcome: "lost_lease" };
    if (
      error instanceof AccountDeletionStartedError ||
      error instanceof ProjectDeletionStartedError
    )
      return { outcome: "compensated", error: error.code };
    return await retry(error instanceof Error ? error.message : String(error));
  }
}
