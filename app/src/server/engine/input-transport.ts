import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { checkRetainedAccess } from "@/server/git/remote-connection";
import { machineGuard, machineAdmission } from "@/server/integrations/forge/machine-progress";
import { asError } from "@/server/tracing";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql, getColumns, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs as inputs,
  tasks,
  taskInputMailbox as mail,
  taskStates,
  type InputTransportAttempt,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { RoutingRefusal } from "@/server/integrations/routing/settlement-errors";
import {
  checkMailOwner,
  prepareMailAuthority,
  retireParkedInput,
  wakeMailHead,
  scalarRequeueSql,
  wakeScalarSuccessors,
} from "@/server/integrations/routing/owed-input";
import {
  ForgeStartDenied,
  lockForgeStart,
  prepareForgeStart,
} from "@/server/integrations/forge/start-authority";
import { renderFrozenDocumentManifest } from "./document-manifest";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
  consumeDeliveredInput,
} from "./pending-input-outbox";

type Row = typeof inputs.$inferSelect;
type Attempt = InputTransportAttempt;
export function transportGuard(row: Row) {
  const g = row.dispatchGuard;
  return g?.kind === "integration_input" || g?.kind === "forge_assignment" ? g : null;
}

// Scalar ownership changes only when a staged obligation has actually joined the queue.
function mixed(taskId: string | typeof inputs.taskId) {
  return sql`exists(select from task_input_mailbox m where m.task_id=${taskId} and m.presentation->'obligation' is not null and (m.drained_at is null or exists(select from pending_agent_inputs x where x.task_id=m.task_id and x.integration_delivery_id=m.delivery_id offset 0)) offset 0)`;
}
export function scalarRecoveryAllowed() {
  return sql`not (coalesce(${inputs.dispatchGuard}->>'kind'='forge_assignment',false) or (coalesce(${inputs.dispatchGuard}->>'kind'='integration_input',false) and (${inputs.dispatchGuard}->>'staged'='true' or (not ${scalarRequeueSql(sql`${inputs.dispatchGuard}`)} and ${mixed(inputs.taskId)}))))`;
}
async function ownership(tx: Tx, row: Row) {
  const [status] = await tx
    .select({
      joined: mixed(row.taskId).mapWith(Boolean),
      waiting: sql<boolean>`exists(select from integration_inbox_deliveries d
          join integration_inbox i on i.id=d.inbox_id
          where d.status='pending' and i.access_target#>>'{frozen,mode}'='remote_ingress'
          and (i.access_target#>>'{frozen,routing,owner,taskId}'=${row.taskId}
            or (d.failure_owner_task_id=${row.taskId} and d.routing_trace @> '[{"step":"deferred","reason":"scalar_predecessor"}]'::jsonb)))`,
    })
    .from(tasks)
    .where(eq(tasks.id, row.taskId));
  return status;
}
async function lockTask(tx: Tx, taskId: string) {
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
}
async function lockedInput(tx: Tx, row: Row) {
  await lockTask(tx, row.taskId);
  const [live] = await tx
    .select()
    .from(inputs)
    .where(and(eq(inputs.taskId, row.taskId), eq(inputs.id, row.id)))
    .for("update");
  return live;
}

