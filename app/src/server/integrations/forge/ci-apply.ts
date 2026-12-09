import type { RepoProject } from "@/server/engine/repo";
import type { Tx } from "@/server/task-state/tx";
import type { CiSettlement } from "@/server/git/ci-settlement";
import {
  handleCheckCompletedInTransaction,
  handleCheckStartedInTransaction,
  handleCheckClearedInTransaction,
} from "./artifact-state";
import { emptyWebhookCoreResult } from "./state-result";

/** Caller owns source/project then task/state/artifact locks and exact-head fences. */
export async function applyRecoveredCiSettlements(
  tx: Tx,
  project: RepoProject,
  artifact: { prNumber: number; headSha: string },
  settlements: readonly CiSettlement[],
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
  return result;
}
