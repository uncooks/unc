import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects } from "@/server/db/schema";
import type { VerifiedRepositoryOwner } from "@/server/git/verified-repository-owner";
import { scaffoldTask, type ScaffoldOpts, type ScaffoldResult } from "./fixtures";

export const FIXTURE_GIT_ROUTE = {
  repoUrl: "https://github.com/o/r",
  verifiedOwner: {
    provider: "github",
    forgeOrigin: "https://github.com",
    repositoryId: "123",
  },
} as const;

/** Give an existing fixture coordinator explicit, frozen Git execution authority. */
export async function seedVerifiedGitCoordinator(
  db: AppDb,
  scaffold: ScaffoldResult,
  binding: { repoUrl: string; verifiedOwner: VerifiedRepositoryOwner } = FIXTURE_GIT_ROUTE,
): Promise<void> {
  const { repoUrl, verifiedOwner } = binding;
  await db
    .update(projects)
    .set({ repoUrl, gitProvider: verifiedOwner.provider, forgeRepoId: verifiedOwner.repositoryId })
    .where(eq(projects.id, scaffold.projectId));
  await db
    .update(agents)
    .set({
      executionProjectId: scaffold.projectId,
      executionRepo: {
        kind: "git",
        projectId: scaffold.projectId,
        repoUrl,
        effectiveRepoUrl: repoUrl,
        gitProvider: verifiedOwner.provider,
        verifiedOwner,
        defaultBranch: "main",
        readOnly: false,
      },
    })
    .where(eq(agents.id, scaffold.coordinator.id));
}

export async function scaffoldVerifiedGitTask(db: AppDb, opts?: ScaffoldOpts) {
  const scaffold = await scaffoldTask(db, opts);
  await seedVerifiedGitCoordinator(db, scaffold);
  return scaffold;
}
