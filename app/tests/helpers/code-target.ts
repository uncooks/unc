import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, tasks } from "@/server/db/schema";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import { fixtureCodePin } from "./fixtures";
import { readTaskPinnedRepository } from "@/server/git/repository-conflict";

/** Bind a trigger-head task to its actual fixture repository. Null lease models an unconfirmed checkout. */
export async function installTestCodeTarget(
  db: AppDb,
  taskId: string,
  options: {
    selectDefault?: boolean;
    branch?: string;
    forgeRepoId?: string;
    initialHeadSha?: string;
    remoteHeadSha?: string | null;
    adoptFromSha?: string | null;
    refusedAt?: Date | null;
    epoch?: number;
  } = {},
) {
  const [before] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!before) throw new Error("Missing target fixture task");
  const [owner] = await db
    .select({
      accountId: projects.accountId,
      id: projects.id,
      slug: projects.slug,
    })
    .from(projects)
    .where(eq(projects.id, before.projectId));
  if (!owner) throw new Error("Missing target fixture owner");
  if (!before.remoteId && options.selectDefault) {
    await db
      .update(tasks)
      .set(await fixtureCodePin(db, before.projectId))
      .where(eq(tasks.id, taskId));
  }
  const remote = await readTaskPinnedRepository(db, { ...owner, projectId: owner.id, taskId });
  if (!remote) throw new Error("Missing exact target fixture repository");
  const project = {
    ...owner,
    repoUrl: remote.repoUrl,
    gitProvider: remote.gitProvider,
    forgeRepoId: remote.forgeRepoId,
    effectiveForgeRepoId: remote.forgeRepoId,
    defaultBranch: remote.defaultBranch,
  };
  const target = taskCodeTargetSchema.parse({
    kind: "trigger_pr_head",
    repository: {
      repoUrl: project.repoUrl,
      provider: project.gitProvider,
      forgeRepoId: options.forgeRepoId ?? remote.forgeRepoId,
    },
    branch: options.branch ?? "b1",
    baseBranch: "main",
    initialHeadSha: options.initialHeadSha ?? "a".repeat(40),
  });
  const [task] = await db
    .update(tasks)
    .set({
      codeTarget: target,
      baseBranch: target.baseBranch,
      codeTargetRemoteHeadSha:
        options.remoteHeadSha === undefined ? target.initialHeadSha : options.remoteHeadSha,
      codeTargetAdoptFromSha: options.adoptFromSha ?? null,
      codeTargetPushRefusedAt: options.refusedAt ?? null,
      codeTargetEpoch: options.epoch ?? 3,
    })
    .where(eq(tasks.id, taskId))
    .returning();
  if (!task) throw new Error("Target fixture disappeared");
  return { target, task, project };
}
