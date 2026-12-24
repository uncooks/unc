import { gateMcpRefresh } from "./mcp-refresh-failure";
import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { decodeTime } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrationProjects,
  accountIntegrations,
  integrationOauthTokens,
  projects,
  runtimes,
} from "@/server/db/schema";
import { refreshMcpOAuth } from "@/server/engine/mcp-oauth-refresh";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import type { DueWorkJob } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";

interface RefreshReplay {
  id: string;
  integrationId: string;
  accountId: string;
  credentialRevision: number;
  leaseId: string;
  runtimeId: string;
  now: Date;
}

async function clearExpiredLease(db: AppDb, item: RefreshReplay): Promise<void> {
  await db
    .update(integrationOauthTokens)
    .set({ refreshLeaseId: null, refreshLeaseUntil: null, refreshRuntimeId: null })
    .where(
      and(
        eq(integrationOauthTokens.id, item.id),
        eq(integrationOauthTokens.accountId, item.accountId),
        eq(integrationOauthTokens.credentialRevision, item.credentialRevision),
        eq(integrationOauthTokens.refreshLeaseId, item.leaseId),
        eq(integrationOauthTokens.refreshRuntimeId, item.runtimeId),
        lte(integrationOauthTokens.refreshLeaseUntil, item.now),
      ),
    );
}

function refreshDeadlineElapsed(item: RefreshReplay): boolean {
  try {
    // The original command ULID keeps the retry episode's start across replica failures.
    return item.now.getTime() >= decodeTime(item.leaseId.split(":")[0] ?? "") + RETRY_GIVE_UP_MS;
  } catch {
    return true;
  }
}

async function replayExpiredRefresh(db: AppDb, item: RefreshReplay): Promise<void> {
  const [runtime] = await db
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(eq(runtimes.id, item.runtimeId))
    .limit(1);
  if (refreshDeadlineElapsed(item)) {
    await db.transaction(async (tx) => {
      const [integration] = await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(
          and(
            eq(accountIntegrations.id, item.integrationId),
            eq(accountIntegrations.accountId, item.accountId),
          ),
        )
        .for("update");
      if (!integration) return;
      const [token] = await tx
        .select({ id: integrationOauthTokens.id })
        .from(integrationOauthTokens)
        .where(
          and(
            eq(integrationOauthTokens.id, item.id),
            eq(integrationOauthTokens.credentialRevision, item.credentialRevision),
            eq(integrationOauthTokens.refreshLeaseId, item.leaseId),
            eq(integrationOauthTokens.refreshRuntimeId, item.runtimeId),
            lte(integrationOauthTokens.refreshLeaseUntil, item.now),
          ),
        )
        .for("update");
      if (token) await gateMcpRefresh(tx, item.accountId, item.integrationId, item.id, item.now);
    });
  }
  if (!runtime || refreshDeadlineElapsed(item)) {
    await clearExpiredLease(db, item);
    return;
  }
  const [project] = await db
    .select({ id: projects.id })
    .from(accountIntegrations)
    .innerJoin(projects, eq(projects.accountId, accountIntegrations.accountId))
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
        eq(accountIntegrationProjects.accountId, accountIntegrations.accountId),
        eq(accountIntegrationProjects.projectId, projects.id),
      ),
    )
    .where(
      and(
        eq(accountIntegrations.id, item.integrationId),
        eq(accountIntegrations.accountId, item.accountId),
        eq(accountIntegrations.provider, "mcp"),
        eq(accountIntegrations.authType, "oauth"),
        isNull(accountIntegrations.disabledAt),
        isNull(accountIntegrations.healthError),
        or(
          eq(accountIntegrations.accessMode, "all_projects"),
          isNotNull(accountIntegrationProjects.projectId),
        ),
      ),
    )
    .orderBy(projects.id)
    .limit(1);
  if (!project) {
    await clearExpiredLease(db, item);
    return;
  }
  await refreshMcpOAuth(db, {
    integrationId: item.integrationId,
    projectId: project.id,
    credentialRevision: item.credentialRevision,
    leaseId: item.leaseId,
  });
}

interface RefreshReplayCursor {
  expiry: string;
  id: string;
}

function mcpRefreshReplayCandidatesQuery(
  db: AppDb,
  now: Date,
  limit: number,
  after: RefreshReplayCursor | null,
) {
  return db
    .select({
      id: integrationOauthTokens.id,
      integrationId: integrationOauthTokens.accountIntegrationId,
      accountId: integrationOauthTokens.accountId,
      credentialRevision: integrationOauthTokens.credentialRevision,
      leaseId: integrationOauthTokens.refreshLeaseId,
      runtimeId: integrationOauthTokens.refreshRuntimeId,
      // Preserve the database precision for a stable tuple cursor.
      expiry: sql<string>`${integrationOauthTokens.refreshLeaseUntil}::text`,
    })
    .from(integrationOauthTokens)
    .where(
      and(
        sql`${integrationOauthTokens.provider} = 'mcp'`,
        isNotNull(integrationOauthTokens.refreshLeaseId),
        isNotNull(integrationOauthTokens.refreshRuntimeId),
        lte(integrationOauthTokens.refreshLeaseUntil, now),
        after
          ? sql`(${integrationOauthTokens.refreshLeaseUntil}, ${integrationOauthTokens.id}) > (${after.expiry}::timestamptz, ${after.id})`
          : undefined,
      ),
    )
    .orderBy(integrationOauthTokens.refreshLeaseUntil, integrationOauthTokens.id)
    .limit(limit);
}

/** The refresh orchestrator owns the durable command lease and its fenced settlement. */
export function createMcpOAuthRefreshRetryJob(db: AppDb): DueWorkJob<RefreshReplay> {
  let cursor: RefreshReplayCursor | null = null;
  return {
    planCases: () => [
      {
        key: "mcp-oauth-refresh-replay:first",
        selectiveOn: ["refresh_lease_until"],
        build: (db) => mcpRefreshReplayCandidatesQuery(db, new Date(), 4, null).getSQL(),
      },
      {
        key: "mcp-oauth-refresh-replay:resume",
        selectiveOn: ["refresh_lease_until"],
        build: (db) =>
          mcpRefreshReplayCandidatesQuery(db, new Date(), 4, {
            expiry: "2026-01-01T00:00:00Z",
            id: "plan-cursor",
          }).getSQL(),
      },
    ],
    name: "mcp-oauth-refresh-replay",
    pollMs: 5000,
    concurrency: 2,
    claim: async (connection, options, signal) => {
      const now = await dueWorkTime(connection, options.now);
      signal?.throwIfAborted();
      const read = (after: RefreshReplayCursor | null) =>
        mcpRefreshReplayCandidatesQuery(connection, now, Math.min(options.limit, 20), after);
      let rows = await read(cursor);
      signal?.throwIfAborted();
      if (rows.length === 0 && cursor !== null) rows = await read(null);
      signal?.throwIfAborted();
      const last = rows.at(-1);
      cursor = last ? { expiry: last.expiry, id: last.id } : null;
      // The cursor lets each replica visit leases owned by other replicas without starving its own.
      return rows.flatMap(({ expiry: _expiry, ...row }) =>
        row.leaseId && row.runtimeId
          ? [{ ...row, leaseId: row.leaseId, runtimeId: row.runtimeId, now }]
          : [],
      );
    },
    run: async (item) => {
      await replayExpiredRefresh(db, item);
      return { next: null };
    },
    complete: () => Promise.resolve(),
  };
}
