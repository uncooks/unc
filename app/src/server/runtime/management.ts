import { and, asc, eq, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { members } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export function runtimePermissions(
  role: string | undefined,
  assigneeUserId: string | null,
  userId: string,
) {
  const admin = role === "owner" || role === "admin";
  return { admin, manage: admin || (role !== undefined && assigneeUserId === userId) };
}

/** Fence both the administrator and optional assignee against concurrent offboarding. */
export async function lockRuntimeAdministrator(
  tx: Tx,
  accountId: string,
  actorUserId: string,
  assigneeUserId: string | null = null,
): Promise<void> {
  const userIds = [actorUserId];
  if (assigneeUserId !== null && assigneeUserId !== actorUserId) userIds.push(assigneeUserId);
  const rows = await tx
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(and(eq(members.organizationId, accountId), inArray(members.userId, userIds)))
    .orderBy(asc(members.id))
    .for("share");
  if (
    !runtimePermissions(rows.find((row) => row.userId === actorUserId)?.role, null, actorUserId)
      .admin
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only organization admins can create or remove runtimes",
    });
  if (assigneeUserId !== null && !rows.some((row) => row.userId === assigneeUserId))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "The assignee must be an organization member",
    });
}
