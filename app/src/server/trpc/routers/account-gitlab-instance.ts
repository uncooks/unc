import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { and, eq, isNull, lt } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { serverEnv } from "@/env/server";
import { encryptGitlabInstanceSecret } from "@/server/app-secrets";
import { bumpAuthConfigRevision } from "@/server/auth/auth-config-revision";
import { accountIntegrations, gitlabInstanceIdReservations } from "@/server/db/schema";
import { canonicalizeGitlabHost } from "@/server/integrations/gitlab-instance/host";
import { gitlabInstancePublicFields } from "@/server/integrations/gitlab-instance/storage";
import { isUniqueViolation } from "@/server/db/errors";
import {
  assertGitlabInstanceHostAllowed,
  PrivateForgeHostNotAllowedError,
} from "@/server/network/private-forge-hosts";
import { readPrivateForgeHosts } from "@/server/network/private-forge-host-settings";
import { assertAdminOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

export const accountGitlabInstanceRouter = router({
  prepare: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const id = crypto.randomUUID();
      await ctx.db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, input.accountId);
        await tx
          .delete(gitlabInstanceIdReservations)
          .where(
            and(
              eq(gitlabInstanceIdReservations.accountId, input.accountId),
              isNull(gitlabInstanceIdReservations.consumedAt),
              lt(gitlabInstanceIdReservations.createdAt, new Date(Date.now() - 86_400_000)),
            ),
          );
        await tx.insert(gitlabInstanceIdReservations).values({ id, accountId: input.accountId });
      });
      return { id, redirectUri: `${serverEnv().UNC_PUBLIC_URL}/api/auth/callback/gitlab:${id}` };
    }),

  create: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        id: z.uuid(),
        hostUrl: z.string().min(1).max(2048),
        applicationId: z.string().trim().min(1).max(512),
        clientSecret: z.string().min(1).max(16_384),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      let host: string;
      try {
        host = canonicalizeGitlabHost(input.hostUrl);
      } catch {
        throw new TRPCError({ code: "BAD_REQUEST", message: "invalid_gitlab_host" });
      }
      const { rules } = await readPrivateForgeHosts(ctx.db);
      try {
        await assertGitlabInstanceHostAllowed(host, rules);
      } catch (error) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            error instanceof PrivateForgeHostNotAllowedError
              ? "private_host_not_allowed"
              : "gitlab_host_unreachable",
        });
      }
      try {
        return await ctx.db.transaction(async (tx) => {
          await lockAccountNotDeleting(tx, input.accountId);
          const [reservation] = await tx
            .update(gitlabInstanceIdReservations)
            .set({ consumedAt: new Date() })
            .where(
              and(
                eq(gitlabInstanceIdReservations.id, input.id),
                eq(gitlabInstanceIdReservations.accountId, input.accountId),
                isNull(gitlabInstanceIdReservations.consumedAt),
              ),
            )
            .returning({ id: gitlabInstanceIdReservations.id });
          if (!reservation)
            throw new TRPCError({ code: "BAD_REQUEST", message: "invalid_reservation" });
          const [row] = await tx
            .insert(accountIntegrations)
            .values({
              id: input.id,
              accountId: input.accountId,
              provider: "gitlab_instance",
              displayName: host,
              externalId: host,
              createdBy: ctx.session.user.id,
              config: {
                applicationId: input.applicationId,
                clientSecretCiphertext: encryptGitlabInstanceSecret(input.id, input.clientSecret),
              },
            })
            .returning();
          if (!row) throw new Error("GitLab instance creation failed");
          await bumpAuthConfigRevision(tx);
          return {
            id: row.id,
            accountId: row.accountId,
            provider: "gitlab_instance" as const,
            ...gitlabInstancePublicFields(row),
          };
        });
      } catch (error) {
        if (error instanceof Error && isUniqueViolation(error))
          throw new TRPCError({ code: "CONFLICT", message: "host_exists" });
        throw error;
      }
    }),

  remove: protectedProcedure
    .input(z.object({ integrationId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select({ accountId: accountIntegrations.accountId })
        .from(accountIntegrations)
        .where(
          and(
            eq(accountIntegrations.id, input.integrationId),
            eq(accountIntegrations.provider, "gitlab_instance"),
          ),
        )
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, row.accountId);
      return ctx.db.transaction(async (tx) => {
        const removed = await tx
          .delete(accountIntegrations)
          .where(
            and(
              eq(accountIntegrations.id, input.integrationId),
              eq(accountIntegrations.provider, "gitlab_instance"),
              eq(accountIntegrations.accountId, row.accountId),
            ),
          )
          .returning();
        if (removed.length) await bumpAuthConfigRevision(tx);
        return { removed: removed.length === 1 };
      });
    }),
});
