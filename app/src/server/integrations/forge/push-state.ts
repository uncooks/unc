import { artifacts, tasks, taskStates } from "@/server/db/schema";
import { projectForgeSource } from "@/server/git/source-authority";
import {
  applyMergeabilityStatusInTransaction,
  updateWebhookArtifactInTransaction,
} from "./artifact-state";
import { emptyWebhookCoreResult, type WebhookCoreResult } from "./state-result";
import { newMergeabilityEpisode } from "@/server/engine/mergeability-state";
import type { Tx } from "@/server/task-state/tx";
import { and, asc, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { authorizesPrArtifactRepository } from "@/server/engine/pr-artifact-repository";
import { armPrReconcile } from "@/server/engine/pr-reconcile";
import { requireRepo, type RepoProject } from "@/server/engine/repo";
import { taskBaseBranch } from "@/server/engine/runtime-pinning";

/** Push hooks only arm work. The provider computes every PR's current state. */
export async function ingestPushInTransaction(
  tx: Tx,
  project: RepoProject,
  branch: string,
): Promise<WebhookCoreResult> {
  const result = emptyWebhookCoreResult();
  const repo = requireRepo(project);
  const siblings = await tx
    .select({ artifact: artifacts, task: tasks })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(eq(tasks.projectId, project.id), eq(artifacts.type, "pr"), isNull(taskStates.outcome)),
    )
    .orderBy(asc(tasks.id), asc(artifacts.id));
  const source = await projectForgeSource(tx, project);
  for (const { artifact, task } of siblings) {
    if (artifact.prNumber === null || !source || !authorizesPrArtifactRepository(artifact, source))
      continue;
    if (artifact.refData.headBranch === branch)
      await armPrReconcile(tx, project, { prNumber: artifact.prNumber });
    if (taskBaseBranch(task, repo) !== branch && artifact.refData.headBranch !== branch) continue;
    if (!project.nudgeOnMergeConflict) {
      // Merge-command recovery still needs fresh evidence when notices are hidden.
      await updateWebhookArtifactInTransaction(
        tx,
        artifact,
        `push-invalidation:${branch}:${ulid()}`,
        (data) => {
          const next = { ...newMergeabilityEpisode(data, taskBaseBranch(task, repo)) };
          delete next.merge_conflict;
          delete next.merge_conflict_err;
          return next;
        },
      );
      continue;
    }
    const core = await applyMergeabilityStatusInTransaction(tx, project, artifact, "checking", {
      prNumber: artifact.prNumber,
      targetBranch: taskBaseBranch(task, repo),
    });
    result.publications.events.push(...core.publications.events);
    result.effectIds.push(...core.effectIds);
  }
  return result;
}
