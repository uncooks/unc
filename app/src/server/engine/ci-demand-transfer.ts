import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { AppDb } from "@/server/db/client";
import type { ArtifactRefData } from "@/server/db/json-types";
import { artifacts, projects, taskStates, tasks } from "@/server/db/schema";
import { connectionReadySql } from "@/server/git/connection";
import { and, asc, eq, gt, isNotNull, ne, or, sql } from "drizzle-orm";
import { demandArtifactCi } from "@/server/integrations/forge/ci-demand";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";

export interface CiReconcileCandidate {
  artifactId: string;
  taskId: string;
  projectId: string;
  prNumber: number;
  prUrl: string | null;
  refData: ArtifactRefData;
  ciReconcileHead: string | null;
}

/**
 * One keyset page of PR artifacts with a `ci_*` check still `running`, on a
 * non-closed task of a repo-backed project, ordered by artifact id. The first
 * jsonpath repeats `artifacts_task_running_ci_idx`'s predicate so the planner
 * can use it; the second drops rows whose only in-flight flag is
 * `merge_conflict: checking`.
 */
export async function selectCiReconcileCandidates(
  db: AppDb,
  page: { afterId: string | null; limit: number; artifactId?: string },
): Promise<CiReconcileCandidate[]> {
  const rows = await db
    .select({
      artifactId: artifacts.id,
      taskId: artifacts.taskId,
      projectId: tasks.projectId,
      prNumber: artifacts.prNumber,
      prUrl: artifacts.prUrl,
      refData: artifacts.refData,
      ciReconcileHead: artifacts.ciReconcileHead,
    })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(artifacts.type, "pr"),
        page.artifactId === undefined ? undefined : eq(artifacts.id, page.artifactId),
        or(
          isNotNull(artifacts.ciReconcileHead),
          and(
            sql`jsonb_path_exists(
          ${artifacts.refData},
          '$.keyvalue() ? (((@.key like_regex "^ci_") && !(@.key like_regex "_err$") && @.value == "running") || (@.key == "merge_conflict" && @.value == "checking"))'
        )`,
            sql`jsonb_path_exists(
          ${artifacts.refData},
          '$.keyvalue() ? ((@.key like_regex "^ci_") && !(@.key like_regex "_err$") && @.value == "running")'
        )`,
          ),
        ),
        isNotNull(artifacts.prNumber),
        ne(taskStates.phase, "closed"),
        isNotNull(projects.repoUrl),
        connectionReadySql(),
        page.afterId === null ? undefined : gt(artifacts.id, page.afterId),
      ),
    )
    .orderBy(asc(artifacts.id))
    .limit(page.limit);
  return rows.flatMap((row) => (row.prNumber === null ? [] : [{ ...row, prNumber: row.prNumber }]));
}

/** Bounded compatibility transfer for persisted artifact demand; never reads the provider. */
export async function transferArtifactCiDemand(
  db: AppDb,
  artifactId: string,
  _now?: Date,
  claimToken?: string,
): Promise<DueWorkOutcome> {
  await db.transaction(async (tx) => {
    const [target] = await tx
      .select({ taskId: artifacts.taskId })
      .from(artifacts)
      .where(eq(artifacts.id, artifactId));
    if (!target) return;
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, target.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ id: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, target.taskId))
      .for("update");
    const [artifact] = await tx
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, artifactId))
      .for("update");
    if (!artifact || (claimToken && artifact.ciClaimToken !== claimToken)) return;
    if (!(await demandArtifactCi(tx, artifactId))) return;
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Transfer acknowledges only legacy scheduling metadata, atomically with aggregate demand.
    await tx
      .update(artifacts)
      .set({ ciNextCheckAt: null, ciReconcileHead: null })
      .where(eq(artifacts.id, artifactId));
  });
  return { next: null };
}
