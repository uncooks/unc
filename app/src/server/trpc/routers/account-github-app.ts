import {
  grantedRepositoryProjects,
  publishRepositoryGrantLoss,
} from "@/server/git/repository-grant-loss";
import { appEpoch, lockCurrentBinding } from "@/server/git/github-app/installation-binding";
import { retireInstallationDemand } from "@/server/git/github-app/reconcile-pending";
import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, credentialAccounts } from "@/server/db/schema";
import { loadGithubAppCredentials, readStoredGithubApp } from "@/server/git/github-app/config";
import {
  GithubInstallationConnectError,
  bindVerifiedGithubInstallation,
  visibleGithubInstallations,
  startGithubAppInstall,
} from "@/server/git/github-app/install";
import {
  InstallationSyncError,
  installationAdvisoryLock,
  recordInstallationSyncFailure,
  syncInstallation,
  type SyncInstallationInput,
} from "@/server/git/github-app/installation-sync";
import { emitIntegrationChange } from "@/server/integrations/change-events";
import { assertAdminOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

let githubDepsForTests: SyncInstallationInput["github"] | null = null;

/** Points refreshCoverage at a fake GitHub. */
export function setAccountGithubAppDepsForTests(deps: SyncInstallationInput["github"] | null) {
  githubDepsForTests = deps;
}

const integrationInput = z.object({ integrationId: z.string().min(1) });

/** The installation row after the caller passes the admin check for its account. */
async function installationForAdmin(db: AppDb, userId: string, integrationId: string) {
  const [row] = await db
    .select({
      id: accountIntegrations.id,
      epoch: appEpoch,
      accountId: accountIntegrations.accountId,
      externalId: accountIntegrations.externalId,
      disabledAt: accountIntegrations.disabledAt,
    })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, integrationId),
        eq(accountIntegrations.provider, "github_app"),
      ),
    )
    .limit(1);
  if (!row?.externalId)
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  await assertAdminOfAccount(db, userId, row.accountId);
  return { ...row, installationId: Number(row.externalId) };
}

export const accountGithubAppRouter = router({
  listAvailableInstallations: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      if (!(await loadGithubAppCredentials(ctx.db)))
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "not_configured" });
      try {
        const installations = await visibleGithubInstallations(
          ctx.db,
          ctx.session.user.id,
          githubDepsForTests ?? {},
        );
        const bindings = await ctx.db
          .select({
            externalId: accountIntegrations.externalId,
            accountId: accountIntegrations.accountId,
          })
          .from(accountIntegrations)
          .where(eq(accountIntegrations.provider, "github_app"));
        const bound = new Map(bindings.map((row) => [row.externalId, row.accountId]));
        return installations.map((installation) => ({
          id: String(installation.id),
          login: installation.account.login,
          type: installation.account.type,
          boundElsewhere:
            bound.has(String(installation.id)) &&
            bound.get(String(installation.id)) !== input.accountId,
        }));
      } catch (error) {
        if (error instanceof GithubInstallationConnectError)
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.code });
        throw error;
      }
    }),
  connectInstallation: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        installationId: z
          .string()
          .regex(/^[1-9][0-9]{0,15}$/)
          .refine((value) => Number.isSafeInteger(Number(value))),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      try {
        const result = await bindVerifiedGithubInstallation(ctx.db, {
          accountId: input.accountId,
          userId: ctx.session.user.id,
          installationId: Number(input.installationId),
          github: githubDepsForTests ?? {},
        });
        return { integrationId: result.integrationId, targetLogin: result.targetLogin };
      } catch (error) {
        if (error instanceof GithubInstallationConnectError)
          throw new TRPCError({
            code: error.code === "forbidden" ? "FORBIDDEN" : "PRECONDITION_FAILED",
            message: error.code,
          });
        throw error;
      }
    }),
  /** Owners and admins of the account only; members get FORBIDDEN. */
  installStatus: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const [credentials, [link]] = await Promise.all([
        loadGithubAppCredentials(ctx.db),
        ctx.db
          .select({ id: credentialAccounts.id })
          .from(credentialAccounts)
          .where(
            and(
              eq(credentialAccounts.userId, ctx.session.user.id),
              eq(credentialAccounts.providerId, "github"),
            ),
          )
          .limit(1),
      ]);
      const stored = credentials?.source === "db" ? await readStoredGithubApp(ctx.db) : null;
      return {
        appConfigured: credentials !== null,
        githubLinked: link !== undefined,
        appCreation: stored
          ? { public: stored.public ?? false, ownerLogin: stored.ownerLogin }
          : null,
      };
    }),

  startInstall: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const credentials = await loadGithubAppCredentials(ctx.db);
      if (!credentials) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "github_app_not_configured" });
      }
      const url = await startGithubAppInstall(ctx.db, {
        accountId: input.accountId,
        userId: ctx.session.user.id,
        sessionId: ctx.session.session.id,
        slug: credentials.slug,
      });
      return { url };
    }),

  /** Re-reads the installation and its repositories from GitHub. */
  refreshCoverage: protectedProcedure.input(integrationInput).mutation(async ({ ctx, input }) => {
    const row = await installationForAdmin(ctx.db, ctx.session.user.id, input.integrationId);
    if (row.disabledAt) throw new TRPCError({ code: "BAD_REQUEST", message: "uninstalled" });
    const expect = { integrationId: row.id, accountId: row.accountId, epoch: row.epoch };
    let outcome;
    try {
      outcome = await syncInstallation(ctx.db, {
        installationId: row.installationId,
        trigger: "refresh",
        expect,
        github: githubDepsForTests ?? {},
      });
    } catch (error) {
      if (!(error instanceof InstallationSyncError)) throw error;
      // Every failed refresh fails closed, an exhausted fence included.
      const failed = await recordInstallationSyncFailure(ctx.db, {
        installationId: row.installationId,
        expect,
      });
      if (!failed.integrationId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
      }
      if (error.reason === "conflict") {
        throw new TRPCError({ code: "CONFLICT", message: "coverage_changed" });
      }
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "github_unreachable" });
    }
    if (outcome.kind === "synced") {
      return { repoCount: outcome.repoCount, suspended: outcome.suspended };
    }
    if (outcome.kind === "uninstalled") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "uninstalled" });
    }
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  }),

  /** Unbinds the installation from unc. Nothing changes on GitHub. */
  remove: protectedProcedure.input(integrationInput).mutation(async ({ ctx, input }) => {
    const row = await installationForAdmin(ctx.db, ctx.session.user.id, input.integrationId);
    const lost = await ctx.db.transaction(async (tx) => {
      await installationAdvisoryLock(tx, row.installationId);
      if (
        !(await lockCurrentBinding(tx, String(row.installationId), {
          accountId: row.accountId,
          integrationId: row.id,
          epoch: row.epoch,
        }))
      )
        throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
      const projectIds = await grantedRepositoryProjects(tx, row.id);
      const [deleted] = await tx
        .delete(accountIntegrations)
        .where(eq(accountIntegrations.id, row.id))
        .returning();
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
      await retireInstallationDemand(tx, String(row.installationId));
      await emitIntegrationChange(tx, {
        accountId: deleted.accountId,
        integrationId: deleted.id,
        provider: "github_app",
        kind: "removed",
        lifecycleRevision: deleted.lifecycleRevision,
        accessRevision: deleted.accessRevision,
      });
      return projectIds;
    });
    await publishRepositoryGrantLoss(ctx.db, lost);
    return { removed: true };
  }),
});
