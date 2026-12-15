import { deriveCiState, isCiAllGreen } from "@/lib/ci-status";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { fullGitShaSchema, type ArtifactRefData } from "@/server/db/json-types";
import { forgeCiHeadStates, projectGitRemotes, projects, tasks } from "@/server/db/schema";
import { forgeSourceSchema } from "@/server/git/source-authority-schema";
import { repositoryCoordinates, sameRepositoryUrl } from "@/server/git/repo-url";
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

/** @public Repository-mode readiness. Pinless Git work never enters scratch grace. */
export async function readRemoteAuthoritativeCiReadiness(
  db: AppDb | Tx,
  taskId: string,
  refData: ArtifactRefData,
  anchor: Date,
  now: Date,
): Promise<boolean> {
  if (refData.merge_conflict === "true" || refData.merge_conflict === "checking") return false;
  const [owner] = await db
    .select({
      accountId: projects.accountId,
      deliveryCode: tasks.deliveryCode,
      codeTarget: tasks.codeTarget,
      remote: {
        id: projectGitRemotes.id,
        state: projectGitRemotes.state,
        repoUrl: projectGitRemotes.repoUrl,
        origin: projectGitRemotes.origin,
        provider: projectGitRemotes.gitProvider,
        repoId: projectGitRemotes.forgeRepoId,
      },
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(
      projectGitRemotes,
      and(
        eq(projectGitRemotes.id, tasks.remoteId),
        eq(projectGitRemotes.projectId, tasks.projectId),
        eq(projectGitRemotes.accountId, projects.accountId),
      ),
    )
    .where(eq(tasks.id, taskId));
  if (!owner) return false;
  if (owner.deliveryCode !== "required" && !owner.codeTarget) {
    const ci = deriveCiState(refData);
    return (
      !ci.hasRunning &&
      !ci.hasFailure &&
      (isCiAllGreen(ci) || now.getTime() - anchor.getTime() >= REVIEW_RELEASE_GRACE_MS)
    );
  }
  const remote = owner.remote;
  const source = forgeSourceSchema.safeParse(refData.repository);
  const sha = fullGitShaSchema.safeParse(
    typeof refData.headSha === "string" ? refData.headSha.toLowerCase() : null,
  );
  if (!remote || remote.state !== "attached" || !remote.repoId || !source.success || !sha.success)
    return false;
  try {
    const repo = repositoryCoordinates(remote.repoUrl);
    const target = owner.codeTarget?.repository;
    if (
      repo.origin !== remote.origin ||
      remote.provider !== source.data.provider ||
      remote.repoId !== source.data.forgeRepoId ||
      new URL(remote.origin).host !== source.data.host ||
      (target &&
        (target.provider !== remote.provider ||
          target.forgeRepoId !== remote.repoId ||
          repositoryCoordinates(target.repoUrl).origin !== remote.origin ||
          !sameRepositoryUrl(target.repoUrl, remote.repoUrl, remote.provider)))
    )
      return false;
  } catch {
    return false;
  }
  const [head] = await db
    .select()
    .from(forgeCiHeadStates)
    .where(
      and(
        eq(forgeCiHeadStates.accountId, owner.accountId),
        eq(forgeCiHeadStates.provider, remote.provider),
        eq(forgeCiHeadStates.host, source.data.host),
        eq(forgeCiHeadStates.forgeRepoId, remote.repoId),
        eq(forgeCiHeadStates.headSha, sha.data),
      ),
    )
    .for("share");
  return (
    !!head &&
    head.coveredDemandRevision === head.demandRevision &&
    (head.inventoryStatus === "passed" ||
      (head.inventoryStatus === "empty" &&
        now.getTime() - anchor.getTime() >= REVIEW_RELEASE_GRACE_MS))
  );
}
