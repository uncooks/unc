import { and, eq, sql } from "drizzle-orm";
import { projectBranchRules, projects } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { readProjectPat, type GitActor } from "./credentials";
import { selectValidationCredential } from "./select-validation-credential";
import { createGitProviderForSnapshot } from "./provider";
import { skipE2EBranchOperations } from "@/server/git/e2e-branch-operations";
import { GitProviderError, GithubAppAdministrationReadRequiredError } from "./errors";
import {
  GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
  signedCommitsBaseMessage,
} from "@/lib/connection-label";

/** Setup selection allows a blocked project's rules to be checked again. */
export async function refreshBranchRules(
  db: AppDb,
  projectId: string,
  branch?: string,
  actor: GitActor = null,
): Promise<boolean | null> {
  if (skipE2EBranchOperations()) return null;
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project?.repoUrl || !project.gitProvider || !project.defaultBranch) return null;
  const branchName = (branch ?? project.defaultBranch).trim();
  if (!branchName) throw new GitProviderError("Branch is required.");
  const { repoUrl, gitProvider, accountId } = project;
  const [reservation] = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("share")
      .limit(1);
    if (
      !current ||
      current.repoUrl !== repoUrl ||
      current.gitProvider !== gitProvider ||
      current.defaultBranch !== project.defaultBranch ||
      current.forgeRepoId !== project.forgeRepoId
    )
      return [];
    return tx
      .insert(projectBranchRules)
      .values({
        projectId,
        repoUrl,
        gitProvider,
        branch: branchName,
        requiresSignedCommits: null,
        checkedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [projectBranchRules.projectId, projectBranchRules.branch],
        targetWhere: sql`remote_id is null`,
        set: {
          repoUrl,
          gitProvider,
          requiresSignedCommits: sql`CASE WHEN ${projectBranchRules.repoUrl} = ${repoUrl} AND ${projectBranchRules.gitProvider} = ${gitProvider} THEN ${projectBranchRules.requiresSignedCommits} ELSE NULL END`,
          readError: sql`CASE WHEN ${projectBranchRules.repoUrl} = ${repoUrl} AND ${projectBranchRules.gitProvider} = ${gitProvider} THEN ${projectBranchRules.readError} ELSE NULL END`,
          checkedAt: sql`greatest(date_trunc('milliseconds', clock_timestamp()), ${projectBranchRules.checkedAt} + interval '1 millisecond')`,
        },
      })
      .returning();
  });
  if (!reservation) return null;
  const checkedAt = reservation.checkedAt;
  let required: boolean | null = null;
  let readError: typeof GITHUB_APP_ADMINISTRATION_READ_REQUIRED | null = null;
  try {
    const pat = await readProjectPat(db, projectId);
    const selection = await selectValidationCredential(
      db,
      { projectId, accountId, repoUrl, gitProvider, forgeRepoId: project.forgeRepoId },
      { storedPat: pat?.envelope, actor, operation: "branch_rules" },
      async (credential) =>
        (
          await createGitProviderForSnapshot(db, {
            projectId,
            accountId,
            repoUrl,
            provider: gitProvider,
            forgeRepoId: project.forgeRepoId,
            envelope: credential.gitToken,
            credential: credential.credential,
            actor,
          })
        ).branchRules(branchName),
    );
    required = selection.result.requiresSignedCommits;
  } catch (error) {
    if (error instanceof GithubAppAdministrationReadRequiredError)
      readError = GITHUB_APP_ADMINISTRATION_READ_REQUIRED;
    // Missing read permission and unavailable runtimes or forges leave an unknown fact.
    if (!(error instanceof Error)) throw error;
  }
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("share")
      .limit(1);
    if (
      !current ||
      current.repoUrl !== repoUrl ||
      current.gitProvider !== gitProvider ||
      current.defaultBranch !== project.defaultBranch ||
      current.forgeRepoId !== project.forgeRepoId
    )
      return;
    await tx
      .update(projectBranchRules)
      .set({ requiresSignedCommits: required, readError })
      .where(
        and(
          and(
            eq(projectBranchRules.projectId, projectId),
            sql`${projectBranchRules.remoteId} is null`,
          ),
          eq(projectBranchRules.branch, branchName),
          eq(projectBranchRules.repoUrl, repoUrl),
          eq(projectBranchRules.gitProvider, gitProvider),
          eq(projectBranchRules.checkedAt, checkedAt),
        ),
      );
  });
  const [fact] = await db
    .select()
    .from(projectBranchRules)
    .where(
      and(
        and(
          eq(projectBranchRules.projectId, projectId),
          sql`${projectBranchRules.remoteId} is null`,
        ),
        eq(projectBranchRules.branch, branchName),
        eq(projectBranchRules.repoUrl, repoUrl),
        eq(projectBranchRules.gitProvider, gitProvider),
      ),
    )
    .limit(1);
  return fact?.requiresSignedCommits ?? null;
}

export async function assertBranchRules(
  db: AppDb,
  projectId: string,
  branch: string,
  actor: GitActor = null,
): Promise<void> {
  if (await refreshBranchRules(db, projectId, branch, actor))
    throw new GitProviderError(signedCommitsBaseMessage(branch.trim()));
}

/** Repository saves refresh every base with a stored observation plus the default. */
export async function refreshProjectBranchRules(
  db: AppDb,
  projectId: string,
  actor: GitActor = null,
): Promise<void> {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project?.repoUrl || !project.gitProvider || !project.defaultBranch) return;
  const facts = await db
    .select({ branch: projectBranchRules.branch })
    .from(projectBranchRules)
    .where(
      and(eq(projectBranchRules.projectId, projectId), sql`${projectBranchRules.remoteId} is null`),
    );
  for (const branch of new Set([project.defaultBranch, ...facts.map((fact) => fact.branch)]))
    await refreshBranchRules(db, projectId, branch, actor);
}
