import { eq } from "drizzle-orm";
import { projects, tasks, agents, projectGitRemotes } from "@/server/db/schema";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import type { TestDb } from "./db";

/** Both repositories have main. The task keeps A/main after B becomes default and A moves to trunk. */
export async function pinConvertedTask(
  db: TestDb,
  { projectId, accountId, taskId }: { projectId: string; accountId: string; taskId: string },
  repositoryId = "7",
) {
  const input = {
    projectId,
    accountId,
    state: "attached" as const,
    gitProvider: "github" as const,
    origin: "https://github.com",
    defaultBranch: "main",
  };
  return db.transaction(async (tx) => {
    const a = await insertProjectRemote(tx, {
      ...input,
      repoUrl: "https://github.com/o/r",
      forgeRepoId: repositoryId,
    });
    const b = await insertProjectRemote(tx, {
      ...input,
      name: "second",
      repoUrl: "https://github.com/o/b",
      forgeRepoId: "8",
    });
    await tx.update(tasks).set({ remoteId: a.id, baseBranch: "main" }).where(eq(tasks.id, taskId));
    await tx
      .update(agents)
      .set({
        executionProjectId: projectId,
        executionRepo: {
          kind: "git",
          projectId,
          repoUrl: a.repoUrl,
          effectiveRepoUrl: a.repoUrl,
          readOnly: false,
          defaultBranch: "main",
          gitProvider: "github",
          verifiedOwner: { provider: "github", forgeOrigin: input.origin, repositoryId },
        },
      })
      .where(eq(agents.taskId, taskId));
    await tx
      .update(projects)
      .set({ repoUrl: null, gitProvider: null, defaultBranch: null, forgeRepoId: null })
      .where(eq(projects.id, projectId));
    await setDefaultProjectRemote(tx, b);
    await tx
      .update(projectGitRemotes)
      .set({ defaultBranch: "trunk" })
      .where(eq(projectGitRemotes.id, a.id));
    return { a, b };
  });
}
