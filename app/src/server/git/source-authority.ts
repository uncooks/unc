import { and, eq, lte, sql } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import {
  artifacts,
  events,
  gitPushRequestOrigins,
  gitPushRequests,
  projects,
  tasks,
} from "@/server/db/schema";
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

/** The event identifies the artifact, never its repository. */
export async function currentHistoricalBranchArtifactSource(
  db: AppDb,
  target: {
    accountId: string;
    projectId: string;
    taskId: string;
    userId: string;
    membershipId: string;
  },
  item: { artifactId: string } | { eventId: string },
) {
  let artifactId: string;
  let event: { agentId: number; title: string } | undefined;
  if ("eventId" in item) {
    const [row] = await db
      .select({ agentId: events.agentId, payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.id, item.eventId),
          eq(events.taskId, target.taskId),
          eq(events.source, "system"),
          eq(events.eventType, "ArtifactCreated"),
        ),
      );
    if (
      !row ||
      row.agentId === null ||
      row.payload.type !== "ArtifactCreated" ||
      row.payload.artifactType !== "branch-pushed" ||
      !row.payload.artifactId
    )
      return null;
    artifactId = row.payload.artifactId;
    event = { agentId: row.agentId, title: row.payload.title };
  } else artifactId = item.artifactId;

  // Count candidates before checking their source. A conflicting identity
  // must not disappear behind a predicate that selects the preferred push.
  const pushes = await db
    .select({
      agentId: artifacts.agentId,
      title: artifacts.title,
      refData: artifacts.refData,
      projectId: gitPushRequests.projectId,
      origin: gitPushRequests.origin,
      gitProvider: gitPushRequests.gitProvider,
      repoId: gitPushRequests.forgeRepoId,
      repoUrl: gitPushRequests.repoUrl,
      branch: gitPushRequests.branch,
    })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      gitPushRequests,
      and(
        eq(gitPushRequests.taskId, artifacts.taskId),
        eq(gitPushRequests.coordinatorAgentId, artifacts.agentId),
        eq(gitPushRequests.state, "succeeded"),
        lte(gitPushRequests.completedAt, artifacts.createdAt),
        sql`${gitPushRequests.branch} = ${artifacts.refData}->>'branch'`,
        sql`lower(${gitPushRequests.headSha}) = lower(${artifacts.refData}->>'sha')`,
      ),
    )
    .where(
      and(
        eq(projects.accountId, target.accountId),
        eq(projects.id, target.projectId),
        eq(tasks.id, target.taskId),
        eq(artifacts.projectId, target.projectId),
        eq(artifacts.id, artifactId),
        eq(artifacts.type, "branch-pushed"),
      ),
    )
    .limit(2);
  const [push] = pushes;
  if (
    !push ||
    pushes.length !== 1 ||
    push.projectId !== target.projectId ||
    !gitPushRequestOrigins.includes(push.origin) ||
    push.title !== push.branch ||
    push.refData.branch !== push.branch ||
    typeof push.refData.sha !== "string" ||
    !/^[a-f0-9]{40}$/i.test(push.refData.sha) ||
    (event && (event.agentId !== push.agentId || event.title !== push.title))
  )
    return null;
  // A pushed PR head can be any valid Git branch. Never trim a historical ref.
  const branch = normalizeBranchName(push.branch);
  if (!branch.ok || branch.value !== push.branch) return null;
  const source = forgeSourceSchema.safeParse(push.refData.repository);
  if (
    !source.success ||
    source.data.provider !== push.gitProvider ||
    source.data.forgeRepoId !== push.repoId
  )
    return null;
  try {
    if (new URL(canonicalRepoUrl(push.repoUrl)).host !== source.data.host) return null;
  } catch {
    return null;
  }
  const repo = await currentHistoricalRepositorySource(db, target, {
    gitProvider: push.gitProvider,
    repoId: push.repoId,
    repoUrl: push.repoUrl,
  });
  return repo && { ...repo, branch: push.branch };
}
