import { lockRemoteActor, canRecover } from "./setup-actor";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";
import { projects, projectGitRemotes as remotes } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { CoverageChangedError } from "./coverage-changed-error";
import { digest } from "./legacy-authority";
import type { RemoteAnchor } from "./remote-connection";

export function stale(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "Repository setup changed. Reload and verify again.",
  });
}

export async function lockRemoteSettings(
  tx: Tx,
  owner: { accountId: string; projectId: string },
  expected?: string,
  dispatch = false,
) {
  const [project] = await tx
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.id, owner.projectId),
        eq(projects.accountId, owner.accountId),
        isNull(projects.canvasDeletionStartedAt),
      ),
    )
    .for(dispatch ? "share" : "update", dispatch ? { noWait: true } : undefined);
  if (!project) throw new TRPCError({ code: "NOT_FOUND" });
  const rows = await tx
    .select()
    .from(remotes)
    .where(and(eq(remotes.accountId, owner.accountId), eq(remotes.projectId, owner.projectId)))
    .orderBy(remotes.id)
    .for(dispatch ? "share" : "update", dispatch ? { noWait: true } : undefined);
  const version = settingsVersion(owner.projectId, rows);
  if (expected !== undefined && version !== expected) stale();
  return {
    project,
    rows: rows.filter((r) => r.state !== "retired"),
    history: rows.filter((r) => r.state === "retired"),
    version,
  };
}

// Tombstones advance the version even on an empty → attached → empty round trip.
export function settingsVersion(projectId: string, rows: (typeof remotes.$inferSelect)[]) {
  return digest([
    projectId,
    rows.map((r) => [
      r.id,
      r.name,
      r.state,
      r.isDefault,
      r.defaultBranch,
      r.repoUrl,
      r.forgeRepoId,
      r.repositoryConflictRevision,
      r.updatedAt,
    ]),
  ]);
}

export async function lockBranchTarget(
  tx: Tx,
  { accountId, projectId, remoteId }: Pick<RemoteAnchor, "accountId" | "projectId" | "remoteId">,
  version: string,
  dispatch = false,
) {
  if (!projectId || !remoteId) throw new CoverageChangedError();
  // This refusal crosses token issuance and the runtime relay before tRPC maps it.
  const settings = await lockRemoteSettings(tx, { accountId, projectId }, undefined, dispatch);
  if (settings.version !== version) throw new CoverageChangedError();
  const row = settings.rows.find((r) => r.id === remoteId);
  if (row?.state !== "attached" || !row.forgeRepoId || row.repositoryConflictRevision !== null)
    throw new CoverageChangedError();
  return row;
}

export async function checkHookActor(
  tx: Tx,
  ref: { accountId: string; projectId: string; remoteId: string },
  settings: { userId: string; memberId: string; version: string },
  dispatch = false,
) {
  const actor = await lockRemoteActor(tx, ref.accountId, settings.userId, false, {
    memberId: settings.memberId,
    version: settings.version,
  });
  if (!canRecover(actor.role)) throw new TRPCError({ code: "FORBIDDEN" });
  const locked = await lockRemoteSettings(tx, ref, settings.version, dispatch);
  if (
    locked.project.gitUpgrade ||
    !locked.rows.some((r) => r.id === ref.remoteId && r.state === "attached")
  )
    stale();
}
