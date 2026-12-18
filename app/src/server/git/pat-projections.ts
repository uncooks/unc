import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrationProjects as grants,
  accounts,
  members,
  projectGitRemotes as remotes,
  projects,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { patMembershipExpired, readPatRows, readPatSnapshot } from "./pat-eligibility";
import { originalPatCovers } from "./legacy-authority";
import { effectiveGitRepoUrl, repositoryCoordinates, sameRepositoryUrl } from "./repo-url";
import type { GitPatAccess } from "./pat-management-input";

const snapshotRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

interface Actor {
  accountId: string;
  actorUserId: string;
}
interface Target extends Actor {
  integrationId: string;
}

async function assertAccountActor(tx: Tx, input: Actor, admin: boolean) {
  const [actor] = await tx
    .select({ role: members.role })
    .from(accounts)
    .innerJoin(
      members,
      and(eq(members.organizationId, accounts.id), eq(members.userId, input.actorUserId)),
    )
    .where(and(eq(accounts.id, input.accountId), isNull(accounts.deletionStartedAt)))
    .limit(1);
  if (!actor || (admin && actor.role !== "owner" && actor.role !== "admin")) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: admin ? "git_pat_admin_required" : "git_pat_member_required",
    });
  }
}

export function listAccountGitPats(db: AppDb, input: Actor) {
  return db.transaction(async (tx) => {
    await assertAccountActor(tx, input, false);
    return (await readPatRows(tx, { accountId: input.accountId })).map((row) => {
      const { config, status } = readPatSnapshot(row);
      return { id: row.id, gitProvider: config?.provider ?? null, status };
    });
  }, snapshotRead);
}

async function readAdminPat(tx: Tx, input: Target) {
  await assertAccountActor(tx, input, true);
  const [row] = await readPatRows(tx, {
    accountId: input.accountId,
    integrationId: input.integrationId,
  });
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  const storedGrants =
    row.accessMode === "selected_projects"
      ? await tx
          .select({
            projectId: grants.projectId,
            projectSlug: projects.slug,
            deletionStartedAt: projects.canvasDeletionStartedAt,
          })
          .from(grants)
          .innerJoin(
            projects,
            and(eq(projects.id, grants.projectId), eq(projects.accountId, grants.accountId)),
          )
          .where(
            and(
              eq(grants.accountId, input.accountId),
              eq(grants.accountIntegrationId, input.integrationId),
            ),
          )
          .orderBy(asc(grants.projectId))
      : [];
  const grantedProjectIds = storedGrants
    .filter(({ deletionStartedAt }) => deletionStartedAt === null)
    .map(({ projectId }) => projectId);
  const unavailableGrants = storedGrants
    .filter(({ deletionStartedAt }) => deletionStartedAt !== null)
    .map(({ projectId, projectSlug }) => ({ projectId, projectSlug }));
  return { row, grantedProjectIds, unavailableGrants, ...readPatSnapshot(row) };
}

async function matchingRemotes(
  tx: Tx,
  accountId: string,
  snapshot: Awaited<ReturnType<typeof readAdminPat>>,
) {
  const { config, eligibleCoverage, originalCoverage, row, grantedProjectIds } = snapshot;
  const original = originalCoverage[0];
  if (!config || (!original && !eligibleCoverage.length)) return [];
  const matches = await tx
    .select({
      projectId: projects.id,
      projectSlug: projects.slug,
      remoteId: remotes.id,
      remoteName: remotes.name,
      repoUrl: remotes.repoUrl,
      forgeRepoId: remotes.forgeRepoId,
    })
    .from(remotes)
    .innerJoin(projects, and(eq(projects.id, remotes.projectId), eq(projects.accountId, accountId)))
    .where(
      and(
        eq(remotes.accountId, accountId),
        eq(remotes.state, "attached"),
        eq(remotes.gitProvider, config.provider),
        eq(remotes.origin, config.origin),
        isNull(projects.canvasDeletionStartedAt),
        inArray(
          remotes.forgeRepoId,
          original ? [original.forgeRepoId] : eligibleCoverage.map((entry) => entry.forgeRepoId),
        ),
      ),
    )
    .orderBy(asc(projects.id), asc(remotes.id));
  if (!original) return matches;
  const { secretId, updatedAt, kid } = row;
  if (!secretId || !updatedAt || !kid || row.accessMode !== "selected_projects") return [];
  return matches.filter((remote) =>
    originalPatCovers(
      {
        ...remote,
        accountId,
        integrationId: row.id,
        slot: { secretId, updatedAt, kid },
        repoUrl: effectiveGitRepoUrl(remote.repoUrl),
      },
      grantedProjectIds.includes(remote.projectId),
      original,
    ),
  );
}

function selectedAccess(mode: GitPatAccess["mode"], projectIds: string[]): GitPatAccess {
  return mode === "selected_projects" ? { mode, projectIds } : { mode };
}

function forAccess(access: GitPatAccess) {
  if (access.mode === "all_projects") return () => true;
  const ids = new Set(access.projectIds);
  return ({ projectId }: { projectId: string }) => ids.has(projectId);
}

function impactDto(row: Awaited<ReturnType<typeof matchingRemotes>>[number]) {
  const { projectId, projectSlug, remoteId, remoteName, repoUrl } = row;
  return { projectId, projectSlug, remoteId, remoteName, repoUrl };
}

