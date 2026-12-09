import { settleTaskResumeLaunchInTransaction } from "@/server/engine/task-pause";
import { agents, taskEffects } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  usableRuntimeSignalOwners,
  type RuntimeSignalLifecycleOwnerRows,
} from "@/server/runtime/signal-owner-rows";
import {
  agentSpawnRepairKey,
  agentSpawnRepairTarget,
} from "@/server/task-state/effects/agent-spawn-identity";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { TaskEffectRow } from "./claim";
import { effectRetryReset } from "./retry-state";
import { sanitizeEffectDiagnostic } from "./sanitize";

export interface RuntimeSpawnEvidence {
  runtimeId: string;
  agentId: number;
  executionGeneration: number;
  spawnIncarnationId: string;
}

/** Settle one spawn or wake effect from runtime-owned process evidence. */
export async function settleExactRuntimeSpawnEffectFromEvidence(
  tx: AppDbOrTx,
  effectId: string,
  evidence: RuntimeSpawnEvidence,
): Promise<boolean> {
  if ("$client" in tx)
    return tx.transaction((inner) =>
      settleExactRuntimeSpawnEffectFromEvidence(inner, effectId, evidence),
    );
  const [owner] = await tx
    .select({
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
    })
    .from(agents)
    .where(eq(agents.id, evidence.agentId))
    .limit(1);
  if (
    owner?.runtimeId !== evidence.runtimeId ||
    owner.executionGeneration !== evidence.executionGeneration ||
    owner.spawnIncarnationId !== evidence.spawnIncarnationId
  )
    return false;
  const [settled] = await tx
    .update(taskEffects)
    .set({
      state: "succeeded",
      capacityWaitedUntil: sql`CASE WHEN ${taskEffects.capacityWaitingSince} IS NOT NULL THEN ${dbNow()} ELSE ${taskEffects.capacityWaitedUntil} END`,
      capacityWaitingSince: null,
      ...effectRetryReset,
      attemptState: "acked",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: null,
      ambiguousAt: null,
      ambiguityDetail: null,
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(taskEffects.id, effectId),
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
        eq(taskEffects.taskId, owner.taskId),
        eq(taskEffects.target, String(evidence.agentId)),
        eq(taskEffects.runtimeId, evidence.runtimeId),
        eq(taskEffects.agentId, String(evidence.agentId)),
        eq(taskEffects.executionGeneration, evidence.executionGeneration),
        eq(taskEffects.spawnIncarnationId, evidence.spawnIncarnationId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .returning({ id: taskEffects.id, taskId: taskEffects.taskId, payload: taskEffects.payload });
  if (settled !== undefined) {
    await requestRuntimeSlotWake(tx, evidence.runtimeId);
  }
  return settled?.id === effectId;
}

/**
 * Settle matching spawn, wake, and closed-follow-up repair effects inside the caller's authority-first owner
 * transaction. The durable agent and effect owner identities must still
 * agree; transport ACKs never call this function. Origin transition/revision/
 * cycle were fenced immediately before send. A later same-phase revision must
 * not prevent exact incarnation evidence from settling an in-flight effect.
 */
export async function settleRuntimeSpawnEffectsFromEvidence(
  tx: AppDbOrTx,
  evidence: RuntimeSpawnEvidence,
  owners?: RuntimeSignalLifecycleOwnerRows,
): Promise<string[]> {
  if ("$client" in tx)
    return tx.transaction((inner) =>
      settleRuntimeSpawnEffectsFromEvidence(inner, evidence, owners),
    );
  const [owner] =
    usableRuntimeSignalOwners(tx, owners) && owners.agent.id === evidence.agentId
      ? [{ ...owners.agent, spawnIncarnationId: owners.agent.turnIncarnationId }]
      : await tx
          .select({
            taskId: agents.taskId,
            runtimeId: agents.runtimeId,
            executionGeneration: agents.executionGeneration,
            spawnIncarnationId: agents.turnIncarnationId,
            pid: agents.pid,
          })
          .from(agents)
          .where(eq(agents.id, evidence.agentId))
          .limit(1);
  if (
    owner?.runtimeId !== evidence.runtimeId ||
    owner.executionGeneration !== evidence.executionGeneration ||
    owner.spawnIncarnationId !== evidence.spawnIncarnationId
  ) {
    return [];
  }

  const eligibleEffectKind =
    owner.pid === null
      ? inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"])
      : or(
          inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
          and(
            eq(taskEffects.effectKind, "db_repair"),
            eq(taskEffects.state, "leased"),
            eq(taskEffects.attemptState, "dispatched"),
            sql`${taskEffects.payload}->>'repairKey' = ${agentSpawnRepairKey(evidence)}`,
          ),
        );

  const settled = await tx
    .update(taskEffects)
    .set({
      state: "succeeded",
      capacityWaitedUntil: sql`CASE WHEN ${taskEffects.capacityWaitingSince} IS NOT NULL THEN ${dbNow()} ELSE ${taskEffects.capacityWaitedUntil} END`,
      capacityWaitingSince: null,
      ...effectRetryReset,
      attemptState: "acked",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: null,
      ambiguousAt: null,
      ambiguityDetail: null,
      updatedAt: dbNow(),
    })
    .where(
      and(
        eligibleEffectKind,
        eq(taskEffects.taskId, owner.taskId),
        or(
          and(
            inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
            eq(taskEffects.target, String(evidence.agentId)),
          ),
          and(
            eq(taskEffects.effectKind, "db_repair"),
            eq(taskEffects.target, agentSpawnRepairTarget(evidence)),
          ),
        ),
        eq(taskEffects.runtimeId, evidence.runtimeId),
        eq(taskEffects.agentId, String(evidence.agentId)),
        eq(taskEffects.executionGeneration, evidence.executionGeneration),
        or(
          eq(taskEffects.spawnIncarnationId, evidence.spawnIncarnationId),
          and(
            eq(taskEffects.effectKind, "db_repair"),
            sql`${taskEffects.spawnIncarnationId} IS NULL`,
          ),
        ),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .returning();
  if (settled.length > 0) {
    await requestRuntimeSlotWake(tx, evidence.runtimeId);
  }
  return settled.map((row) => row.id);
}

/**
 * Lock the open `runtime_spawn`/`runtime_wake` effect that sent this exact
 * process identity. The live-owner unique index admits at most one per
 * agent and generation.
 */
export async function lockOpenRuntimeStartEffect(
  tx: AppDbOrTx,
  owner: RuntimeSpawnEvidence & { taskId: string },
): Promise<TaskEffectRow | undefined> {
  return (await openRuntimeStartEffectQuery(tx, owner).for("update"))[0];
}

/** Unlocked read of {@link lockOpenRuntimeStartEffect}, for decisions rechecked under lock. */
export async function readOpenRuntimeStartEffect(
  db: AppDbOrTx,
  owner: RuntimeSpawnEvidence & { taskId: string },
): Promise<TaskEffectRow | undefined> {
  return (await openRuntimeStartEffectQuery(db, owner))[0];
}

function openRuntimeStartEffectQuery(
  tx: AppDbOrTx,
  owner: RuntimeSpawnEvidence & { taskId: string },
) {
  return tx
    .select()
    .from(taskEffects)
    .where(
      and(
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
        eq(taskEffects.taskId, owner.taskId),
        eq(taskEffects.runtimeId, owner.runtimeId),
        eq(taskEffects.agentId, String(owner.agentId)),
        eq(taskEffects.target, String(owner.agentId)),
        eq(taskEffects.executionGeneration, owner.executionGeneration),
        eq(taskEffects.spawnIncarnationId, owner.spawnIncarnationId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .limit(1);
}

/**
 * Settle a locked start effect `dead` on runtime evidence that its process
 * never started (`SpawnFailed`). A dispatcher still holding the lease then
 * loses its fence and reports `stale`.
 */
export async function killFailedRuntimeStartEffect(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  error: string,
): Promise<boolean> {
  if ("$client" in tx)
    return tx.transaction((inner) => killFailedRuntimeStartEffect(inner, effect, error));
  const [killed] = await tx
    .update(taskEffects)
    .set({
      state: "dead",
      capacityWaitedUntil: sql`CASE WHEN ${taskEffects.capacityWaitingSince} IS NOT NULL THEN ${dbNow()} ELSE ${taskEffects.capacityWaitedUntil} END`,
      capacityWaitingSince: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: sanitizeEffectDiagnostic(error),
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(taskEffects.id, effect.id),
        eq(taskEffects.state, effect.state),
        sql`${taskEffects.spawnIncarnationId} IS NOT DISTINCT FROM ${effect.spawnIncarnationId}`,
      ),
    )
    .returning({ id: taskEffects.id });
  if (killed && effect.runtimeId) {
    await requestRuntimeSlotWake(tx, effect.runtimeId);
    if (effect.executionGeneration !== null && effect.spawnIncarnationId !== null)
      await settleTaskResumeLaunchInTransaction(
        tx,
        {
          agentId: Number(effect.agentId),
          runtimeId: effect.runtimeId,
          executionGeneration: effect.executionGeneration,
          spawnIncarnationId: effect.spawnIncarnationId,
        },
        "permanent_failure",
      );
  }
  return killed !== undefined;
}
