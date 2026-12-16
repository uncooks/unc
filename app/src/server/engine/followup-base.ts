import type { projects, tasks } from "@/server/db/schema";
import { hasRepo, requireRepo } from "@/server/engine/repo";
import { taskBaseBranch } from "@/server/engine/runtime-pinning";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export interface FollowupBase {
  defaultBranch: string | null;
  projectRemoteName?: string;
  localBase?: boolean;
}

/** Presentation evidence for a new follow-up; an existing durable input is never re-rendered. */
export async function resolveFollowupBase(
  db: AppDbOrTx,
  task: typeof tasks.$inferSelect,
  project: Pick<
    typeof projects.$inferSelect,
    "id" | "accountId" | "slug" | "repoUrl" | "defaultBranch" | "gitProvider"
  >,
): Promise<FollowupBase & Pick<typeof projects.$inferSelect, "gitProvider">> {
  const selected = await readTaskExecutionRepository(db, task, project);
  if (selected.kind === "pinned") {
    return {
      gitProvider: selected.verifiedOwner.provider,
      defaultBranch: selected.baseBranch,
      projectRemoteName: selected.remoteName,
      localBase: task.goalTaskId !== null,
    };
  }
  if (selected.kind === "legacy" && hasRepo(project)) {
    const repo = requireRepo(project);
    return { gitProvider: repo.gitProvider, defaultBranch: taskBaseBranch(task, repo) };
  }
  return { gitProvider: null, defaultBranch: null };
}
