import type { AppDb } from "@/server/db/client";
import { publishProjectListChanged } from "@/server/engine/user-signals";
import { MAX_INPUT_IDS } from "@/server/trpc/input-bounds";
import { serverEnv } from "@/env/server";
import { kbsUrlSchema, kbsTrustAnchorSchema } from "@/lib/kbs-account-key";
import { accountKeyBundleSchema } from "@/server/kbs/account-key-bundle";
import { isKbsKeyPending } from "@/server/kbs/key-pending";
import {
  accountKeyRotationStatus,
  completeAccountKeyRetirement,
  isHostedKbs,
  registerAccountKey,
  requireRemoteAccount,
  requestAccountKeyRetirement,
  rotateAccountKeyRegistration,
} from "@/server/kbs/account-custody";
import {
  provisionHostedAccountKey,
  rotateHostedAccountKey,
  retireHostedAccountKey,
} from "@/server/kbs/release-authority-client";
import {
  type HardDeletionInput,
  type HardDeletionResult,
  loadAccountDeletionOutcomes,
  loadHardDeletionStates,
} from "@/server/engine/hard-deletion";
import { brokerFor } from "@/server/kbs/key-broker";
import { createAccount } from "@/server/account/create-account";
import { assertMasterKeyAvailable, KbsUnavailableError } from "@/server/kbs/master-key";
import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, sql, gt, lt } from "drizzle-orm";
import { z } from "zod";
import { accountSlugFieldSchema } from "@/lib/slug-regex";
import { accounts, members, projects, runtimes, kbsAccountCreations } from "@/server/db/schema";
import {
  assertAccountExists,
  assertMemberOfAccount,
  assertOwnerOfAccount,
  assertAdminOfAccount,
} from "@/server/trpc/access";
import { protectedProcedure, requireActiveOrganizationId, router } from "@/server/trpc/init";
import { previewSlackAccountTeardown } from "@/server/integrations/slack/teardown";

export function accountDeletionProcedure(
  remove: (db: AppDb, input: HardDeletionInput) => Promise<HardDeletionResult>,
) {
  return protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        forceAbandonSlackCanvases: z.literal(true).optional(),
        forceAbandonSlackTokens: z.literal(true).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      await assertOwnerOfAccount(ctx.db, userId, input.accountId);
      return await remove(ctx.db, {
        target: { kind: "account", accountId: input.accountId },
        actorUserId: userId,
        forceAbandonSlackCanvases: input.forceAbandonSlackCanvases === true,
        forceAbandonSlackTokens: input.forceAbandonSlackTokens === true,
      });
    });
}