type Check = (tx: Tx) => Promise<boolean>;
type Prepared = (tx: Tx) => Promise<Check>;
const denied = () => Promise.resolve(false);
function permanent(error: Error) {
  if (
    error instanceof CoverageChangedError ||
    error instanceof ForgeStartDenied ||
    error instanceof RoutingRefusal
  )
    return denied;
  throw error;
}
/** Prepare externally, take the remote prefix, then compare the evidence under the task lock. */
export async function prepareInputAuthority(
  db: AppDb,
  row: Row,
  generation: number,
): Promise<Prepared | null> {
  const guard = transportGuard(row);
  if (machineGuard(row)) return (tx) => machineAdmission(tx, row);
  let prepare: Prepared;
  try {
    if (
      row.kind === "task_assignment" &&
      row.notificationId?.startsWith("first-start-assignment:")
    ) {
      const [task] = await db.select().from(tasks).where(eq(tasks.id, row.taskId));
      if (!task?.integrationProvenance?.forgeStart && guard?.kind !== "forge_assignment")
        return null;
      const prepared = task && (await prepareForgeStart(db, task));
      prepare = async (tx) => {
        const predicate =
          prepared && (await lockForgeStart(tx, row.taskId, prepared.key, prepared));
        return async (tx) => {
          const [live] = await tx.select().from(tasks).where(eq(tasks.id, row.taskId));
          const a = live?.integrationProvenance?.forgeAssignment;
          return !!(
            live &&
            predicate?.(live) &&
            a &&
            !a.refused &&
            !live.initialAssignmentHandedOffAt &&
            guard?.kind === "forge_assignment" &&
            guard.deliveryId === prepared?.key.deliveryId &&
            guard.executionGeneration === generation &&
            a.executionGeneration === generation &&
            a.pendingId === row.id &&
            a.agentId === row.targetAgentId &&
            a.notificationId === row.notificationId &&
            a.payload === row.payload &&
            isDeepStrictEqual(a.documentManifest, row.documentManifest)
          );
        };
      };
    } else if (
      row.kind === "integration_delivery" &&
      (guard?.kind !== "integration_input" || guard.staged)
    ) {
      const [entry] = row.integrationDeliveryId
        ? await db
            .select()
            .from(mail)
            .where(and(eq(mail.taskId, row.taskId), eq(mail.deliveryId, row.integrationDeliveryId)))
        : [];
      if (!entry?.presentation?.obligation && !guard) return null;
      if (
        !entry ||
        guard?.kind !== "integration_input" ||
        entry.id !== guard.slotId ||
        entry.deliveryId !== guard.deliveryId
      )
        return () => Promise.resolve(denied);
      const bind = await prepareMailAuthority(db, entry);
      prepare = async (tx) => {
        const proof = await bind(tx);
        return async (tx) => {
          const [live] = await tx.select().from(mail).where(eq(mail.id, entry.id)).for("share");
          if (!live || !isDeepStrictEqual(live, entry))
            throw new Error("Pending mailbox ownership changed");
          await checkMailOwner(tx, row.taskId, proof);
          return (
            !!live.drainedAt &&
            row.notificationId === "integration:" + entry.deliveryId &&
            renderFrozenDocumentManifest(entry.payload, row.documentManifest ?? []) === row.payload
          );
        };
      };
    } else if (
      guard?.kind === "forge_assignment" ||
      (guard?.kind === "integration_input" && guard.staged)
    )
      return () => Promise.resolve(denied);
    else return null;
  } catch (error) {
    const check = permanent(asError(error));
    return () => Promise.resolve(check);
  }
  return async (tx) => {
    try {
      const verify = await prepare(tx);
      return async (writer) => {
        try {
          if (!(await verify(writer))) return false;
          await checkRetainedAccess(writer);
          return true;
        } catch (error) {
          return permanent(asError(error))();
        }
      };
    } catch (error) {
      return permanent(asError(error));
    }
  };
}
export async function retireUnsent(tx: Tx, row: Row) {
  await terminallyRemovePendingInput(tx, {
    identity: pendingInputTerminalRemovalIdentity(row),
    reason: "dropped",
    cause: "refused",
    restoreCoveredNotices: true,
    runtimeCopySettled: true,
  });
}

export async function blockedByEarlierInput(tx: Tx, row: Row) {
  const guard = transportGuard(row);
  // Rebuilt assignments can have a newer timestamp than mail waiting for them.
  if (!guard || guard.kind === "forge_assignment") return false;
  const scope = !guard.staged ? await ownership(tx, row) : null;
  if (scope && !scope.joined) return false;
  const [prior] = await tx
    .select({ id: inputs.id })
    .from(inputs)
    .where(
      and(
        eq(inputs.taskId, row.taskId),
        sql`${inputs.id}<>${row.id} and (${inputs.dispatchGuard}->>'kind'='forge_assignment' or (${inputs.kind}='integration_delivery' and (${inputs.createdAt},${inputs.id}) < (cast(${row.createdAt.toISOString()} as timestamptz),${row.id})))`,
      ),
    )
    .limit(1);
  if (prior) return true;
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, row.taskId));
  const assignment = task?.integrationProvenance?.forgeAssignment;
  return !!assignment && !assignment.refused && !task.initialAssignmentHandedOffAt;
}

