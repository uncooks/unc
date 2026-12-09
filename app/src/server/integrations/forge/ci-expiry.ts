import type {
  TasklessExpiryCandidate,
  TasklessExpiryGuards,
} from "@/server/scheduler/taskless-expiry";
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
): Promise<boolean> {
  const [id] = candidate.keys;
  if (!id) return false;
  const [snapshot] = await tx.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, id));
  if (!snapshot) return false;
  await lockCiHeadIdentity(tx, snapshot);
  if (!(await guards.lock())) return false;
  const [head] = await tx.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, id));
  if (!head) return false;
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
