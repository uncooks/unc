import { deriveCiState, isCiAllGreen } from "@/lib/ci-status";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { ArtifactRefData } from "@/server/db/json-types";
import { forgeCiHeadStates, projects, tasks } from "@/server/db/schema";
import { forgeSourceSchema } from "@/server/git/source-authority-schema";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";

/** Webhook badges are presentation; readiness requires a fresh repository/head API inventory. */
export async function readAuthoritativeCiReadiness(
  db: AppDb | Tx,
  taskId: string,
  refData: ArtifactRefData,
  anchor: Date,
  now: Date,
): Promise<boolean> {
  if (refData.merge_conflict === "true" || refData.merge_conflict === "checking") return false;
  const [project] = await db
    .select({ accountId: projects.accountId, repoUrl: projects.repoUrl })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));
  if (!project) return false;
  if (!project.repoUrl || Object.keys(refData).length === 0) {
    const ci = deriveCiState(refData);
    return (
      !ci.hasRunning &&
      !ci.hasFailure &&
      (isCiAllGreen(ci) || now.getTime() - anchor.getTime() >= REVIEW_RELEASE_GRACE_MS)
    );
  }
  const source = forgeSourceSchema.safeParse(refData.repository);
  if (!source.success || typeof refData.headSha !== "string") return false;
  const [head] = await db
    .select()
    .from(forgeCiHeadStates)
    .where(
      and(
        eq(forgeCiHeadStates.accountId, project.accountId),
        eq(forgeCiHeadStates.provider, source.data.provider),
        eq(forgeCiHeadStates.host, source.data.host),
        eq(forgeCiHeadStates.forgeRepoId, source.data.forgeRepoId),
        eq(forgeCiHeadStates.headSha, refData.headSha.toLowerCase()),
      ),
    )
    .for("share");
  if (!head || head.coveredDemandRevision !== head.demandRevision) return false;
  return (
    head.inventoryStatus === "passed" ||
    (head.inventoryStatus === "empty" &&
      now.getTime() - anchor.getTime() >= REVIEW_RELEASE_GRACE_MS)
  );
}