export async function claimGuard(
  tx: Tx,
  row: Row,
  attempt: Omit<Attempt, "phase" | "taskId" | "agentId" | "pendingId" | "deadline">,
) {
  const guard = transportGuard(row);
  if (!guard) return row.dispatchGuard;
  const deadline = new Date((await dueWorkTime(tx)).getTime() + 60_000).toISOString();
  return {
    ...guard,
    ...(guard.kind === "integration_input" && guard.attempt?.phase === "possible_send"
      ? { prior: guard.attempt }
      : {}),
    attempt: {
      ...attempt,
      phase: "pre_frame" as const,
      taskId: row.taskId,
      agentId: row.targetAgentId,
      pendingId: row.id,
      deadline,
    },
  };
}
function matches(row: Row, a: Attempt) {
  return (
    a.pendingId === row.id &&
    a.agentId === row.targetAgentId &&
    a.taskId === row.taskId &&
    a.incarnation === row.sentSpawnIncarnationId &&
    a.attemptId === row.deliveryAttemptId
  );
}
export async function checkpointInput(db: AppDb, row: Row) {
  if (!transportGuard(row)) return true;
  return db.transaction(async (tx) => {
    const live = await lockedInput(tx, row);
    if (!live) return false;
    const guard = transportGuard(live);
    const a = guard?.attempt;
    if (
      !guard ||
      !a ||
      !matches(live, a) ||
      a.phase !== "pre_frame" ||
      !isDeepStrictEqual(a, transportGuard(row)?.attempt)
    )
      return false;
    if (await applyPriorVerdict(tx, live)) return false;
    const updated = await tx
      .update(inputs)
      .set({
        dispatchGuard: {
          ...guard,
          ...(guard.kind === "integration_input" ? { prior: undefined } : {}),
          attempt: { ...a, phase: "possible_send" },
        },
      })
      .where(eq(inputs.id, row.id))
      .returning({ id: inputs.id });
    return updated.length === 1;
  });
}
export function checkpointMatches(live: Row, claim: Row) {
  const guard = transportGuard(claim);
  if (!guard) return true;
  const attempt = transportGuard(live)?.attempt;
  return (
    !!attempt &&
    matches(live, attempt) &&
    isDeepStrictEqual(attempt, { ...guard.attempt, phase: "possible_send" })
  );
}

export async function afterDisposition(tx: Tx, row: Row, parked: boolean) {
  if (parked) return;
  if (!row.integrationDeliveryId) {
    await requestDispatch(tx, transportGuard(row)?.attempt?.runtimeId);
    return;
  }
  const guard = transportGuard(row);
  if (guard?.kind === "integration_input" && guard.staged) {
    await tx.execute(
      sql`update integration_subjects set pending_input_id=null where task_id=${row.taskId} and pending_input_id=${row.id}`,
    );
    await tx.execute(
      sql`update integration_inbox_deliveries set pending_input_id=null where task_id=${row.taskId} and pending_input_id=${row.id}`,
    );
  }
  if (guard && !machineGuard(row)) await retireParkedInput(tx, row.integrationDeliveryId);
  const resumed = await wakeScalarSuccessors(tx, row.taskId);
  if (!guard && !resumed) return;
  await wakeMailHead(tx, row.taskId);
  await requestDispatch(tx, transportGuard(row)?.attempt?.runtimeId);
}

async function settle(tx: Tx, row: Row, a: Attempt, verdict: "started" | "dropped") {
  if (verdict === "started" && matches(row, a)) {
    return consumeDeliveredInput(tx, {
      agentId: a.agentId,
      executionGeneration: a.executionGeneration,
      deliveryAttemptId: a.attemptId,
      spawnIncarnationId: a.incarnation,
    });
  }
  return (
    await terminallyRemovePendingInput(tx, {
      identity: pendingInputTerminalRemovalIdentity(row),
      reason: verdict === "started" ? "consumed" : "dropped",
      runtimeCopySettled: true,
      ...(verdict === "dropped"
        ? { cause: "refused" as const, restoreCoveredNotices: true as const }
        : {}),
    })
  ).removed;
}
export async function applyPriorVerdict(tx: Tx, row: Row, admitting = false) {
  const guard = transportGuard(row);
  if (guard?.kind !== "integration_input" || guard.staged) return false;
  const a = guard.attempt?.phase === "possible_send" ? guard.attempt : guard.prior;
  if (
    !a?.verdict ||
    a.phase !== "possible_send" ||
    a.taskId !== row.taskId ||
    a.agentId !== row.targetAgentId ||
    a.pendingId !== row.id ||
    guard.deliveryId !== row.integrationDeliveryId ||
    (!admitting && !(await ownership(tx, row))?.waiting)
  )
    return false;
  return settle(tx, row, a, a.verdict);
}

