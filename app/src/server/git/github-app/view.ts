import { readRegisteredForgeApp } from "@/server/e2e/forge-network";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, instanceSettings } from "@/server/db/schema";
import { githubAppInstallationConfigSchema } from "@/server/db/json-types";
import { deferRepositoryCoverageChanged } from "@/server/integrations/change-events";
import { githubAppIdentity, nextCapabilitySnapshot, pushAdmissionChanged } from "./capabilities";
import { loadGithubAppCredentials } from "./config";
import { GithubAppClient, type GithubAppClientDeps, type GithubAppMetadata } from "./client";
import { readGithubAppEnv, readStoredGithubApp } from "./config";
import { GITHUB_WEB_ORIGIN, githubAppUrls } from "./urls";

/** Browser-safe App description. Carries no secret. */
export type GithubAppPublicView =
  | { configured: false; webhookUrl: string }
  | {
      configured: true;
      source: "env" | "db";
      appId: number;
      slug: string;
      name: string;
      /** Visibility selected at creation. Env Apps have no creation record. */
      createdPublic: boolean | null;
      ownerLogin: string | null;
      ownerType: string | null;
      htmlUrl: string;
      webhookUrl: string;
      permissions: Record<string, string>;
      events: string[];
      /** Live `GET /app` failed; the view contains the last stored public metadata. */
      metadataError: string | null;
    };

const METADATA_TTL_MS = 5 * 60_000;
/** Display fallback only: the last successful `GET /app` per App, never a source of writes. */
const metadataCache = new Map<string, { expiresAt: number; metadata: GithubAppMetadata }>();

/** Tests only. */
export function clearGithubAppMetadataCache(): void {
  metadataCache.clear();
}

function metadataKey(appId: number, privateKey: string): string {
  return createHash("sha256").update(String(appId)).update(privateKey).digest("hex");
}

/** The cached public metadata for a view whose fresh `GET /app` failed. */
function cachedMetadata(appId: number, privateKey: string, deps: GithubAppClientDeps) {
  const cached = metadataCache.get(metadataKey(appId, privateKey));
  return cached && cached.expiresAt > (deps.now ?? Date.now)() ? cached.metadata : null;
}

/**
 * Fresh `GET /app`, then the installation diagnostics from that read. Rows are
 * read before any provider request, and each write is compare-and-set on that
 * read, so a write's App metadata and grants are newer than anything the row
 * held when it was read; a row changed meanwhile keeps the newer writer's data.
 */
async function refreshFromFreshMetadata(
  db: AppDb,
  credentials: { appId: number; privateKey: string },
  deps: GithubAppClientDeps,
): Promise<GithubAppMetadata> {
  const rows = await db
    .select()
    .from(accountIntegrations)
    .where(
      and(eq(accountIntegrations.provider, "github_app"), isNull(accountIntegrations.disabledAt)),
    );
  const client = new GithubAppClient(credentials, deps);
  const metadata = await client.getApp();
  metadataCache.set(metadataKey(credentials.appId, credentials.privateKey), {
    expiresAt: (deps.now ?? Date.now)() + METADATA_TTL_MS,
    metadata,
  });
  await refreshInstallationCapabilities(db, client, metadata, rows);
  return metadata;
}