export const accountRouter = router({
  hostedKbs: protectedProcedure.query(() => ({ enabled: !!serverEnv().UNC_HOSTED_KBS })),
  kbsStatus: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const [account] = await ctx.db
        .select()
        .from(accounts)
        .where(eq(accounts.id, input.accountId));
      if (!account) throw new TRPCError({ code: "NOT_FOUND" });
      return {
        accountId: account.id,
        url: account.kbsUrl,
        trustAnchor: account.kbsTrustAnchor,
        hosted: isHostedKbs(account),
        pending: await isKbsKeyPending(ctx.db, account.id),
        ...(await accountKeyRotationStatus(ctx.db, account.id)),
      };
    }),
  retryHostedKey: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const [account] = await ctx.db
        .select()
        .from(accounts)
        .where(eq(accounts.id, input.accountId));
      if (!account || !isHostedKbs(account))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Account does not use the hosted KBS",
        });
      if (!(await isKbsKeyPending(ctx.db, account.id))) return { ok: true };
      try {
        const bundle = await provisionHostedAccountKey(account.id);
        await ctx.db.transaction((tx) => registerAccountKey(tx, account.id, bundle));
      } catch (error) {
        if (!(await isKbsKeyPending(ctx.db, account.id))) return { ok: true };
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "kbs_key_pending" });
      }
      return { ok: true };
    }),
  registerKbsKey: protectedProcedure
    .input(z.object({ accountId: z.string().min(1), bundle: accountKeyBundleSchema }))
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      await ctx.db.transaction((tx) => registerAccountKey(tx, input.accountId, input.bundle));
      return { ok: true };
    }),
  rotateKbsKey: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        expectedKid: z.string().min(1),
        bundle: accountKeyBundleSchema.omit({ accountId: true }).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const account = await requireRemoteAccount(ctx.db, input.accountId);
      const hosted = isHostedKbs(account);
      if (hosted && input.bundle)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Hosted rotation uses the configured authority",
        });
      if (!hosted && !input.bundle)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "BYO rotation requires a signed key bundle",
        });
      let bundle;
      if (hosted) {
        try {
          bundle = await rotateHostedAccountKey(input.accountId, input.expectedKid);
        } catch {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "kbs_rotation_failed" });
        }
      } else if (input.bundle) bundle = { ...input.bundle, accountId: input.accountId };
      else throw new TRPCError({ code: "BAD_REQUEST" });
      await ctx.db.transaction((tx) =>
        rotateAccountKeyRegistration(tx, input.accountId, input.expectedKid, bundle),
      );
      return { ok: true };
    }),
  retireKbsKey: protectedProcedure
    .input(z.object({ accountId: z.string().min(1), kid: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const request = await ctx.db.transaction((tx) =>
        requestAccountKeyRetirement(tx, input.accountId, input.kid),
      );
      if (request.retired) return { phase: "retired" as const };
      if (!request.hosted) return { phase: "awaiting_authority" as const };
      try {
        await retireHostedAccountKey(input.accountId, input.kid);
      } catch {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "kbs_retirement_pending" });
      }
      await ctx.db.transaction((tx) =>
        completeAccountKeyRetirement(tx, input.accountId, input.kid),
      );
      return { phase: "retired" as const };
    }),
  confirmKbsRetirement: protectedProcedure
    .input(z.object({ accountId: z.string().min(1), kid: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      if (isHostedKbs(await requireRemoteAccount(ctx.db, input.accountId)))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Hosted retirement requires authority confirmation",
        });
      await ctx.db.transaction((tx) =>
        completeAccountKeyRetirement(tx, input.accountId, input.kid),
      );
      return { phase: "retired" as const };
    }),
  publicKey: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const key = await (await brokerFor(ctx.db, input.accountId)).publicKey(input.accountId);
      return {
        accountId: input.accountId,
        kid: key.kid,
        publicKey: key.publicKey,
        ...(key.authority ? { authority: key.authority } : {}),
      };
    }),
  get: protectedProcedure
    .input(z.object({ accountId: z.string().min(1).optional() }).optional())
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const accountId = input?.accountId ?? requireActiveOrganizationId(ctx.session);
      await assertMemberOfAccount(ctx.db, userId, accountId);
      await assertAccountExists(ctx.db, accountId);
      const rows = await ctx.db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
      const acc = rows[0];
      if (!acc) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Account row missing after existence check",
        });
      }
      // Expose a stable handle without forcing callers to care about Better Auth's internal fields.
      return { ...acc, handle: acc.slug };
    }),

  /** Orgs the calling user is a member of. Used by /account "Organizations" tab. No active-org requirement. */
  listMine: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    const rows = await ctx.db
      .select({
        id: accounts.id,
        slug: accounts.slug,
        logo: accounts.logo,
        role: members.role,
        position: members.position,
        // Literal SQL to avoid Drizzle's ${col} unqualified-identifier pitfall inside correlated subqueries.
        isPersonal: sql<boolean>`(SELECT COUNT(*) = 1 FROM members m2 WHERE m2.organization_id = accounts.id)`,
      })
      .from(members)
      .innerJoin(accounts, eq(accounts.id, members.organizationId))
      .where(eq(members.userId, userId))
      .orderBy(asc(members.position), asc(accounts.slug), asc(accounts.id));
    const deletions = await loadHardDeletionStates(
      ctx.db,
      rows.map((row) => row.id),
    );
    return rows.map((row) => ({ ...row, deletion: deletions.get(row.id) ?? null }));
  }),

  /** Deleted organizations whose teardown left repository hooks behind, for their requester and members. */
  listDeletionOutcomes: protectedProcedure.query(({ ctx }) =>
    loadAccountDeletionOutcomes(ctx.db, ctx.session.user.id),
  ),

  reorder: protectedProcedure
    .input(z.object({ orderedIds: z.array(z.string().min(1)).min(1).max(MAX_INPUT_IDS) }))
    .mutation(async ({ ctx, input }) => {
      if (new Set(input.orderedIds).size !== input.orderedIds.length)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Duplicate organization IDs" });
      await ctx.db.transaction(async (tx) => {
        const memberships = await tx
          .select({ id: members.id, organizationId: members.organizationId })
          .from(members)
          .where(eq(members.userId, ctx.session.user.id))
          .orderBy(asc(members.id))
          .for("update");
        const byOrg = new Map(memberships.map((member) => [member.organizationId, member.id]));
        if (input.orderedIds.some((id) => !byOrg.has(id)))
          throw new TRPCError({ code: "FORBIDDEN", message: "Organization membership required" });
        if (input.orderedIds.length !== memberships.length)
          throw new TRPCError({
            code: "CONFLICT",
            message: "Organization list changed. Reload and try again.",
          });
        for (const [position, id] of input.orderedIds.entries()) {
          await tx
            .update(members)
            .set({ position })
            .where(and(eq(members.organizationId, id), eq(members.userId, ctx.session.user.id)));
        }
      });
      return { ok: true };
    }),

  /**
   * Create a new organization (account) and add the caller as its `owner` member.
   * Does not update `sessions.activeOrganizationId`.
   */
  create: protectedProcedure
    .input(
      z.object({
        slug: accountSlugFieldSchema(),
        kbs: z
          .discriminatedUnion("kind", [
            z.object({ kind: z.literal("hosted") }).strict(),
            z
              .object({
                kind: z.literal("external"),
                url: kbsUrlSchema,
                trustAnchor: kbsTrustAnchorSchema,
              })
              .strict(),
          ])
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const slug = input.slug;

      // Reject if slug already taken — strict create semantics (bootstrap reuses; the page must not).
      const existing = await ctx.db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.slug, slug))
        .limit(1);
      if (existing[0]) {
        throw new TRPCError({ code: "CONFLICT", message: "slug_taken" });
      }

      const hosted = serverEnv().UNC_HOSTED_KBS;
      if (!input.kbs && hosted)
        throw new TRPCError({ code: "BAD_REQUEST", message: "KBS custody is required" });
      const remote =
        input.kbs?.kind === "hosted"
          ? hosted
          : input.kbs?.kind === "external"
            ? input.kbs
            : undefined;
      if (input.kbs?.kind === "hosted" && !hosted)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Hosted KBS is not configured" });
      let accountId: string;
      try {
        if (!remote) assertMasterKeyAvailable();
        accountId = await ctx.db.transaction(async (tx) => {
          if (remote) {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtextextended(${`kbs-account-create:${userId}`}, 0))`,
            );
            await tx
              .delete(kbsAccountCreations)
              .where(lt(kbsAccountCreations.createdAt, sql`now() - interval '7 days'`));
            const [usage] = await tx
              .select({ n: count() })
              .from(kbsAccountCreations)
              .where(
                and(
                  eq(kbsAccountCreations.userId, userId),
                  gt(kbsAccountCreations.createdAt, sql`now() - interval '24 hours'`),
                ),
              );
            if ((usage?.n ?? 0) >= 5)
              throw new TRPCError({
                code: "TOO_MANY_REQUESTS",
                message: "Remote account creation limit reached",
              });
          }
          const created = await createAccount(tx, {
            slug,
            custody: remote
              ? { kind: "remote", url: remote.url, trustAnchor: remote.trustAnchor }
              : { kind: "local" },
            ownerUserId: userId,
          });
          if (!created) throw new TRPCError({ code: "CONFLICT", message: "slug_taken" });
          if (remote) {
            await tx
              .insert(kbsAccountCreations)
              .values({ id: crypto.randomUUID(), userId, accountId: created.id });
          }
          return created.id;
        });
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        if (err instanceof KbsUnavailableError) {
          console.error("[account] bootstrap failed:", err);
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Organization setup is unavailable: this server's key service has no master key configured, so organization keys cannot be provisioned",
            cause: err,
          });
        }
        const reread = await ctx.db
          .select({ id: accounts.id })
          .from(accounts)
          .where(eq(accounts.slug, slug))
          .limit(1);
        if (reread[0]) throw new TRPCError({ code: "CONFLICT", message: "slug_taken" });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Account creation failed",
          cause: err,
        });
      }

      if (input.kbs?.kind === "hosted") {
        try {
          const bundle = await provisionHostedAccountKey(accountId);
          await ctx.db.transaction((tx) => registerAccountKey(tx, accountId, bundle));
        } catch {
          return { id: accountId, slug, warning: "kbs_key_pending" as const };
        }
      }
      return {
        id: accountId,
        slug,
        ...(input.kbs?.kind === "external" ? { warning: "kbs_key_pending" as const } : {}),
      };
    }),

  /**
   * Look up an organization by slug and verify caller membership.
   * Returns org info with counts and caller's role.
   * Throws NOT_FOUND if slug unknown; FORBIDDEN if caller is not a member.
   */
  getBySlug: protectedProcedure
    .input(z.object({ slug: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      const accRows = await ctx.db
        .select({
          id: accounts.id,
          slug: accounts.slug,
          logo: accounts.logo,
          createdAt: accounts.createdAt,
        })
        .from(accounts)
        .where(eq(accounts.slug, input.slug))
        .limit(1);
      const acc = accRows[0];
      if (!acc) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      }

      const { role: myRole } = await assertMemberOfAccount(ctx.db, userId, acc.id);

      const [memberCountRow] = await ctx.db
        .select({ c: count() })
        .from(members)
        .where(eq(members.organizationId, acc.id));
      const [projectCountRow] = await ctx.db
        .select({ c: count() })
        .from(projects)
        .where(eq(projects.accountId, acc.id));
      const [runtimeCountRow] = await ctx.db
        .select({ c: count() })
        .from(runtimes)
        .where(eq(runtimes.accountId, acc.id));

      return {
        id: acc.id,
        slug: acc.slug,
        logo: acc.logo,
        createdAt: acc.createdAt,
        myRole,
        myUserId: userId,
        memberCount: memberCountRow?.c ?? 0,
        projectCount: projectCountRow?.c ?? 0,
        runtimeCount: runtimeCountRow?.c ?? 0,
      };
    }),

  /** Rename an organization's slug. Owner-only. */
  updateSlug: protectedProcedure
    .input(z.object({ accountId: z.string().min(1), slug: accountSlugFieldSchema() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      await assertOwnerOfAccount(ctx.db, userId, input.accountId);

      const existing = await ctx.db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.slug, input.slug))
        .limit(1);
      if (existing[0] && existing[0].id !== input.accountId) {
        throw new TRPCError({ code: "CONFLICT", message: "slug_taken" });
      }

      await ctx.db
        .update(accounts)
        .set({ slug: input.slug })
        .where(eq(accounts.id, input.accountId));

      await publishProjectListChanged(ctx.db, input.accountId);
      return { slug: input.slug };
    }),

  /** Delete an organization. Owner-only. Removes account runtimes before cascading delete. */
  delete: accountDeletionProcedure(async (db, input): Promise<HardDeletionResult> => {
    const { getRepositoryRoot } = await import("../repository-root");
    return getRepositoryRoot(db).automation.deletion.remove(input);
  }),

  /**
   * Whether deleting this account would actually revoke every Slack app
   * token it holds, for the delete-confirmation dialog. Unlike the project-
   * level preview, this excludes every OTHER integration id in the SAME
   * account from counting as a "still live" sharer — account deletion
   * dedupes and revokes all of its own bindings, so only a binding OUTSIDE
   * this account can leave a token live. Reads the same
   * `isSlackTokenSharedWithLiveBinding` predicate the real skip decision
   * uses (`terminal.ts`) — one implementation, not a second that can drift.
   */
  previewSlackTeardown: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertOwnerOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      return previewSlackAccountTeardown(ctx.db, input.accountId);
    }),
});
