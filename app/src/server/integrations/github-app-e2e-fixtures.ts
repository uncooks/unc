import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";
import { ulid } from "ulid";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { lockGitCoverageChange } from "@/server/git/coverage-gates";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations } from "@/server/db/schema";
import { GITHUB_APP_SYNC_FAILED } from "@/server/git/github-app/coverage";

export async function seedGithubAppInstallationFixture(
  db: AppDb,
  userId: string,
  input: {
    accountId: string;
    installationId: number;
    targetLogin: string;
    targetType: "User" | "Organization";
    repositorySelection: "all" | "selected";
    /** A full name takes its position as its id; an entry with `repoId` keeps that id. */
    repositories: (string | { fullName: string; repoId: string })[];
    /** Records the push permissions an installation needs; `capabilities` replaces them. */
    pushReady?: boolean;
    state: "active" | "suspended" | "sync_failed" | "uninstalled";
    /** A fresh installation permission snapshot, as a completed capability read records. */
    capabilities?: { permissions: Record<string, "read" | "write"> };
  },
): Promise<{ integrationId: string }> {
  if (!e2eFixturesEnabled())
    throw new TRPCError({ code: "NOT_FOUND", message: "E2E-only fixture" });
  const now = new Date();
  const id = ulid();
  await db.transaction(async (tx) => {
    await lockAccountDeletionAuthority(tx, input.accountId);
    await lockGitCoverageChange(tx, input.accountId);
    await tx.insert(accountIntegrations).values({
      id,
      accountId: input.accountId,
      provider: "github_app",
      externalId: String(input.installationId),
      displayName: input.targetLogin,
      config: {
        targetLogin: input.targetLogin,
        targetType: input.targetType,
        repositorySelection: input.repositorySelection,
        suspendedAt: input.state === "suspended" ? now.toISOString() : null,
        boundByUserId: userId,
        coverageSyncedAt: now.toISOString(),
        ...(input.capabilities
          ? {
              capabilities: {
                events: ["push"],
                permissions: input.capabilities.permissions,
                appPermissions: input.capabilities.permissions,
                checkedAt: now.toISOString(),
              },
            }
          : input.pushReady
            ? {
                capabilities: {
                  checkedAt: now.toISOString(),
                  events: null,
                  appPermissions: null,
                  permissions: { contents: "write", workflows: "write", metadata: "read" },
                },
              }
            : {}),
      },
      coverage:
        input.state === "uninstalled"
          ? []
          : input.repositories
              .map((entry) => (typeof entry === "string" ? { fullName: entry } : entry))
              // Code-unit order, as a plain sort of the names.
              .sort((a, b) => (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0))
              .map(({ fullName, ...entry }, index) => ({
                repoId: "repoId" in entry ? entry.repoId : String(index + 1),
                fullName,
                key: fullName.toLowerCase(),
              })),
      createdBy: userId,
      healthCheckedAt: now,
      healthError: input.state === "sync_failed" ? GITHUB_APP_SYNC_FAILED : null,
      disabledAt: input.state === "uninstalled" ? now : null,
      disabledReason: input.state === "uninstalled" ? "uninstalled" : null,
    });
  });
  return { integrationId: id };
}