export type TransportReceipt = Pick<
  Attempt,
  "agentId" | "runtimeId" | "executionGeneration" | "incarnation" | "attemptId"
> & { verdict: "started" | "dropped" };
export async function settleTransportReceipt(tx: Tx, receipt: TransportReceipt) {
  const [candidate] = await tx
    .select()
    .from(inputs)
    .where(
      and(
        eq(inputs.targetAgentId, receipt.agentId),
        sql`(${inputs.dispatchGuard}#>>'{attempt,attemptId}'=${receipt.attemptId} or ${inputs.dispatchGuard}#>>'{prior,attemptId}'=${receipt.attemptId})`,
      ),
    );
  if (!candidate) return;
  const row = await lockedInput(tx, candidate);
  if (!row) return;
  const guard = transportGuard(row);
  if (!guard) return;
  const key = guard.attempt?.attemptId === receipt.attemptId ? "attempt" : "prior";
  const a =
    key === "attempt" ? guard.attempt : guard.kind === "integration_input" ? guard.prior : null;
  if (
    a?.phase !== "possible_send" ||
    a.attemptId !== receipt.attemptId ||
    a.pendingId !== row.id ||
    a.agentId !== row.targetAgentId ||
    a.taskId !== row.taskId ||
    a.runtimeId !== receipt.runtimeId ||
    a.executionGeneration !== receipt.executionGeneration ||
    a.incarnation !== receipt.incarnation ||
    a.verdict
  )
    return;
  if (guard.kind === "integration_input" && !guard.staged) {
    const scope = await ownership(tx, row);
    if (!scope?.joined && !scope?.waiting) {
      await tx
        .update(inputs)
        .set({ dispatchGuard: { ...guard, [key]: { ...a, verdict: receipt.verdict } } })
        .where(eq(inputs.id, row.id));
      return;
    }
  } else if (!matches(row, a)) return;
  await settle(tx, row, a, receipt.verdict);
}

export async function afterClaimClear(tx: Tx, row: Row) {
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, row.taskId));
  if (state?.phase !== "closed") return;
  if (machineGuard(row) || row.dispatchGuard?.kind === "forge_assignment")
    return retireUnsent(tx, row);
  if (!(await ownership(tx, row))?.joined) return;
  const { rearmIntegrationInputsOnTerminal } =
    await import("@/server/integrations/routing/claim-lifecycle");
  await rearmIntegrationInputsOnTerminal(tx, row.taskId, true);
}

export function preFrameScope(runtimeId?: string | SQL) {
  return sql`${inputs.targetAgentId}=${agents.id} and ${inputs.dispatchClaimedAt} is not null
    and ${inputs.dispatchGuard}#>>'{attempt,phase}'='pre_frame'
    ${runtimeId ? sql`and ${inputs.dispatchGuard}#>>'{attempt,runtimeId}'=${runtimeId}` : sql``}`;
}
export function preFrameDue() {
  return sql`(${inputs.dispatchGuard}#>>'{attempt,deadline}')::timestamptz`;
}
export async function reclaimExpiredFrames(db: AppDb, runtimeId?: string, clock?: Date) {
  const now = await dueWorkTime(db, clock);
  const expired = db
    .select()
    .from(inputs)
    .where(sql`${preFrameScope(runtimeId)} and ${preFrameDue()}<=${now.toISOString()}`)
    .limit(64)
    .as("expired");
  const rows = await db
    .select(getColumns(expired))
    .from(agents)
    .crossJoinLateral(expired)
    .where(runtimeId ? eq(agents.runtimeId, runtimeId) : undefined)
    .limit(64);
  for (const row of rows)
    await db.transaction(async (tx) => {
      const live = await lockedInput(tx, row);
      if (!live) return;
      const a = transportGuard(live)?.attempt;
      if (
        a?.phase !== "pre_frame" ||
        !matches(live, a) ||
        !isDeepStrictEqual(transportGuard(row)?.attempt, a)
      )
        return;
      const { clearPendingInputDispatchClaim } = await import("./delivery");
      await clearPendingInputDispatchClaim(tx, {
        id: row.id,
        deliveryAttemptId: a.attemptId,
        sentSpawnIncarnationId: a.incarnation,
      });
    });
}
