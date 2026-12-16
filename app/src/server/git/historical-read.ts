import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { members, projects, tasks } from "@/server/db/schema";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import type { Tx } from "@/server/task-state/tx";
import { CoverageChangedError } from "./coverage-changed-error";
import { lockGithubAppCredentialGeneration } from "./github-app/config";
import type { RemoteAnchor } from "./remote-connection";
import { matchesRepositoryRoute, readTaskPinnedRepository } from "./repository-conflict";

export const historicalReadSchema = z.strictObject({
  userId: z.string().min(1),
  membershipId: z.string().min(1),
  taskId: z.string().min(1),
  remoteId: z.string().min(1),
  frozen: z.strictObject({
    gitProvider: z.enum(["github", "gitlab"]),
    repoUrl: z.string().min(1),
    repoId: z.string().min(1),
  }),
  appGeneration: z.string().nullable(),
});

export type HistoricalRead = z.infer<typeof historicalReadSchema>;

/** Only for unsent work, inside the account coverage fence. Never gate observation settlement. */
export async function lockHistoricalRead(tx: Tx, anchor: RemoteAnchor, read: HistoricalRead) {
  const { accountId, projectId } = anchor;
  const { userId, membershipId, taskId, remoteId, frozen, appGeneration } = read;
  if (
    !projectId ||
    (anchor.kind === "github_app" &&
      (!appGeneration ||
        (await lockGithubAppCredentialGeneration(tx, { noWait: true })) !== appGeneration))
  )
    throw new CoverageChangedError();
  const [reader] = await tx
    .select({ id: members.id })
    .from(members)
    .innerJoin(projects, eq(projects.accountId, members.organizationId))
    .innerJoin(tasks, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(members.organizationId, accountId),
        eq(members.id, membershipId),
        eq(members.userId, userId),
        eq(projects.id, projectId),
        projectAccessSql(projects.id),
        eq(tasks.id, taskId),
        taskVisibleToUserSql(userId),
      ),
    )
    .for("share", { noWait: true });
  if (!reader) throw new CoverageChangedError();
  const remote = await readTaskPinnedRepository(
    tx,
    { accountId, projectId, taskId },
    { lock: "nowait" },
  );
  if (
    remote?.id !== remoteId ||
    remote.repositoryConflictRevision !== null ||
    remote.forgeRepoId !== frozen.repoId ||
    !matchesRepositoryRoute(remote, frozen) ||
    !matchesRepositoryRoute(remote, { gitProvider: anchor.provider, repoUrl: anchor.repoUrl }) ||
    (anchor.forgeRepoId !== null && anchor.forgeRepoId !== frozen.repoId)
  )
    throw new CoverageChangedError();
}
