import { assertMayProvisionEmail } from "@/server/auth/instance-admin";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { slugFieldSchema, SLUG_REGEX } from "@/lib/slug-regex";
import { accounts, invitations, members, users } from "@/server/db/schema";
import {
  assertAccountExists,
  assertAdminOfAccount,
  assertMemberOfAccount,
} from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { acceptInvitation } from "@/server/invitations/accept";
import { emailEnabled, enqueueEmail } from "@/server/email";
import { invitationEmail } from "@/server/email/templates";

const invitableRoleSchema = z.enum(["admin", "member"]);

const INVITATION_TTL_DAYS = 7;
const INVITATION_TTL_MS = INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000;

const identifierSchema = z
  .string()
  .min(1, "identifier_required")
  .max(320)
  .transform((v) => v.trim());

export const invitationRouter = router({
  /**
   * List pending (non-expired) invitations for the org. Membership-only.
   * Only admins receive the management id. For manual delivery it doubles as the share token.
   * A handle invitation lists its `handle` and `email: null`: the address the
   * handle resolved to is never disclosed.
   */
  list: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { role } = await assertMemberOfAccount(ctx.db, userId, input.accountId);
      const isAdmin = role === "admin" || role === "owner";
      const rows = await ctx.db
        .select({
          id: invitations.id,
          copyable: isNull(invitations.redeemToken),
          email: invitations.email,
          handle: invitations.handle,
          role: invitations.role,
          expiresAt: invitations.expiresAt,
          inviterId: invitations.inviterId,
          inviterName: users.name,
          createdAt: invitations.createdAt,
          status: invitations.status,
        })
        .from(invitations)
        .leftJoin(users, eq(users.id, invitations.inviterId))
        .where(
          and(
            eq(invitations.organizationId, input.accountId),
            eq(invitations.status, "pending"),
            gt(invitations.expiresAt, new Date()),
          ),
        )
        .orderBy(asc(invitations.createdAt));
      return rows.map((row) => ({
        ...row,
        id: isAdmin ? row.id : null,
        email: row.handle === null ? row.email : null,
      }));
    }),

  /**
   * Create a pending invitation. Identifier may be:
   *   - an email (contains `@`)               — stored verbatim (lowercased).
   *   - a handle (no `@`, validates SLUG)     — resolved via `users.name`,
   *                                             stored as that user's email
   *                                             next to the handle. The
   *                                             response returns `email: null`.
   *
   * Rejects (each message names the identifier as the caller typed it, so a
   * handle never discloses the email it resolves to):
   *   BAD_REQUEST  — malformed email or handle.
   *   NOT_FOUND    — handle path, no users row.
   *   CONFLICT     — handle shared by several users; resolved/literal email
   *                  maps to an existing member of the org; or an unexpired
   *                  pending invite exists for this email. An expired pending
   *                  invite is moved to `expired` and replaced.
   * Inviting as owner is refused by the Zod role enum (admin|member).
   */
  create: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        identifier: identifierSchema,
        role: invitableRoleSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      await assertAdminOfAccount(ctx.db, userId, input.accountId);
      await assertAccountExists(ctx.db, input.accountId);

      const raw = input.identifier;
      let email: string;
      let handle: string | null = null;
      if (raw.includes("@")) {
        const parsed = z.email().max(320).safeParse(raw);
        if (!parsed.success) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `${raw} is not a valid email address`,
          });
        }
        email = parsed.data.toLowerCase();
      } else {
        const handleParsed = slugFieldSchema(128, "invalid_handle").safeParse(raw.toLowerCase());
        if (!handleParsed.success || !SLUG_REGEX.test(raw.toLowerCase())) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `${raw} is not a valid handle` });
        }
        handle = handleParsed.data;
        // `users.name` is a handle with an index, NOT a unique constraint, so
        // `.limit(1)` would invite an arbitrary one of several same-named
        // users — a stranger under the name of the person the admin meant.
        // Account-scoping is not available as a fix (an invitee is by
        // definition not a member yet), so an ambiguous handle is refused and
        // the admin invites by email instead. Same class of bug as the
        // `ask_user` target resolution in `engine/todo-create.ts`.
        const matches = await ctx.db
          .select({ email: users.email })
          .from(users)
          .where(eq(users.name, handle))
          .limit(2);
        const u = matches[0];
        if (!u) {
          throw new TRPCError({ code: "NOT_FOUND", message: `No user has the handle ${handle}` });
        }
        if (matches.length > 1) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `More than one user has the handle ${handle}; invite by email instead`,
          });
        }
        email = u.email.toLowerCase();
      }

      await assertMayProvisionEmail(ctx.db, email, ctx.session.user);

      // Already a member? (compare via existing users row → membership).
      const [emailUser] = await ctx.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (emailUser) {
        const [existingMember] = await ctx.db
          .select({ id: members.id })
          .from(members)
          .where(and(eq(members.userId, emailUser.id), eq(members.organizationId, input.accountId)))
          .limit(1);
        if (existingMember) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `${raw} is already a member of this organization`,
          });
        }
      }

      const id = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
      const redeemToken = emailEnabled() ? crypto.randomUUID() : null;
      await ctx.db.transaction(async (tx) => {
        const scope = and(
          eq(invitations.organizationId, input.accountId),
          eq(invitations.email, email),
          eq(invitations.status, "pending"),
        );
        // An expired pending invitation no longer counts as live; retire it so
        // the pending-only unique index admits the reissue.
        await tx
          .update(invitations)
          .set({ status: "expired" })
          .where(and(scope, lte(invitations.expiresAt, new Date())));
        // A concurrent create for the same email waits on the unique index
        // and then refuses here, before it enqueues a second email.
        const inserted = await tx
          .insert(invitations)
          .values({
            id,
            redeemToken,
            organizationId: input.accountId,
            email,
            handle,
            role: input.role,
            status: "pending",
            expiresAt,
            inviterId: userId,
            createdAt: new Date(),
          })
          .onConflictDoNothing({
            target: [invitations.organizationId, invitations.email],
            where: sql`${invitations.status} = 'pending'`,
          })
          .returning();
        if (inserted.length === 0)
          throw new TRPCError({
            code: "CONFLICT",
            message: `${raw} already has a pending invitation to this organization`,
          });
        if (!redeemToken) return;
        const [account] = await tx
          .select({ slug: accounts.slug, logo: accounts.logo })
          .from(accounts)
          .where(eq(accounts.id, input.accountId))
          .limit(1);
        if (!account)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Organization ${input.accountId} not found`,
          });
        const message = invitationEmail({
          invitationId: redeemToken,
          inviterName: ctx.session.user.name,
          account,
          role: input.role,
          expiresAt,
          ttlDays: INVITATION_TTL_DAYS,
        });
        await enqueueEmail(tx, { ...message, to: email, expiresAt });
      });

      return {
        id,
        email: handle === null ? email : null,
        handle,
        role: input.role,
        expiresAt,
        emailed: redeemToken !== null,
      };
    }),

  /** Revoke a pending invitation. Admin/owner only. */
  revoke: protectedProcedure
    .input(z.object({ accountId: z.string().min(1), invitationId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      await assertAdminOfAccount(ctx.db, userId, input.accountId);

      const invitationScope = and(
        eq(invitations.id, input.invitationId),
        eq(invitations.organizationId, input.accountId),
      );
      const readInvitationStatus = async () => {
        const [row] = await ctx.db
          .select({ status: invitations.status })
          .from(invitations)
          .where(invitationScope)
          .limit(1);
        if (row) return row.status;
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Invitation ${input.invitationId} not found in this organization`,
        });
      };
      const invitationNotPending = (status: string) =>
        new TRPCError({
          code: "BAD_REQUEST",
          message: `Invitation ${input.invitationId} was already ${status}`,
        });
      const status = await readInvitationStatus();
      if (status !== "pending") throw invitationNotPending(status);

      const [revoked] = await ctx.db
        .update(invitations)
        .set({ status: "revoked" })
        .where(and(invitationScope, eq(invitations.status, "pending")))
        .returning({ id: invitations.id });
      if (!revoked) throw invitationNotPending(await readInvitationStatus());

      return { revoked: true as const };
    }),

  /**
   * Accept an invitation as the currently signed-in user. The session user's
   * email must match `invitations.email` case-insensitively.
   */
  accept: protectedProcedure
    .input(z.object({ token: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      return acceptInvitation(ctx.db, {
        userId: ctx.session.user.id,
        userEmail: ctx.session.user.email,
        token: input.token,
      });
    }),
});
