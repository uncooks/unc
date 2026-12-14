import { OwnerContext, memoizeOwnerValue } from "@/server/task-state/owner-context";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { pendingAgentInputs, taskEffects, taskStates } from "@/server/db/schema";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { LeaseLostError } from "./stage-apply";
import {
  terminalMemoryRepairPayloadSchema,
  type TerminalMemoryRepairAuthority,
} from "./terminal-repair-contract";

/** Admission preflight is advisory; the reopen transaction repeats the exact lease fence. */
export async function terminalMemoryRepairMayReopen(
  db: AppDb | Tx,
  taskId: string,
  authority: TerminalMemoryRepairAuthority,
): Promise<boolean> {
  const [row] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, authority.effectId),
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "terminal_memory_repair"),
        eq(taskEffects.state, "leased"),
        eq(taskEffects.leaseToken, authority.leaseToken),
        sql`${taskEffects.leaseExpiresAt} > clock_timestamp()`,
      ),
    );
  const parsed = terminalMemoryRepairPayloadSchema.safeParse(row?.payload);
  if (!row || !parsed.success || parsed.data.repairCycle !== null) return false;
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
  return (
    state?.phase === "closed" &&
    state.outcome === "success" &&
    state.cycle === parsed.data.closedCycle &&
    row.originCycle === state.cycle &&
    state.phaseChangedAt.toISOString() === parsed.data.closureStamp.stamp
  );
}

/** Called under the task lock in the same transaction as TaskReopened. */
export async function adoptTerminalMemoryRepairCycle(
  tx: Tx,
  taskId: string,
  authority: TerminalMemoryRepairAuthority,
  cycle: number,
): Promise<void> {
  const owned = await lockActiveEffectLeaseForCommit(tx, {
    id: authority.effectId,
    leaseToken: authority.leaseToken,
  });
  if (
    owned.outcome !== "applied" ||
    owned.effect.taskId !== taskId ||
    owned.effect.effectKind !== "terminal_memory_repair"
  )
    throw new LeaseLostError();
  const payload = terminalMemoryRepairPayloadSchema.parse(owned.effect.payload);
  if (
    payload.repairCycle !== null ||
    payload.closedCycle + 1 !== cycle ||
    owned.effect.originCycle !== payload.closedCycle
  )
    throw new LeaseLostError();
  const [pending] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, taskId))
    .limit(1);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- caller holds task lock inside canonical reopen/admission transaction.
  await tx
    .update(taskEffects)
    .set({
      originCycle: cycle,
      payload: { ...payload, repairCycle: cycle, repairOnly: pending === undefined },
    })
    .where(eq(taskEffects.id, authority.effectId));
}

/** Any admitted non-repair work permanently takes over this cycle, including already-running work. */
export async function takeOverTerminalMemoryRepairCycle(tx: Tx, taskId: string): Promise<void> {
  const owners = OwnerContext.bound(tx);
  const state = owners?.held(tx, "taskState", taskId, {
    lock: "none",
    fields: ["cycle", "lastLifecycleEventId"],
  });
  const takeOver = async () => {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- caller holds task lock inside canonical reopen/admission transaction.
    const changed = await tx
      .update(taskEffects)
      .set({ payload: sql`jsonb_set(${taskEffects.payload}, '{repairOnly}', 'false'::jsonb)` })
      .where(
        and(
          eq(taskEffects.taskId, taskId),
          eq(taskEffects.effectKind, "terminal_memory_repair"),
          inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
          sql`${taskEffects.payload}->>'repairOnly' = 'true'`,
        ),
      )
      .returning({ id: taskEffects.id });
    if (changed.length) await declareTaskEntitySources(tx, taskId, ["task_effects"]);
  };
  // A lifecycle transition or savepoint invalidation starts a new admission
  // scope. Inside one scope admitted work permanently owns this repair cycle.
  if (state)
    await memoizeOwnerValue(
      tx,
      owners,
      `repair-takeover:${taskId}:${String(state.cycle)}:${state.lastLifecycleEventId}`,
      takeOver,
    );
  else await takeOver();
}

function terminalMemoryRepairOnlyQuery(db: AppDb | Tx, taskId: string) {
  return db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .innerJoin(taskStates, eq(taskStates.taskId, taskEffects.taskId))
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "terminal_memory_repair"),
        eq(taskEffects.originCycle, taskStates.cycle),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        sql`${taskEffects.payload}->>'repairOnly' = 'true'`,
        sql`(${taskEffects.payload}->>'repairCycle')::integer = ${taskStates.cycle}`,
      ),
    )
    .limit(1);
}

/** Embed the cycle-scoped repair owner check in an existing guard snapshot. */
export function terminalMemoryRepairOnlySql(db: AppDb | Tx, taskId: string) {
  return sql<boolean>`exists (${terminalMemoryRepairOnlyQuery(db, taskId)})`;
}

export async function isTerminalMemoryRepairOnly(db: AppDb | Tx, taskId: string): Promise<boolean> {
  const [row] = await terminalMemoryRepairOnlyQuery(db, taskId);
  return row !== undefined;
}

/** The terminal writer repeats the closure fence under the task and lease locks. */
export async function assertTerminalMemoryRepairClose(
  tx: Tx,
  taskId: string,
  authority: TerminalMemoryRepairAuthority,
  cause: string,
): Promise<void> {
  const owned = await lockActiveEffectLeaseForCommit(tx, {
    id: authority.effectId,
    leaseToken: authority.leaseToken,
  });
  if (
    owned.outcome !== "applied" ||
    owned.effect.taskId !== taskId ||
    owned.effect.effectKind !== "terminal_memory_repair"
  )
    throw new LeaseLostError();
  const payload = terminalMemoryRepairPayloadSchema.parse(owned.effect.payload);
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
  const [pending] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, taskId))
    .limit(1);
  if (
    !payload.repairOnly ||
    payload.closureCause !== cause ||
    payload.repairCycle !== state?.cycle ||
    state.cycle !== owned.effect.originCycle ||
    state.phase === "closed" ||
    pending
  )
    throw new LeaseLostError();
}
