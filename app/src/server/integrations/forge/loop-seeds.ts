import type { AppDb } from "@/server/db/client";
import { forgeSeedStorageKeySql, seedTargetPendingSql } from "../routing/seed-state";
import { sql } from "drizzle-orm";
import { and, asc, eq, gt, isNotNull } from "drizzle-orm";
import { projectGitRemotes } from "@/server/db/schema";
import { seedProjectLoopCatalog } from "../routing/loop-publication";
import type { IntegrationProvider } from "../routing/registry";
import { forgeConnectionKey, type ForgeProvider } from "./contracts";
import {
  forgeRemoteRef,
  isForgeRemoteActivated,
  prepareForgeRemoteAuthority,
  readForgeRemote,
} from "./remote-authority";
import { withForgeRemotePublication } from "./remote-publication";
import { forgeSeedDefinitions } from "./seed-definitions";

/** Advance whenever the authored Forge seed set changes. */
export const FORGE_SEED_CATALOG_VERSION = 8;

export function createForgeSeedLoops(
  provider: ForgeProvider,
): NonNullable<IntegrationProvider["seedLoops"]> {
  return async (tx, target) => {
    const remote = target.remoteAuthority;
    if (!remote) return "deferred";

    const ref = forgeRemoteRef(remote);
    if (
      remote.provider !== provider ||
      ref.accountId !== target.connection.accountId ||
      ref.projectId !== target.projectId ||
      forgeConnectionKey(provider, remote.config) !== target.connection.connectionKey
    )
      return "deferred";
    const row = await readForgeRemote(tx, ref);
    if (!row?.forgeAutomation || !isForgeRemoteActivated(row, remote)) return "deferred";
    const choices = row.forgeAutomation;
    if (choices.runAsUserId !== target.createdBy) return "deferred";
    await withForgeRemotePublication(tx, remote, () =>
      seedProjectLoopCatalog(
        tx,
        forgeSeedDefinitions(
          provider,
          { id: ref.projectId },
          choices,
          remote.repository,
          remote.config,
          target.connection.connectionKey,
          target.refreshUntouched,
        ),
        choices.runAsUserId,
      ),
    );
    return "published";
  };
}

export function remoteForgeSeedTargetsQuery(
  db: AppDb,
  provider: ForgeProvider,
  input: Parameters<NonNullable<IntegrationProvider["listSeedTargets"]>>[1],
  limit: number,
) {
  const r = projectGitRemotes;
  return db
    .select({
      accountId: r.accountId,
      projectId: r.projectId,
      remoteId: r.id,
      provider: r.gitProvider,
      origin: r.origin,
      repoUrl: r.repoUrl,
      forgeRepoId: r.forgeRepoId,
      defaultBranch: r.defaultBranch,
      forgeAutomation: r.forgeAutomation,
      activationEpoch: r.forgeAutomationEpoch,
    })
    .from(r)
    .where(
      and(
        eq(r.gitProvider, provider),
        eq(r.state, "attached"),
        isNotNull(r.forgeAutomation),
        input.projectId ? eq(r.projectId, input.projectId) : undefined,
        input.cursor ? gt(r.id, input.cursor) : input.projectId ? sql`${r.id} >= ''` : undefined,
        input.includeSettled
          ? undefined
          : seedTargetPendingSql(
              sql`${r}."project_id"`,
              provider,
              forgeSeedStorageKeySql(
                sql`${r}."forge_automation"->>'connectionKey'`,
                sql`${r}."id"`,
              ),
              FORGE_SEED_CATALOG_VERSION,
            ),
      ),
    )
    .orderBy(asc(r.id))
    .limit(limit + 1);
}

export async function listRemoteForgeSeedTargets(
  db: AppDb,
  provider: ForgeProvider,
  input: Parameters<NonNullable<IntegrationProvider["listSeedTargets"]>>[1],
  held?: (id: string) => void,
): ReturnType<NonNullable<IntegrationProvider["listSeedTargets"]>> {
  const limit = Math.max(1, Math.min(500, input.limit));
  const rows = await remoteForgeSeedTargetsQuery(db, provider, input, limit);
  const targets = [];
  const page = rows.slice(0, limit);
  for (const row of page) {
    if (!row.forgeAutomation) continue;
    const frozen = await prepareForgeRemoteAuthority(db, row);
    if (!frozen || !isForgeRemoteActivated(row, frozen)) {
      held?.(row.remoteId);
      continue;
    }
    targets.push({
      connection: {
        accountId: row.accountId,
        provider,
        connectionKey: forgeConnectionKey(provider, frozen.config),
      },
      projectId: row.projectId,
      createdBy: row.forgeAutomation.runAsUserId,
      remoteAuthority: frozen,
    });
  }
  return { targets, nextCursor: rows.length > limit ? (page.at(-1)?.remoteId ?? null) : null };
}

/** List exact attached Forge seed owners for a provider. */
export function createForgeSeedTargetLister(
  provider: ForgeProvider,
): NonNullable<IntegrationProvider["listSeedTargets"]> {
  return (db, input) => listRemoteForgeSeedTargets(db, provider, input);
}
