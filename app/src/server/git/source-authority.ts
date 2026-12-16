import { and, eq, lte, sql } from "drizzle-orm";
import { artifacts, gitPushRequests, projects, tasks } from "@/server/db/schema";
import { currentHistoricalRepositorySource } from "./remote-credentials";
import {
  forgeSourceSchema,
  type ForgeSource,
  type ForgeSourceObservation,
} from "./source-authority-schema";
export type { ForgeSource, ForgeSourceObservation } from "./source-authority-schema";
import { canonicalRepoUrl } from "./repo-url";
import { resolveProjectRepositoryId } from "./connection";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { ConnectionProjectInput } from "./connection";
import type { SourceRepositoryIdentity } from "@/server/db/json-types";

/** Project-independent projection of evidence frozen by a push/publication owner. */
export function frozenForgeSource(repository: SourceRepositoryIdentity): ForgeSource | null {
  if (!repository.forgeRepoId) return null;
  return forgeSourceSchema.parse({
    provider: repository.provider,
    host: new URL(canonicalRepoUrl(repository.repoUrl)).host,
    forgeRepoId: repository.forgeRepoId,
  });
}

/** Paths, PR numbers and SHAs never substitute for immutable provider identity. */
export function sameForgeSource(
  frozen: ForgeSourceObservation | null | undefined,
  observed: ForgeSourceObservation | null | undefined,
): boolean {
  return Boolean(
    frozen &&
    observed &&
    frozen.provider === observed.provider &&
    frozen.host === observed.host &&
    frozen.forgeRepoId === observed.forgeRepoId &&
    (!frozen.pullRequestId ||
      !observed.pullRequestId ||
      frozen.pullRequestId === observed.pullRequestId),
  );
}

/** Caller supplies the project protected by its authenticated source/connection fence. */
export async function projectForgeSource(
  db: AppDb | Tx,
  project: ConnectionProjectInput,
): Promise<(ForgeSource & { repoUrl: string }) | null> {
  const forgeRepoId = await resolveProjectRepositoryId(db, project);
  if (!forgeRepoId || !project.repoUrl || !project.gitProvider) return null;
  return {
    provider: project.gitProvider,
    host: new URL(canonicalRepoUrl(project.repoUrl)).host,
    forgeRepoId,
    repoUrl: project.repoUrl,
  };
}

export { currentHistoricalRepositorySource };

/** @public Caller has authorized the exact artifact. Event URLs cannot establish its historical route. */
export async function currentHistoricalBranchArtifactSource(
  db: AppDb,
  target: { accountId: string; projectId: string; taskId: string; artifactId: string },
) {
  const [artifact] = await db
    .select({
      agentId: artifacts.agentId,
      refData: artifacts.refData,
      createdAt: artifacts.createdAt,
    })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, target.accountId),
        eq(projects.id, target.projectId),
        eq(tasks.id, target.taskId),
        eq(artifacts.id, target.artifactId),
        eq(artifacts.type, "branch-pushed"),
      ),
    );
  if (!artifact || artifact.agentId === null) return null;
  const { branch, sha } = artifact.refData;
  const source = forgeSourceSchema.safeParse(artifact.refData.repository);
  if (!source.success || typeof branch !== "string" || typeof sha !== "string") return null;
  const pushes = await db
    .select({ repoUrl: gitPushRequests.repoUrl, origin: gitPushRequests.origin })
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.taskId, target.taskId),
        eq(gitPushRequests.projectId, target.projectId),
        eq(gitPushRequests.coordinatorAgentId, artifact.agentId),
        eq(gitPushRequests.gitProvider, source.data.provider),
        eq(gitPushRequests.forgeRepoId, source.data.forgeRepoId),
        eq(gitPushRequests.branch, branch),
        sql`lower(${gitPushRequests.headSha}) = ${sha.toLowerCase()}`,
        eq(gitPushRequests.state, "succeeded"),
        lte(gitPushRequests.completedAt, artifact.createdAt),
      ),
    )
    // A request from a different host cannot own this artifact. Do not select
    // an arbitrary winner when more than one historical push could own it.
    .then((rows) =>
      rows.filter((row) => {
        try {
          return new URL(canonicalRepoUrl(row.repoUrl)).host === source.data.host;
        } catch {
          return false;
        }
      }),
    );
  const [push] = pushes;
  if (pushes.length !== 1 || push?.origin !== "ssh") return null;
  return currentHistoricalRepositorySource(db, target, {
    gitProvider: source.data.provider,
    repoId: source.data.forgeRepoId,
    repoUrl: push.repoUrl,
  });
}
