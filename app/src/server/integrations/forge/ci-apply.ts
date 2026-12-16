import type { RepoProject } from "@/server/engine/repo";
import type { Tx } from "@/server/task-state/tx";
import type { CiSettlement } from "@/server/git/ci-settlement";
import {
  handleCheckCompletedInTransaction,
  handleCheckStartedInTransaction,
  handleCheckClearedInTransaction,
  insertSettledCheckEvent,
} from "./artifact-state";
import { emptyWebhookCoreResult } from "./state-result";

/**
 * Caller owns source/project then task/state/artifact locks and exact-head fences.
 *
 * `settledFingerprint` is set when the inventory behind `settlements` is a
 * settled GitHub head: its completed settlements then become the head's single
 * chat settle event, once per witness artifact and inventory fingerprint.
 */
export async function applyRecoveredCiSettlements(
  tx: Tx,
  project: RepoProject | import("./artifact-state").ExactCheckTarget,
  artifact: { id: string; taskId: string; prNumber: number; headSha: string },
  settlements: readonly CiSettlement[],
  settledFingerprint: string | null = null,
) {
  const result = emptyWebhookCoreResult();
  for (const settlement of settlements) {
    const target = { prNumber: artifact.prNumber, headSha: artifact.headSha };
    const core =
      settlement.kind === "completed"
        ? await handleCheckCompletedInTransaction(tx, project, { ...target, ...settlement })
        : settlement.kind === "running"
          ? await handleCheckStartedInTransaction(tx, project, { ...target, ...settlement })
          : await handleCheckClearedInTransaction(tx, project, { ...target, ...settlement });
    result.publications.events.push(...core.publications.events);
    result.publications.taskIds.push(...core.publications.taskIds);
    result.publications.terminalResults.push(...core.publications.terminalResults);
    result.effectIds.push(...core.effectIds);
  }
  if (settledFingerprint !== null) {
    const completed = settlements.flatMap((settlement) =>
      settlement.kind === "completed" ? [settlement] : [],
    );
    const succeeded = completed.flatMap((settlement) => settlement.succeeded);
    const failed = completed.flatMap((settlement) => settlement.failed);
    if (succeeded.length || failed.length) {
      const row = await insertSettledCheckEvent(tx, {
        taskId: artifact.taskId,
        prNumber: artifact.prNumber,
        headSha: artifact.headSha,
        succeeded,
        failed,
        dedupeKey: `ci-settle:${artifact.id}:${settledFingerprint}`,
      });
      if (row) result.publications.events.push(row);
    }
  }
  return result;
}
