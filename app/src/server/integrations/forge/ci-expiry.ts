import { isDeepStrictEqual } from "node:util";
import { busy, retired } from "@/server/git/forge-recovery";
import {
  TASKLESS_EXPIRY_CUTOFF,
  type TasklessExpiryCandidate,
  type TasklessExpiryGuards,
  type TasklessExpiryOutcome,
} from "@/server/scheduler/taskless-expiry";
import { lockProjectCoverage } from "@/server/git/remote-connection";
import { lockedCiOwners } from "./ci-pinned-owners";
import { eq, sql, type SQL } from "drizzle-orm";
import { forgeCiHeadStates } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { lockCiHeadIdentity } from "./ci-demand";
import { settledCiHead } from "./ci-loop-heads";
import { CI_KEY } from "./machine-inbox";
import { filterLiveCiAttempts } from "./ci-attempt-liveness";
import { ciHandoffTaskIds } from "./ci-handoff";

export async function expireForgeCiHead(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
  _pinned?: true,
): Promise<TasklessExpiryOutcome> {
  try {
    return await tx.transaction((child) => expire(child, candidate, guards));
  } catch (error) {
    if (busy(error) || retired(error)) return observeRefusal(tx, candidate, guards);
    throw error;
  }
}

async function retainedHead(
  tx: Tx,
  head: typeof forgeCiHeadStates.$inferSelect,
  mode: "retain" | "retain-status",
  now: SQL,
) {
  const { liveWitness, retentionIds, loopWitnesses } = await lockedCiOwners(tx, head, mode);
  if (liveWitness || retentionIds.length) return true;
  if (!loopWitnesses.length || settledCiHead(head)) return false;
  // Unfinished work for a create loop has no task to hold it. Only new demand
  // moves `updatedAt`, so retries cannot extend the wait.
  const { rows } = await tx.execute(sql`SELECT 1 FROM ${forgeCiHeadStates}
    WHERE ${forgeCiHeadStates.id}=${head.id}
      AND ${forgeCiHeadStates.updatedAt} > ${now} - ${TASKLESS_EXPIRY_CUTOFF}`);
  return rows.length > 0;
}

/** A held owner or head hides why the head stays. Read the same evidence without locks. */
async function observeRefusal(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  { now }: TasklessExpiryGuards,
): Promise<TasklessExpiryOutcome> {
  const [id] = candidate.keys;
  if (!id) return false;
  const [head] = await tx.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, id));
  if (!head) return "gone";
  if (await retainedHead(tx, head, "retain-status", now)) return "retained";
  const attempts = await filterLiveCiAttempts(tx, head.pendingAttempts, head.headSha);
  return attempts.length ? "retained" : false;
}

async function expire(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<TasklessExpiryOutcome> {
  const [id] = candidate.keys;
  if (!id) return false;
  const [snapshot] = await tx.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, id));
  if (!snapshot) return "gone";
  {
    await lockProjectCoverage(tx, snapshot.accountId, [], { nonWaiting: true });
    if (await retainedHead(tx, snapshot, "retain", guards.now)) return "retained";
  }
  await lockCiHeadIdentity(tx, snapshot, true);
  if (!(await guards.lock())) return observeRefusal(tx, candidate, guards);
  const [head] = await tx.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, id));
  if (!head || !isDeepStrictEqual(head, snapshot)) return observeRefusal(tx, candidate, guards);
  const pendingAttempts = await filterLiveCiAttempts(tx, head.pendingAttempts, head.headSha);
  if (pendingAttempts.length) return "retained";
  {
    const pending =
      await tx.execute(sql`SELECT 1 FROM integration_inbox i JOIN integration_inbox_deliveries d ON d.inbox_id=i.id
      WHERE i.account_id=${snapshot.accountId} AND i.access_target#>>'{frozen,mode}'='pinned_machine' AND i.access_target#>>'{frozen,head}'=${id}
      AND d.status<>'settled' LIMIT 1`);
    if (pending.rows.length) return false;
  }
  const repaint = await ciHandoffTaskIds(tx, head);
  if (!(await guards.delete())) return false;
  // Receipts without a recipient only stop the head from repeating a verdict.
  await tx.execute(sql`DELETE FROM integration_inbox i
    WHERE i.account_id=${snapshot.accountId} AND i.connection_key=${CI_KEY}
      AND i.access_target#>>'{frozen,head}'=${id}
      AND jsonb_array_length(i.access_target#>'{frozen,recipients}')=0
      AND NOT EXISTS (SELECT 1 FROM integration_inbox_deliveries d
        WHERE d.inbox_id=i.id AND d.status<>'settled')`);
  for (const taskId of repaint)
    await declareTaskEntitySources(tx, taskId, ["forge_ci_head_states"]);
  return true;
}
