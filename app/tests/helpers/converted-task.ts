import { eq } from "drizzle-orm";
import { agents, projectGitRemotes } from "@/server/db/schema";
import {
  defaultProjectRemote,
  insertProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import type { TestDb } from "./db";
import { updateTaskPolicy } from "./fixtures";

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
    const repoUrl = "https://github.com/o/r";
    const existing = await defaultProjectRemote(tx, input);
    if (existing && (existing.repoUrl !== repoUrl || existing.forgeRepoId !== repositoryId))
      throw new Error("The fixture default does not match the repository being pinned");
    const a =
      existing ??
      (await insertProjectRemote(tx, {
        ...input,
        repoUrl,
        forgeRepoId: repositoryId,
      }));
    const b = await insertProjectRemote(tx, {
      ...input,
      name: "second",
      repoUrl: "https://github.com/o/b",
      forgeRepoId: "8",
    });
    await updateTaskPolicy(tx, taskId, {
      remoteId: a.id,
      baseBranch: "main",
      deliveryCode: "required",
    });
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
    await setDefaultProjectRemote(tx, b);
    await tx
      .update(projectGitRemotes)
      .set({ defaultBranch: "trunk" })
      .where(eq(projectGitRemotes.id, a.id));
    return { a, b };
  });
}
