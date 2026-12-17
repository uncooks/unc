import type {
  TasklessExpiryCandidate,
  TasklessExpiryGuards,
} from "@/server/scheduler/taskless-expiry";
import { lockRemoteCoverage } from "@/server/git/remote-connection";
import { lockedCiOwners } from "./ci-pinned-owners";
import { eq, sql } from "drizzle-orm";
import { forgeCiHeadStates } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { lockCiHeadIdentity } from "./ci-demand";
import { filterLiveCiAttempts } from "./ci-attempt-liveness";
import { ciHandoffTaskIds } from "./ci-handoff";

export async function expireForgeCiHead(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
  pinned = false,
): Promise<boolean> {
  const [id] = candidate.keys;
  if (!id) return false;
  const [snapshot] = await tx.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, id));
  if (!snapshot) return false;
  if (pinned) {
    await lockRemoteCoverage(tx, snapshot.accountId);
    const { liveWitness, retentionIds } = await lockedCiOwners(tx, snapshot, true);
    if (liveWitness || retentionIds.length) return false;
  }
  await lockCiHeadIdentity(tx, snapshot);
  if (!(await guards.lock())) return false;
  const [head] = await tx.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, id));
  if (!head) return false;
  if (pinned) {
    const pending =
      await tx.execute(sql`SELECT 1 FROM integration_inbox i JOIN integration_inbox_deliveries d ON d.inbox_id=i.id
      WHERE i.account_id=${snapshot.accountId} AND i.access_target#>>'{frozen,mode}'='pinned_machine' AND i.access_target#>>'{frozen,head}'=${id}
      AND d.status<>'settled' LIMIT 1`);
    if (pending.rows.length || head.pendingAttempts.length) return false;
  }
  const repaint = await ciHandoffTaskIds(tx, head);
  const pendingAttempts = await filterLiveCiAttempts(tx, head.pendingAttempts, head.headSha);
  if (!(await guards.delete())) return false;
  if (pendingAttempts.length > 0) {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The identity fence protects the replacement and each task's changed source is declared at commit.
    await tx.insert(forgeCiHeadStates).values({
      accountId: head.accountId,
      provider: head.provider,
      host: head.host,
      forgeRepoId: head.forgeRepoId,
      headSha: head.headSha,
      authority: head.authority,
      candidateAuthorities: head.candidateAuthorities,
      projectIds: [...new Set(pendingAttempts.map(({ projectId }) => projectId))].sort(),
      pendingAttempts,
      dueAt: sql`clock_timestamp() + interval '30 seconds'`,
    });
  }
  for (const taskId of repaint)
    await declareTaskEntitySources(tx, taskId, ["forge_ci_head_states"]);
  return true;
}
