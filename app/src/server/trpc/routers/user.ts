import { assertMayProvisionEmail } from "@/server/auth/instance-admin";
import { getAuth } from "@/server/auth/auth";
import { emailEnabled } from "@/server/email";
import { EMAIL_CHANGE_CALLBACK_PATH } from "@/server/email/auth-emails";
import { isUniqueViolation } from "@/server/db/errors";
import { isAPIError } from "better-auth/api";
import { and, eq, ne, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { credentialAccounts, members, noticeDismissals, users } from "@/server/db/schema";
import { UNDISMISSIBLE_NOTICE_KINDS } from "@/lib/notices";
import { parseNoticeKey } from "@/server/notices/registry";
import {
  findGlobalGitEmailCollision,
  listProjectGitEmails,
  lockAccountsForGitEmail,
  setProjectGitEmail,
} from "@/server/engine/git-identity";
import {
  publishNoticesForUserAccounts,
  publishNoticesToConnectedMembers,
  publishNoticesToUser,
} from "@/server/engine/user-signals";
import { slugFieldSchema } from "@/lib/slug-regex";
import type { UiPrefs } from "@/lib/ui-theme";
import { applyUiPrefsPatch } from "@/server/ui/ui-prefs";
import { uiPrefsInputSchema } from "@/lib/ui-theme-schema";
import { assertMemberOfAccount, getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, requireActiveOrganizationId, router } from "@/server/trpc/init";

const handleSchema = slugFieldSchema(128, "Invalid handle");

function emailTaken(): TRPCError {
  return new TRPCError({ code: "CONFLICT", message: "email_taken" });
}

async function hasPassword(db: AppDbOrTx, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: credentialAccounts.id })
    .from(credentialAccounts)
    .where(
      and(
        eq(credentialAccounts.userId, userId),
        eq(credentialAccounts.providerId, "credential"),
        sql`${credentialAccounts.password} IS NOT NULL AND ${credentialAccounts.password} <> ''`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

export const userRouter = router({
  getSelf: protectedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(users)
      .where(eq(users.id, ctx.session.user.id))
      .limit(1);
    return rows[0] ?? null;
  }),

  list: protectedProcedure.query(async ({ ctx }) => {
    const accountId = requireActiveOrganizationId(ctx.session);
    await assertMemberOfAccount(ctx.db, ctx.session.user.id, accountId);
    const rows = await ctx.db
      .select({
        user: users,
        memberRole: members.role,
      })
      .from(members)
      .innerJoin(users, eq(members.userId, users.id))
      .where(eq(members.organizationId, accountId));
    return rows.map((r) => ({
      ...r.user,
      memberRole: r.memberRole,
    }));
  }),

  get: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const accountId = requireActiveOrganizationId(ctx.session);
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, accountId);
      const rows = await ctx.db
        .select({ user: users, memberRole: members.role })
        .from(members)
        .innerJoin(users, eq(members.userId, users.id))
        .where(and(eq(members.organizationId, accountId), eq(users.id, input.id)))
        .limit(1);
      const row = rows[0];
      if (!row) {
        return null;
      }
      return { ...row.user, memberRole: row.memberRole };
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1),
        handle: handleSchema.optional(),
        gitEmail: z.email().max(320).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.id !== ctx.session.user.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You can only update your own profile.",
        });
      }

      const userId = ctx.session.user.id;
      const patch: Partial<typeof users.$inferInsert> = { updatedAt: new Date() };
      if (input.handle !== undefined) patch.name = input.handle.toLowerCase();

      if (input.gitEmail === undefined) {
        const [row] = await ctx.db.update(users).set(patch).where(eq(users.id, userId)).returning();
        return row;
      }

      const gitEmail = input.gitEmail?.trim().toLowerCase() ?? null;
      const { row, changed } = await ctx.db.transaction(async (tx) => {
        const memberships = await tx
          .select({ accountId: members.organizationId })
          .from(members)
          .where(eq(members.userId, userId));
        const accountIds = memberships.map(({ accountId }) => accountId);
        await lockAccountsForGitEmail(tx, accountIds);

        const [user] = await tx
          .select({ id: users.id, email: users.email, gitEmail: users.gitEmail })
          .from(users)
          .where(eq(users.id, userId))
          .for("update");
        if (!user) throw new TRPCError({ code: "NOT_FOUND", message: "User not found" });

        const collision = await findGlobalGitEmailCollision(tx, { accountIds, user, gitEmail });
        if (collision) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `That git email is already used by another member on project ${collision.projectSlug}.`,
          });
        }

        const [row] = await tx
          .update(users)
          .set({ ...patch, gitEmail })
          .where(eq(users.id, userId))
          .returning();
        return { row, changed: user.gitEmail !== gitEmail };
      });
      if (changed) await publishNoticesForUserAccounts(ctx.db, userId);
      return row;
    }),

  listProjectGitEmails: protectedProcedure.query(({ ctx }) =>
    listProjectGitEmails(ctx.db, ctx.session.user.id),
  ),

  setProjectGitEmail: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        gitEmail: z.string().trim().toLowerCase().pipe(z.email().max(320)).nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { changed, accountId } = await ctx.db.transaction(async (tx) => {
        const { accountId } = await getProjectForUser(tx, userId, input.projectId);
        await lockAccountsForGitEmail(tx, [accountId]);
        const changed = await setProjectGitEmail(tx, { accountId, userId, ...input });
        return { changed, accountId };
      });
      if (changed) await publishNoticesToConnectedMembers(ctx.db, accountId);
      return { gitEmail: input.gitEmail };
    }),

  /**
   * Change the caller's login email. With email enabled, Better Auth's
   * `changeEmail` sends a link to the new address and the change applies when
   * it is opened (guarded by `verifyEmailRefusal`); an address another user
   * holds gets the same answer and no email, so the reply reveals nothing.
   * Without email there is no inbox to prove, so the address changes now.
   */
  changeEmail: protectedProcedure
    .input(
      z.object({
        newEmail: z.email().max(320),
        currentPassword: z.string().min(1).max(256).optional(),
      }),
    )
    .mutation(async ({ ctx, input }): Promise<{ status: "verification_sent" | "changed" }> => {
      const headers = ctx.requestHeaders;
      if (!headers?.get("cookie"))
        throw new TRPCError({ code: "UNAUTHORIZED", message: "missing_session_cookie" });
      const userId = ctx.session.user.id;
      const newEmail = input.newEmail.trim().toLowerCase();
      const [current] = await ctx.db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "User not found" });
      if (newEmail === current.email)
        throw new TRPCError({ code: "BAD_REQUEST", message: "email_unchanged" });

      const auth = await getAuth();
      if (await hasPassword(ctx.db, userId)) {
        if (!input.currentPassword)
          throw new TRPCError({ code: "BAD_REQUEST", message: "password_required" });
        try {
          await auth.api.verifyPassword({ headers, body: { password: input.currentPassword } });
        } catch (error) {
          if (isAPIError(error) && error.body?.code === "INVALID_PASSWORD")
            throw new TRPCError({ code: "BAD_REQUEST", message: "invalid_password" });
          throw error;
        }
      }
      await assertMayProvisionEmail(ctx.db, newEmail, { id: userId, email: current.email });

      if (emailEnabled()) {
        await auth.api.changeEmail({
          headers,
          body: { newEmail, callbackURL: EMAIL_CHANGE_CALLBACK_PATH },
        });
        return { status: "verification_sent" };
      }

      try {
        await ctx.db.transaction(async (tx) => {
          await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
          const [holder] = await tx
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.email, newEmail), ne(users.id, userId)))
            .limit(1);
          if (holder) throw emailTaken();
          await tx
            .update(users)
            .set({ email: newEmail, updatedAt: new Date() })
            .where(eq(users.id, userId));
        });
      } catch (error) {
        if (error instanceof Error && isUniqueViolation(error)) throw emailTaken();
        throw error;
      }
      await publishNoticesForUserAccounts(ctx.db, userId);
      return { status: "changed" };
    }),

  /**
   * Mute one global notice until the instant the client computed — the end of
   * its local day. The server does not know the viewer's timezone, so the
   * deadline has to come from the only party that does.
   */
  dismissNotice: protectedProcedure
    .input(
      z.object({
        key: z.string().min(1).max(512),
        fingerprint: z.string().min(1).max(2048),
        mutedUntil: z.date(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const accountId = requireActiveOrganizationId(ctx.session);
      const userId = ctx.session.user.id;

      // The key is user-facing data, so gate it: a built-in or registered kind,
      // and the caller's own account. Without this the table is free
      // user-controlled storage.
      const parsed = parseNoticeKey(input.key);
      if (!parsed || parsed.accountId !== accountId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Unknown notice" });
      }
      if ((UNDISMISSIBLE_NOTICE_KINDS as readonly string[]).includes(parsed.kind)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This notice cannot be dismissed" });
      }

      // Clamp, never reject. A client clock a few seconds behind the server
      // produces a legitimate next-local-midnight that a rejecting validator
      // would turn into an unexplained error on a dismiss click. The upper bound
      // is 26h because next-local-midnight is `24h - local time of day` away in
      // every timezone, and only a fall-back DST day stretches it past 24.
      const now = Date.now();
      const mutedUntil = new Date(
        Math.min(Math.max(input.mutedUntil.getTime(), now + 60_000), now + 26 * 60 * 60_000),
      );

      await ctx.db
        .insert(noticeDismissals)
        .values({ userId, noticeKey: input.key, fingerprint: input.fingerprint, mutedUntil })
        .onConflictDoUpdate({
          target: [noticeDismissals.userId, noticeDismissals.noticeKey],
          set: { fingerprint: input.fingerprint, mutedUntil },
        });

      // Push the dismisser their own fresh set — which reaches every tab they
      // have open, since the hub filter targets the user rather than one socket.
      await publishNoticesToUser(ctx.db, accountId, userId);
      return { ok: true as const };
    }),

  /** Merge a partial UI preference update into the caller's stored prefs. */
  updateUiPrefs: protectedProcedure.input(uiPrefsInputSchema).mutation(async ({ ctx, input }) => {
    const patch: UiPrefs = {};
    if (input.theme !== undefined) patch.theme = input.theme;
    if (input.darkMode !== undefined) patch.darkMode = input.darkMode;
    if (input.chatVerbose !== undefined) patch.chatVerbose = input.chatVerbose;
    if (input.taskChatMode !== undefined) patch.taskChatMode = input.taskChatMode;
    if (input.validationEffort !== undefined) patch.validationEffort = input.validationEffort;
    if (input.submitShortcut !== undefined) patch.submitShortcut = input.submitShortcut;
    if (input.uncover !== undefined) patch.uncover = input.uncover;
    return applyUiPrefsPatch(ctx.db, ctx.session.user.id, patch);
  }),
});
