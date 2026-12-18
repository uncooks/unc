import {
  REPOSITORY_IDENTITY_CONFLICT_MESSAGE,
  REPOSITORY_IDENTITY_CONFLICT_PROBLEM,
} from "@/lib/connection-label";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { projects, projectGitRemotes as remotes } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { remoteConnections } from "./remote-connection";

type MetadataMode = "pre-cutover" | "remote-only";
// Switch to remote-only in the stopped cutover build, alongside retirement of scalar writers.
export const mountedMetadataMode: MetadataMode = "pre-cutover";

function attachedProjectSql() {
  return sql<boolean>`exists (select 1 from project_git_remotes r
   where r.account_id = projects.account_id and r.project_id = projects.id
   and r.state = 'attached' and r.forge_repo_id is not null)`;
}

export function legacyProjectSql(mode: MetadataMode) {
  return mode === "pre-cutover"
    ? sql<boolean>`not exists (select 1 from project_git_remotes r
    where r.account_id = projects.account_id and r.project_id = projects.id)`
    : sql<boolean>`false`;
}

export function projectPresenceSql(mode: MetadataMode) {
  if (mode === "remote-only") return attachedProjectSql();
  return sql<boolean>`(${attachedProjectSql()} or (${projects.repoUrl} <> '' and ${projects.defaultBranch} <> '' and ${projects.gitProvider} is not null
      and ${legacyProjectSql(mode)}) is true)`;
}

/** Read-only projection for already authorized projects. Absence from the map is not no-Git. */
export async function projectRepositoryMetadata(
  db: AppDbOrTx,
  ids: readonly string[],
  mode: MetadataMode,
  scope: { accountId?: string; includeDeleting?: boolean } = {},
) {
  const rows = ids.length
    ? await db
        .select({
          id: projects.id,
          accountId: projects.accountId,
          attached: attachedProjectSql(),
          legacy: legacyProjectSql(mode),
          scalarUrl: mode === "pre-cutover" ? projects.repoUrl : sql<null>`null`,
          scalarBranch: mode === "pre-cutover" ? projects.defaultBranch : sql<null>`null`,
          scalarProvider: mode === "pre-cutover" ? projects.gitProvider : sql<null>`null`,
          remoteId: remotes.id,
          repoUrl: remotes.repoUrl,
          defaultBranch: remotes.defaultBranch,
          gitProvider: remotes.gitProvider,
          conflicted: sql<boolean>`${remotes.repositoryConflictRevision} is not null`,
        })
        .from(projects)
        .leftJoin(
          remotes,
          and(
            eq(remotes.projectId, projects.id),
            eq(remotes.accountId, projects.accountId),
            eq(remotes.isDefault, true),
            eq(remotes.state, "attached"),
            isNotNull(remotes.forgeRepoId),
          ),
        )
        .where(
          and(
            inArray(projects.id, ids),
            scope.accountId === undefined ? undefined : eq(projects.accountId, scope.accountId),
            scope.includeDeleting ? undefined : projectAccessSql(projects.id),
          ),
        )
    : [];
  return new Map(
    rows.map(
      ({
        id,
        accountId,
        attached,
        legacy,
        scalarUrl,
        scalarBranch,
        scalarProvider,
        remoteId,
        repoUrl,
        defaultBranch,
        gitProvider,
        conflicted,
      }) => {
        const scalar = legacy && scalarUrl && scalarBranch && scalarProvider;
        return [
          id,
          {
            accountId,
            legacy,
            remoteId,
            conflicted,
            hasRepository: attached || Boolean(scalar),
            summary: scalar
              ? { repoUrl: scalarUrl, defaultBranch: scalarBranch, gitProvider: scalarProvider }
              : { repoUrl, defaultBranch, gitProvider },
          },
        ];
      },
    ),
  );
}

/** Resolve inside the metadata snapshot. An identity conflict overrides even healthy coverage. */
export async function defaultRepositoryConnections(
  db: AppDbOrTx,
  metadata: Awaited<ReturnType<typeof projectRepositoryMetadata>>,
) {
  const refs = Array.from(metadata).flatMap(([projectId, { accountId, remoteId }]) =>
    remoteId ? [{ projectId, accountId, remoteId }] : [],
  );
  const views = await remoteConnections(db, refs);
  return new Map(
    refs.map(({ projectId }, i) => {
      const view = views[i];
      if (!view || !metadata.get(projectId)?.conflicted) return [projectId, view];
      return [
        projectId,
        {
          ...view,
          ready: false,
          sshReady: false,
          problems: [
            {
              code: REPOSITORY_IDENTITY_CONFLICT_PROBLEM,
              message: REPOSITORY_IDENTITY_CONFLICT_MESSAGE,
            },
            ...view.problems,
          ],
        },
      ];
    }),
  );
}
