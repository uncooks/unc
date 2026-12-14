import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { accounts, members, projects, userApiTokens } from "@/server/db/schema";
import { ensureManagerTask, issueClientMcpPat } from "@/server/engine/manager-provisioning";
import { generatePat } from "@/server/mcp/pat";
import { assertMemberOfAccount, getProjectMembershipForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

export const tokensRouter = router({
  /**
   * List all PATs for the current user across every account they're still a
   * member of. Not scoped to the active org: tokens carry their own accountId
   * (the chosen project's account, which can differ from the session's active
   * org), and the /account panel is a user-level view. The membership inner
   * join drops tokens for accounts the user has since left.
   */
  list: protectedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        id: userApiTokens.id,
        label: userApiTokens.label,
        projectId: userApiTokens.projectId,
        projectSlug: projects.slug,
        accountId: userApiTokens.accountId,
        accountSlug: accounts.slug,
        tokenPrefix: userApiTokens.tokenPrefix,
        tokenLastFour: userApiTokens.tokenLastFour,
        createdAt: userApiTokens.createdAt,
        lastUsedAt: userApiTokens.lastUsedAt,
        revokedAt: userApiTokens.revokedAt,
      })
      .from(userApiTokens)
      .innerJoin(projects, eq(userApiTokens.projectId, projects.id))
      .innerJoin(accounts, eq(userApiTokens.accountId, accounts.id))
      .innerJoin(
        members,
        and(
          eq(members.organizationId, userApiTokens.accountId),
          eq(members.userId, ctx.session.user.id),
        ),
      )
      .where(eq(userApiTokens.userId, ctx.session.user.id));

    return rows;
  }),

  /**
   * Create a new PAT for the given project.
   *
   * - Witnesses membership in the project’s account.
   * - Ensures a manager task exists for this (user, project) pair.
   * - Inserts the token and dedicated client-MCP agent in one membership-fenced transaction.
   * - Returns the raw token exactly once — it is never stored.
   */
  create: protectedProcedure
    .input(
      z.object({
        label: z.string().min(1).max(100),
        projectId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { project, membershipId } = await getProjectMembershipForUser(
        ctx.db,
        userId,
        input.projectId,
      );

      if (!project.managerRoleId) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Project has no manager role configured",
        });
      }

      // Ensure the singleton manager task exists for this user+project pair.
      let task;
      try {
        task = await ensureManagerTask(ctx.db, {
          userId: ctx.session.user.id,
          projectId: input.projectId,
        });
      } catch (err) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to ensure manager task",
          cause: err,
        });
      }

      const { raw, hash, lastFour, prefix } = generatePat();
      const id = crypto.randomUUID();
      const issued = await issueClientMcpPat(ctx.db, {
        taskId: task.id,
        roleId: project.managerRoleId,
        membershipId,
        token: {
          id,
          userId,
          accountId: project.accountId,
          projectId: project.id,
          label: input.label,
          tokenPrefix: prefix,
          tokenLastFour: lastFour,
          tokenHash: hash,
        },
      });
      if (!issued) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      return {
        id,
        rawToken: raw,
        prefix,
        lastFour,
        label: input.label,
        createdAt: issued.createdAt,
      };
    }),

  /**
   * Rotate the secret for an existing PAT.
   * The dedicated agent row is preserved — only the token material is replaced.
   */
  refresh: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const [admitted] = await ctx.db
        .select({ accountId: userApiTokens.accountId, membershipId: members.id })
        .from(userApiTokens)
        .innerJoin(
          members,
          and(eq(members.organizationId, userApiTokens.accountId), eq(members.userId, userId)),
        )
        .where(and(eq(userApiTokens.id, input.id), eq(userApiTokens.userId, userId)))
        .limit(1);
      if (!admitted) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Token not found" });
      }

      const { raw, hash, lastFour, prefix } = generatePat();

      // Member removal locks this membership FOR UPDATE and revokes PATs in the
      // same transaction. Sharing the admitted row orders the rotation before
      // that revocation, or refuses it once the row is gone; a re-invited
      // membership has a new id and cannot stand in for the admitted one.
      const refreshed = await ctx.db.transaction(async (tx) => {
        const [membership] = await tx
          .select({ id: members.id })
          .from(members)
          .where(
            and(
              eq(members.id, admitted.membershipId),
              eq(members.userId, userId),
              eq(members.organizationId, admitted.accountId),
            ),
          )
          .limit(1)
          .for("share");
        if (!membership) return false;
        await tx
          .update(userApiTokens)
          .set({
            tokenHash: hash,
            tokenLastFour: lastFour,
            lastUsedAt: null,
            revokedAt: null,
          })
          .where(and(eq(userApiTokens.id, input.id), eq(userApiTokens.userId, userId)));
        return true;
      });
      if (!refreshed) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Token not found" });
      }

      return { rawToken: raw, prefix, lastFour };
    }),

  /**
   * Revoke a PAT. Idempotent — revoking an already-revoked token is a no-op.
   */
  revoke: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({
          id: userApiTokens.id,
          revokedAt: userApiTokens.revokedAt,
          accountId: userApiTokens.accountId,
        })
        .from(userApiTokens)
        .where(and(eq(userApiTokens.id, input.id), eq(userApiTokens.userId, ctx.session.user.id)))
        .limit(1);
      const token = rows[0];
      if (!token) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Token not found" });
      }
      try {
        await assertMemberOfAccount(ctx.db, ctx.session.user.id, token.accountId);
      } catch {
        throw new TRPCError({ code: "NOT_FOUND", message: "Token not found" });
      }

      if (token.revokedAt != null) {
        return { ok: true as const };
      }

      await ctx.db
        .update(userApiTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(userApiTokens.id, input.id), isNull(userApiTokens.revokedAt)));

      return { ok: true as const };
    }),
});