export function getAccountGitPat(db: AppDb, input: Target) {
  return db.transaction(async (tx) => {
    const snapshot = await readAdminPat(tx, input);
    const { row, config, status, coverage, grantedProjectIds, unavailableGrants } = snapshot;
    const matches = await matchingRemotes(tx, input.accountId, snapshot);
    return {
      id: row.id,
      gitProvider: config?.provider ?? null,
      origin: config?.origin ?? null,
      owner: config?.owner ?? null,
      secretLast4: row.secretLast4,
      expiresAt: config?.expiresAt ?? null,
      status,
      healthCheckedAt: row.healthCheckedAt,
      accessMode: row.accessMode,
      grantedProjectIds,
      unavailableGrants,
      coverage: coverage.map((entry) => ({
        ...entry,
        membershipExpired: patMembershipExpired(entry, row.nowMs),
      })),
      lifecycleRevision: row.lifecycleRevision,
      accessRevision: row.accessRevision,
      impact: matches
        .filter(forAccess(selectedAccess(row.accessMode, grantedProjectIds)))
        .map(impactDto),
    };
  }, snapshotRead);
}

function proposedRepoIds(
  snapshot: Pick<Awaited<ReturnType<typeof readAdminPat>>, "config" | "coverage">,
  repoUrls: readonly string[],
) {
  const { config, coverage } = snapshot;
  const urlsByKey = new Map<string, string>();
  for (const url of repoUrls) {
    try {
      const repo = repositoryCoordinates(url);
      if (
        !repo.origin.startsWith("https://") ||
        repo.origin !== config?.origin ||
        repo.gitProvider !== config.provider ||
        urlsByKey.has(repo.repoUrlKey)
      )
        throw new Error("Invalid repository");
      urlsByKey.set(repo.repoUrlKey, repo.repoUrl);
    } catch {
      throw new TRPCError({ code: "BAD_REQUEST", message: "git_pat_invalid_repositories" });
    }
  }
  return new Set(
    coverage.flatMap((entry) => {
      const proposed = urlsByKey.get(entry.repoUrlKey);
      return proposed && config && sameRepositoryUrl(entry.repoUrl, proposed, config.provider)
        ? [entry.forgeRepoId]
        : [];
    }),
  );
}

async function validateProposedProjects(tx: Tx, accountId: string, access: GitPatAccess) {
  if (access.mode !== "selected_projects" || !access.projectIds.length) return;
  const live = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, accountId),
        isNull(projects.canvasDeletionStartedAt),
        inArray(projects.id, access.projectIds),
      ),
    );
  if (live.length !== access.projectIds.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "git_pat_invalid_grants" });
  }
}

/** Potential coverage impact only: these reads never resolve a winning credential. */
export function previewAccountGitPatImpact(
  db: AppDb,
  input: Target & { access?: GitPatAccess; repoUrls?: string[] },
) {
  return db.transaction(async (tx) => {
    const snapshot = await readAdminPat(tx, input);
    const { row, grantedProjectIds } = snapshot;
    if (input.access) await validateProposedProjects(tx, input.accountId, input.access);
    const repoIds = input.repoUrls ? proposedRepoIds(snapshot, input.repoUrls) : undefined;
    const matches = await matchingRemotes(tx, input.accountId, snapshot);
    const currentAccess = selectedAccess(row.accessMode, grantedProjectIds);
    const allows = forAccess(input.access ?? currentAccess);
    const current = matches.filter(forAccess(currentAccess)).map(impactDto);
    const proposed = (
      snapshot.originalCoverage.length && input.access?.mode === "all_projects" ? [] : matches
    )
      .filter((remote) => allows(remote) && (!repoIds || repoIds.has(remote.forgeRepoId ?? "")))
      .map(impactDto);
    const proposedIds = new Set(proposed.map(({ remoteId }) => remoteId));
    return {
      current,
      proposed,
      lost: current.filter(({ remoteId }) => !proposedIds.has(remoteId)),
      lifecycleRevision: row.lifecycleRevision,
      accessRevision: row.accessRevision,
    };
  }, snapshotRead);
}

export function listGitPatsForProject(
  db: AppDb,
  input: { projectId: string; actorUserId: string },
) {
  return db.transaction(async (tx) => {
    const [project] = await tx
      .select({ accountId: projects.accountId })
      .from(projects)
      .innerJoin(accounts, eq(accounts.id, projects.accountId))
      .innerJoin(
        members,
        and(eq(members.organizationId, accounts.id), eq(members.userId, input.actorUserId)),
      )
      .where(
        and(
          eq(projects.id, input.projectId),
          isNull(projects.canvasDeletionStartedAt),
          isNull(accounts.deletionStartedAt),
        ),
      )
      .limit(1);
    if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
    const projectRemotes = await tx
      .select({
        id: remotes.id,
        provider: remotes.gitProvider,
        origin: remotes.origin,
        repoId: remotes.forgeRepoId,
      })
      .from(remotes)
      .where(
        and(
          eq(remotes.accountId, project.accountId),
          eq(remotes.projectId, input.projectId),
          eq(remotes.state, "attached"),
          isNotNull(remotes.forgeRepoId),
        ),
      )
      .orderBy(asc(remotes.id));
    if (!projectRemotes.length) return [];
    const rows = await readPatRows(tx, {
      accountId: project.accountId,
      projectId: input.projectId,
    });
    return rows.flatMap((row) => {
      const { config, eligibleCoverage } = readPatSnapshot(row);
      if (!config || !eligibleCoverage.length) return [];
      const repoIds = new Set(eligibleCoverage.map((entry) => entry.forgeRepoId));
      const remoteIds = projectRemotes
        .filter(
          (remote) =>
            remote.provider === config.provider &&
            remote.origin === config.origin &&
            remote.repoId !== null &&
            repoIds.has(remote.repoId),
        )
        .map((remote) => remote.id);
      return remoteIds.length ? [{ id: row.id, gitProvider: config.provider, remoteIds }] : [];
    });
  }, snapshotRead);
}
