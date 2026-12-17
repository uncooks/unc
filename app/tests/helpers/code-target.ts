import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, tasks } from "@/server/db/schema";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import { projectRepoSelection } from "@/server/engine/repo";

/** Bind a trigger-head task to its actual fixture repository. Null lease models an unconfirmed checkout. */
export async function installTestCodeTarget(
  db: AppDb,
  taskId: string,
  options: {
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
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, before.projectId));
  if (!project?.repoUrl || !project.gitProvider)
    throw new Error("Missing target fixture repository");
  const target = taskCodeTargetSchema.parse({
    kind: "trigger_pr_head",
    repository: {
      repoUrl: project.repoUrl,
      provider: project.gitProvider,
      forgeRepoId: options.forgeRepoId ?? null,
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
