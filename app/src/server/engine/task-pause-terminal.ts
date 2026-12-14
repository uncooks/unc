import { and, eq, inArray, sql } from "drizzle-orm";
import { taskAgentPauseScopes, taskAgentResumeOwners } from "@/server/db/schema";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { Tx } from "@/server/task-state/tx";

/** Terminal owner already holds its process/validation prefix. Release holds, never physical evidence. */
export async function settleTaskPauseOwnersForTerminalInTransaction(tx: Tx, taskId: string) {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Canonical terminal-writers onApplied owns this exact transaction and task/process prefix; reducer publication covers the closing task and affected external owner sources are declared below.
  const scopes = await tx
    .delete(taskAgentPauseScopes)
    .where(eq(taskAgentPauseScopes.taskId, taskId))
    .returning();
  const candidates = await tx
    .select()
    .from(taskAgentResumeOwners)
    .where(
      sql`${taskAgentResumeOwners.taskId}=${taskId} OR ${
        scopes.length
          ? inArray(
              taskAgentResumeOwners.id,
              scopes.map((s) => s.resumeOwnerId),
            )
          : sql`false`
      }`,
    )
    .for("update");
  for (const owner of candidates) {
    const [scope] = await tx
      .select()
      .from(taskAgentPauseScopes)
      .where(eq(taskAgentPauseScopes.resumeOwnerId, owner.id))
      .limit(1);
    if (owner.taskId !== taskId && (owner.state !== "remembered" || scope)) continue;
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Release is inside the canonical terminal owner transaction; external owner publication is declared beside this deletion.
    await tx.delete(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, owner.id));
    await requestRuntimeSlotWake(tx, owner.runtimeId);
    await declareTaskEntitySources(tx, owner.taskId, [
      "task_agent_resume_owners",
      "task_agent_pause_scopes",
    ]);
  }
}

type BoundLaunch = Pick<TaskEffectRow, "id" | "agentId" | "spawnIncarnationId">;

function boundLaunchAgentId(effect: BoundLaunch): number | null {
  const agentId = Number(effect.agentId);
  return Number.isSafeInteger(agentId) && String(agentId) === effect.agentId ? agentId : null;
}

/**
 * A dead bound resume launch can never produce exact spawn settlement: release
 * its hold. Physical occupancy evidence is independent of this row.
 */
export async function releaseDeadTaskResumeLaunchInTransaction(
  tx: Tx,
  effect: BoundLaunch,
): Promise<void> {
  const agentId = boundLaunchAgentId(effect);
  if (agentId === null) return;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Callers settle the dead launch inside its task owner boundary; the released owner's sources are declared below.
  const released = await tx
    .delete(taskAgentResumeOwners)
    .where(
      and(
        eq(taskAgentResumeOwners.agentId, agentId),
        eq(taskAgentResumeOwners.launchEffectId, effect.id),
        eq(taskAgentResumeOwners.state, "launching"),
      ),
    )
    .returning();
  for (const owner of released) {
    await requestRuntimeSlotWake(tx, owner.runtimeId);
    await declareTaskEntitySources(tx, owner.taskId, ["task_agent_resume_owners", "agents.status"]);
  }
}

/** An in-place re-arm moves the bound launch to a new incarnation; the hold follows it exactly. */
export async function rebindTaskResumeLaunchIncarnationInTransaction(
  tx: Tx,
  effect: BoundLaunch,
  spawnIncarnationId: string,
): Promise<void> {
  const agentId = boundLaunchAgentId(effect);
  if (agentId === null || effect.spawnIncarnationId === null) return;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The re-arm runs inside the runtime signal's task owner transaction; the rebound owner's sources are declared below.
  const rebound = await tx
    .update(taskAgentResumeOwners)
    .set({ successorSpawnIncarnationId: spawnIncarnationId })
    .where(
      and(
        eq(taskAgentResumeOwners.agentId, agentId),
        eq(taskAgentResumeOwners.launchEffectId, effect.id),
        eq(taskAgentResumeOwners.state, "launching"),
        eq(taskAgentResumeOwners.successorSpawnIncarnationId, effect.spawnIncarnationId),
      ),
    )
    .returning({ taskId: taskAgentResumeOwners.taskId });
  for (const owner of rebound)
    await declareTaskEntitySources(tx, owner.taskId, ["task_agent_resume_owners"]);
}
