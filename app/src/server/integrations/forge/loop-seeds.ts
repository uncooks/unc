import type { AppDb } from "@/server/db/client";
import { forgeSeedStorageKeySql, seedTargetPendingSql } from "../routing/seed-state";
import { sql } from "drizzle-orm";
import { applicableForgeAutomation } from "@/lib/forge-automation";
import { and, asc, eq, gt, isNotNull } from "drizzle-orm";
import { projectGitRemotes, projects } from "@/server/db/schema";
import { projectRepoSelection } from "@/server/engine/repo";
import { resolveProjectConnections, resolveProjectRepositoryId } from "@/server/git/connection";
import { parseGitLabRepoUrl } from "@/server/git/repo-url";
import { seedProjectLoopCatalog } from "../routing/loop-publication";
import { setConnectionDefaultProject } from "../routing/admission";
import type { IntegrationProvider } from "../routing/registry";
import {
  forgeRepositorySchema,
  forgeHostSchema,
  parseForgeConnectionKey,
  forgeConnectionKey,
  type ForgeProvider,
} from "./contracts";
import { freezeForgeConnection, revalidateForgeConnection } from "./authority";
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
    if (remote) {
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
    }
    const config = parseForgeConnectionKey(provider, target.connection.connectionKey);
    const [project] = await tx
      .select({ ...projectRepoSelection(), forgeAutomation: projects.forgeAutomation })
      .from(projects)
      .where(
        and(
          eq(projects.id, target.projectId),
          eq(projects.accountId, target.connection.accountId),
          eq(projects.gitProvider, provider),
        ),
      )
      .limit(1);
    if (!config || !project?.repoUrl) return "deferred";
    const repositoryId = await resolveProjectRepositoryId(tx, project);
    if (!repositoryId) return "deferred";
    const parsedUrl = parseGitLabRepoUrl(project.repoUrl);
    const repository = forgeRepositorySchema.safeParse({
      host: new URL(project.repoUrl).host,
      id: repositoryId,
      fullPath: parsedUrl.projectPath,
      url: project.repoUrl,
    });
    if (!repository.success) return "deferred";
    const frozen = await freezeForgeConnection(tx, {
      accountId: project.accountId,
      projectId: project.id,
      provider,
      repository: repository.data,
      config,
    });
    if (!frozen || !(await revalidateForgeConnection(tx, frozen, project.id))) return "deferred";
    const choices = project.forgeAutomation;
    if (
      !choices ||
      !applicableForgeAutomation(choices, {
        provider,
        host: repository.data.host,
        repositoryId,
        connectionKey: target.connection.connectionKey,
      })
    )
      throw new Error("Forge automation not configured");
    if (config.via === "pat") await setConnectionDefaultProject(tx, target.connection, project.id);
    await seedProjectLoopCatalog(
      tx,
      forgeSeedDefinitions(
        provider,
        project,
        choices,
        repository.data,
        config,
        target.connection.connectionKey,
        target.refreshUntouched,
      ),
      choices.runAsUserId,
    );
    return "published";
  };
}
/** Project-keyset pages also cover all_projects installations and PAT-only repositories. */
export function forgeSeedTargetsQuery(
  db: AppDb,
  provider: ForgeProvider,
  input: Parameters<NonNullable<IntegrationProvider["listSeedTargets"]>>[1],
  limit: number,
) {
  return db
    .select({ ...projectRepoSelection(), forgeAutomation: projects.forgeAutomation })
    .from(projects)
    .where(
      and(
        eq(projects.gitProvider, provider),
        isNotNull(projects.forgeAutomation),
        input.projectId ? eq(projects.id, input.projectId) : undefined,
        input.includeSettled
          ? undefined
          : seedTargetPendingSql(
              projects.id,
              provider,
              sql`${projects.forgeAutomation}->>'connectionKey'`,
              FORGE_SEED_CATALOG_VERSION,
            ),
        input.cursor ? gt(projects.id, input.cursor) : undefined,
      ),
    )
    .orderBy(asc(projects.id))
    .limit(limit + 1);
}

export function createForgeSeedTargetLister(
  provider: ForgeProvider,
): NonNullable<IntegrationProvider["listSeedTargets"]> {
  return async (db, input) => {
    const limit = Math.max(1, Math.min(500, input.limit));
    const rows = await forgeSeedTargetsQuery(db, provider, input, limit);
    const page = rows.slice(0, limit),
      connections = await resolveProjectConnections(db, page);
    const targets = [];
    for (const [index, project] of page.entries()) {
      const connection = connections[index];
      if (!project.repoUrl || !connection?.kind) continue;
      const repositoryId = await resolveProjectRepositoryId(db, project);
      if (!repositoryId) continue;
      const config = connection.integrationId
        ? { via: "installation" as const, integrationId: connection.integrationId }
        : { via: "pat" as const, projectId: project.id };
      const connectionKey = forgeConnectionKey(provider, config);
      const choices = project.forgeAutomation;
      if (
        choices &&
        applicableForgeAutomation(choices, {
          provider,
          host: forgeHostSchema.parse(new URL(project.repoUrl).host),
          repositoryId,
          connectionKey,
        })
      )
        targets.push({
          connection: { accountId: project.accountId, provider, connectionKey },
          projectId: project.id,
          createdBy: choices.runAsUserId,
        });
    }
    return { targets, nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null };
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
        input.cursor ? gt(r.id, input.cursor) : undefined,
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
