import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";
import { ulid } from "ulid";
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
    repositories: string[];
    pushReady?: boolean;
    state: "active" | "suspended" | "sync_failed" | "uninstalled";
  },
): Promise<{ integrationId: string }> {
  if (!e2eFixturesEnabled())
    throw new TRPCError({ code: "NOT_FOUND", message: "E2E-only fixture" });
  const now = new Date();
  const id = ulid();
  await db.insert(accountIntegrations).values({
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
      ...(input.pushReady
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
        : [...input.repositories].sort().map((fullName, index) => ({
            repoId: String(index + 1),
            fullName,
            key: fullName.toLowerCase(),
          })),
    createdBy: userId,
    healthCheckedAt: now,
    healthError: input.state === "sync_failed" ? GITHUB_APP_SYNC_FAILED : null,
    disabledAt: input.state === "uninstalled" ? now : null,
    disabledReason: input.state === "uninstalled" ? "uninstalled" : null,
  });
  return { integrationId: id };
}
