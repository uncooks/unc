import { and, eq } from "drizzle-orm";
import { projects, projectGitRemotes as remotes, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { GitProviderError } from "./errors";
import { projectRepositoryMetadata } from "./project-repository-metadata";
import { forgeSourceSchema } from "./source-authority-schema";
import type { ArtifactRefData } from "@/server/db/json-types";
import type { PinnedExecutionRepository } from "./task-repository";
import { effectiveGitRepoUrl, pullRequestBelongsToRepository } from "./repo-url";
import {
  taskRepositoryFromRemote,
  TaskRepositoryUnavailable,
  type TaskExecutionRepositoryInput,
} from "./task-repository";

export const taskPinColumns = {
  id: tasks.id,
  projectId: tasks.projectId,
  remoteId: tasks.remoteId,
  baseBranch: tasks.baseBranch,
  deliveryCode: tasks.deliveryCode,
  codeTarget: tasks.codeTarget,
  goalTaskId: tasks.goalTaskId,
};
export const remoteIdentityColumns = {
  id: remotes.id,
  accountId: remotes.accountId,
  projectId: remotes.projectId,
  name: remotes.name,
  repoUrl: remotes.repoUrl,
  repoUrlKey: remotes.repoUrlKey,
  origin: remotes.origin,
  gitProvider: remotes.gitProvider,
  forgeRepoId: remotes.forgeRepoId,
  defaultBranch: remotes.defaultBranch,
  state: remotes.state,
  repositoryConflictRevision: remotes.repositoryConflictRevision,
};

/** Caller owns task visibility. Never resolve a task by project default or by branch. */
export async function readTaskBinding(
  db: AppDbOrTx,
  task: TaskExecutionRepositoryInput,
  lock?: "nowait",
) {
  if (task.remoteId === null) {
    const metadata = (await projectRepositoryMetadata(db, [task.projectId])).get(task.projectId);
    return { kind: "unbound" as const, hasRepository: metadata?.hasRepository ?? false };
  }
  const query = db
    .select(remoteIdentityColumns)
    .from(remotes)
    .innerJoin(
      projects,
      and(eq(projects.id, remotes.projectId), eq(projects.accountId, remotes.accountId)),
    )
    .where(and(eq(remotes.projectId, task.projectId), eq(remotes.id, task.remoteId)));
  const [remote] = lock ? await query.for("share", { of: remotes, noWait: true }) : await query;
  return taskBindingFromRow(task, remote);
}

export function taskBindingFromRow(
  task: TaskExecutionRepositoryInput,
  remote:
    | (Parameters<typeof taskRepositoryFromRemote>[1] &
        Pick<typeof remotes.$inferSelect, "repositoryConflictRevision">)
    | null
    | undefined,
) {
  if (remote?.repositoryConflictRevision === null) {
    try {
      return taskRepositoryFromRemote(task, remote);
    } catch (error) {
      if (!(error instanceof TaskRepositoryUnavailable || error instanceof GitProviderError))
        throw error;
    }
  }
  return { kind: "unbound" as const, hasRepository: false };
}

export async function taskLinkMetadata(
  db: AppDbOrTx,
  task: TaskExecutionRepositoryInput & { goalTaskId: string | null },
) {
  const binding = await readTaskBinding(db, task);
  if (binding.kind !== "pinned") return null;
  const webUrl = remoteWebUrl(binding.savedUrl);
  return {
    bound: true,
    remoteId: binding.ref.remoteId,
    webUrl,
    remoteDefaultBranch: binding.remoteDefaultBranch,
    /** The address links are built from. A goal child gets none. */
    repoUrl: task.goalTaskId === null ? webUrl : null,
    gitProvider: binding.verifiedOwner.provider,
    defaultBranch: binding.baseBranch,
    forgeRepoId: binding.verifiedOwner.repositoryId,
  };
}

/**
 * The browser address of a remote: the verified HTTPS endpoint Git and the
 * provider proof use, without the clone suffix or any credentials. Null when
 * the stored URL no longer parses, so no link is built from it.
 */
export function remoteWebUrl(repoUrl: string): string | null {
  try {
    const url = new URL(effectiveGitRepoUrl(repoUrl));
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function matchesTaskPr(
  binding: PinnedExecutionRepository,
  artifact: { refData: ArtifactRefData; prUrl: string | null },
) {
  const source = forgeSourceSchema.safeParse(artifact.refData.repository);
  const owner = binding.verifiedOwner;
  return (
    source.success &&
    source.data.provider === owner.provider &&
    source.data.host === new URL(owner.forgeOrigin).host &&
    source.data.forgeRepoId === owner.repositoryId &&
    pullRequestBelongsToRepository(artifact.prUrl, binding.repoUrl, owner.provider)
  );
}