/** Diagnostic refresh never mutates coverage or healthError, and loses races to every other writer. */
async function refreshInstallationCapabilities(
  db: AppDb,
  client: GithubAppClient,
  metadata: GithubAppMetadata,
  rows: (typeof accountIntegrations.$inferSelect)[],
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 4) {
    await Promise.all(
      rows.slice(offset, offset + 4).map(async (row) => {
        const config = githubAppInstallationConfigSchema.safeParse(row.config);
        if (!config.success || !row.externalId) return;
        try {
          const installation = await client.getInstallation(Number(row.externalId));
          if (!installation) return;
          const app = await (readRegisteredForgeApp(row.externalId, () => client.getApp()) ??
            metadata);
          const capabilities = nextCapabilitySnapshot(config.data.capabilities, {
            events: app.events,
            appPermissions: app.permissions,
            permissions: installation.permissions ?? null,
            app: githubAppIdentity(app),
            checkedAt: new Date().toISOString(),
          });
          await db.transaction(async (tx) => {
            await tx
              .select({ id: accountIntegrations.id })
              .from(accountIntegrations)
              .where(eq(accountIntegrations.id, row.id))
              .for("update");
            const [written] = await tx
              .update(accountIntegrations)
              .set({
                config: sql`jsonb_set(${accountIntegrations.config}, '{capabilities}', ${JSON.stringify(capabilities)}::jsonb)`,
              })
              .where(
                and(
                  eq(accountIntegrations.id, row.id),
                  eq(accountIntegrations.lifecycleRevision, row.lifecycleRevision),
                  eq(accountIntegrations.config, config.data),
                ),
              )
              .returning({ accountId: accountIntegrations.accountId });
            if (written && pushAdmissionChanged(config.data.capabilities, capabilities))
              deferRepositoryCoverageChanged(written.accountId);
          });
        } catch {
          // Capability diagnostics do not invalidate healthy installation coverage.
        }
      }),
    );
  }
}

export async function githubAppPublicView(
  db: AppDb,
  deps: GithubAppClientDeps = {},
): Promise<GithubAppPublicView> {
  const webhookUrl = githubAppUrls().webhook;
  const env = readGithubAppEnv();
  if (env) {
    let metadata: GithubAppMetadata | null = null;
    let metadataError = "GitHub App lookup failed";
    try {
      metadata = await refreshFromFreshMetadata(db, env, deps);
    } catch (error) {
      if (error instanceof Error && error.name === "GithubAppApiError")
        metadataError = error.message;
      metadata = cachedMetadata(env.appId, env.privateKey, deps);
    }
    if (metadata)
      return {
        configured: true,
        source: "env",
        createdPublic: null,
        appId: env.appId,
        slug: env.slug,
        name: metadata.name,
        ownerLogin: metadata.owner?.login ?? null,
        ownerType: metadata.owner?.type ?? null,
        htmlUrl: metadata.html_url,
        webhookUrl,
        permissions: metadata.permissions,
        events: metadata.events,
        metadataError: null,
      };
    return {
      configured: true,
      source: "env",
      createdPublic: null,
      appId: env.appId,
      slug: env.slug,
      name: env.slug,
      ownerLogin: null,
      ownerType: null,
      htmlUrl: `${GITHUB_WEB_ORIGIN}/apps/${encodeURIComponent(env.slug)}`,
      webhookUrl,
      permissions: {},
      events: [],
      metadataError,
    };
  }
  const stored = await readStoredGithubApp(db);
  if (!stored) return { configured: false, webhookUrl };
  let metadata: GithubAppMetadata | null = null;
  let metadataError: string | null = null;
  let credentials: Awaited<ReturnType<typeof loadGithubAppCredentials>> = null;
  try {
    credentials = await loadGithubAppCredentials(db);
    if (!credentials) throw new Error("GitHub App not configured");
    metadata = await refreshFromFreshMetadata(db, credentials, deps);
    await db
      .update(instanceSettings)
      .set({
        value: sql`${instanceSettings.value} || ${JSON.stringify({ permissions: metadata.permissions, events: metadata.events })}::jsonb`,
      })
      .where(and(eq(instanceSettings.key, "github_app"), eq(instanceSettings.value, stored)));
  } catch {
    // Only a failed `GET /app` falls back to the display cache.
    const cached =
      !metadata && credentials
        ? cachedMetadata(credentials.appId, credentials.privateKey, deps)
        : null;
    if (cached) metadata = cached;
    else metadataError = "GitHub App lookup failed";
  }
  return {
    configured: true,
    source: "db",
    createdPublic: stored.public ?? false,
    appId: stored.appId,
    slug: stored.slug,
    name: stored.name,
    ownerLogin: stored.ownerLogin,
    ownerType: stored.ownerType,
    htmlUrl: stored.htmlUrl,
    webhookUrl,
    permissions: metadata?.permissions ?? stored.permissions,
    events: metadata?.events ?? stored.events,
    metadataError,
  };
}
