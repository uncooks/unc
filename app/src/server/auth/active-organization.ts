import { and, asc, eq } from "drizzle-orm";
import { members, sessions } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/**
 * Session active-organization repair.
 *
 * A session may only point at an organization through a membership that
 * holds a share lock until the session write commits. Membership removal
 * deletes the row (waiting on that lock) and then repoints the user's sessions
 * on the removed organization, so whichever side commits second sees the
 * other's committed state and no session is left on a removed organization.
 */

/** The user's membership in `organizationId`, share-locked, or null. */
async function lockMembership(tx: Tx, userId: string, organizationId: string) {
  const [row] = await tx
    .select({ organizationId: members.organizationId })
    .from(members)
    .where(and(eq(members.userId, userId), eq(members.organizationId, organizationId)))
    .for("share");
  return row?.organizationId ?? null;
}

/**
 * The user's earliest membership, share-locked. A row deleted by a removal
 * this read waited on is skipped in favour of the next one.
 */
async function lockEarliestMembership(tx: Tx, userId: string): Promise<string | null> {
  const [row] = await tx
    .select({ organizationId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId))
    .orderBy(asc(members.createdAt), asc(members.id))
    .limit(1)
    .for("share");
  return row?.organizationId ?? null;
}

/**
 * Keep the session's active organization when the user is still a member,
 * otherwise switch it to their earliest membership (or clear it).
 */
export async function ensureSessionActiveOrganization(
  tx: Tx,
  { sessionId, userId }: { sessionId: string; userId: string },
): Promise<string | null> {
  const [session] = await tx
    .select({ activeOrganizationId: sessions.activeOrganizationId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const current = session?.activeOrganizationId ?? null;
  if (current && (await lockMembership(tx, userId, current))) return current;
  const next = await lockEarliestMembership(tx, userId);
  if (next !== current)
    await tx.update(sessions).set({ activeOrganizationId: next }).where(eq(sessions.id, sessionId));
  return next;
}

/**
 * After deleting the user's membership in `organizationId`, move their
 * sessions active on it to their earliest remaining membership (or clear).
 */
export async function repointSessionsAfterMembershipRemoval(
  tx: Tx,
  { userId, organizationId }: { userId: string; organizationId: string },
): Promise<void> {
  const next = await lockEarliestMembership(tx, userId);
  await tx
    .update(sessions)
    .set({ activeOrganizationId: next })
    .where(and(eq(sessions.userId, userId), eq(sessions.activeOrganizationId, organizationId)));
}
