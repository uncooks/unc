import { missingGithubAppCapabilities, type GithubAppMissingCapabilities } from "./capabilities";
import { inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  githubAppInstallationConfigSchema,
  type AccountIntegrationCoverageEntry,
  type GithubAppCapabilities,
} from "@/server/db/json-types";
import { type accountIntegrations, users } from "@/server/db/schema";
import { GITHUB_WEB_ORIGIN } from "./urls";

type DbReader = AppDb | Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface GithubAppPublicFields {
  installationId: string;
  targetLogin: string;
  targetType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  repoCount: number;
  suspendedAt: string | null;
  coverageSyncedAt: string | null;
  boundByUserId: string | null;
  settingsUrl: string;
  capabilities: GithubAppCapabilities | null;
  missingCapabilities: GithubAppMissingCapabilities | null;
  /** The App whose settings hold events and permissions; null until a snapshot names it. */
  appSlug: string | null;
  appOwnerLogin: string | null;
  appOwnerType: "User" | "Organization" | null;
}

/** Where an owner manages, suspends or uninstalls the installation on GitHub. */
export function githubAppSettingsUrl(
  installationId: string,
  target: { login: string; type: "User" | "Organization" },
): string {
  return target.type === "Organization"
    ? `${GITHUB_WEB_ORIGIN}/organizations/${encodeURIComponent(target.login)}/settings/installations/${installationId}`
    : `${GITHUB_WEB_ORIGIN}/settings/installations/${installationId}`;
}

/** Member-safe installation fields; null when the stored config does not parse. */
export function githubAppPublicFields(row: {
  config: (typeof accountIntegrations.$inferSelect)["config"];
  externalId: string | null;
  coverage: readonly AccountIntegrationCoverageEntry[] | null;
}): GithubAppPublicFields | null {
  const parsed = githubAppInstallationConfigSchema.safeParse(row.config);
  if (!parsed.success || !row.externalId) return null;
  const config = parsed.data;
  return {
    installationId: row.externalId,
    capabilities: config.capabilities ?? null,
    missingCapabilities: config.capabilities
      ? missingGithubAppCapabilities(config.capabilities)
      : null,
    appSlug: config.capabilities?.app?.slug ?? null,
    appOwnerLogin: config.capabilities?.app?.ownerLogin ?? null,
    appOwnerType: config.capabilities?.app?.ownerType ?? null,
    targetLogin: config.targetLogin,
    targetType: config.targetType,
    repositorySelection: config.repositorySelection,
    repoCount: row.coverage?.length ?? 0,
    suspendedAt: config.suspendedAt,
    coverageSyncedAt: config.coverageSyncedAt,
    boundByUserId: config.boundByUserId,
    settingsUrl: githubAppSettingsUrl(row.externalId, {
      login: config.targetLogin,
      type: config.targetType,
    }),
  };
}

/** Display names of the users who bound installations; a deleted user is absent. */
export async function loadBoundByNames(
  db: DbReader,
  userIds: readonly (string | null)[],
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, ids));
  return new Map(rows.map((row) => [row.id, row.name]));
}
