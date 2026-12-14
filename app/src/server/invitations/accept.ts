import { matchesInvitationToken } from "@/server/invitations/token";
import {
  publishNoticesToConnectedMembers,
  publishProjectListChanged,
} from "@/server/engine/user-signals";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { accounts, invitations, members } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

interface AcceptInvitationArgs {
  userId: string;
  userEmail: string;
  token: string;
}

function invitationNotFound(): TRPCError {
  return new TRPCError({
    code: "NOT_FOUND",
    message: "This invitation link is invalid: no invitation matches it",
  });
}

function invitationNotPending(status: string): TRPCError {
  return new TRPCError({ code: "BAD_REQUEST", message: `This invitation was already ${status}` });
}

/**
 * Shared accept-invitation logic used by:
 * - `invitation.accept` tRPC mutation (logged-in callers)
 * - `POST /api/invitations/[token]/sign-up` (signup-and-accept gated route)
 *
 * Validates the invitation and enforces email binding, then claims a pending
 * invitation and inserts its membership in the caller's transaction.
 *
 * Throws `TRPCError`:
 *   NOT_FOUND       — invitation row or its organization missing.
 *   BAD_REQUEST     — invitation expired, or its status is no longer 'pending'.
 *   FORBIDDEN       — caller email doesn't match the invitation email. The
 *                     message names the caller's email only, never the
 *                     invitation's.
 *   CONFLICT        — caller is already a member of the org.
 * Each message names the refusing state.
 */
export async function acceptInvitationInTx(
  tx: Tx,
  args: AcceptInvitationArgs,
): Promise<{ accountId: string; slug: string }> {
  const callerEmail = args.userEmail.trim().toLowerCase();

  const [invite] = await tx
    .select()
    .from(invitations)
    .where(matchesInvitationToken(args.token))
    .limit(1);
  if (!invite) throw invitationNotFound();
  if (invite.status !== "pending") throw invitationNotPending(invite.status);
  if (invite.expiresAt.getTime() <= Date.now()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `This invitation expired on ${invite.expiresAt.toISOString()}`,
    });
  }
  if (invite.email.trim().toLowerCase() !== callerEmail) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `This invitation is for a different email address than ${callerEmail}`,
    });
  }

  const [acc] = await tx
    .select({ id: accounts.id, slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, invite.organizationId))
    .limit(1);
  if (!acc) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "The organization for this invitation no longer exists",
    });
  }
  const [claimed] = await tx
    .update(invitations)
    .set({ status: "accepted" })
    .where(and(eq(invitations.id, invite.id), eq(invitations.status, "pending")))
    .returning({ id: invitations.id });
  if (!claimed) {
    const [current] = await tx
      .select({ status: invitations.status })
      .from(invitations)
      .where(eq(invitations.id, invite.id))
      .limit(1);
    if (!current) throw invitationNotFound();
    throw invitationNotPending(current.status);
  }

  const alreadyMemberMessage = `You are already a member of ${acc.slug}`;

  const [alreadyMember] = await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.userId, args.userId), eq(members.organizationId, invite.organizationId)))
    .limit(1);
  if (alreadyMember) {
    throw new TRPCError({ code: "CONFLICT", message: alreadyMemberMessage });
  }

  const [membership] = await tx
    .insert(members)
    .values({
      id: crypto.randomUUID(),
      organizationId: invite.organizationId,
      userId: args.userId,
      role: invite.role ?? "member",
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: [members.organizationId, members.userId] })
    .returning();
  if (!membership) {
    throw new TRPCError({ code: "CONFLICT", message: alreadyMemberMessage });
  }

  return { accountId: acc.id, slug: acc.slug };
}

export async function publishInvitationAccepted(db: AppDb, accountId: string): Promise<void> {
  await publishProjectListChanged(db, accountId);
  await publishNoticesToConnectedMembers(db, accountId);
}

export async function acceptInvitation(db: AppDb, args: AcceptInvitationArgs) {
  const accepted = await db.transaction((tx) => acceptInvitationInTx(tx, args));
  await publishInvitationAccepted(db, accepted.accountId);
  return accepted;
}
