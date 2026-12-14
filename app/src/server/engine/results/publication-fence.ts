import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import type { SourceRepositoryIdentity } from "@/server/db/json-types";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects } from "@/server/db/schema";
import { SECRET_NAMES, secretExistsSql } from "@/server/kbs/secrets-store";
import { resolveProjectConnections } from "@/server/git/connection";
import type { Tx } from "@/server/task-state/tx";
import {
  getIntegrationProvider,
  type PublicationFenceResolution,
} from "@/server/integrations/routing/registry";
import { RoutingRetry } from "@/server/integrations/routing/settlement";

/** The publication fence's expected connection refusal is not a provider outage. */
// oxlint-disable-next-line typescript/no-restricted-types -- Catches can throw arbitrary values; narrow only the typed refusal.
export function publicationConnectionChangedReason(error: unknown): string | null {
  return error instanceof RoutingRetry && error.message === "connection_changed"
    ? "Repository connection changed during publication"
    : null;
}

export interface PreparedPublicationFence {
  readonly projectId: string;
  readonly repository: Readonly<{
    provider: "github" | "gitlab";
    repoUrl: string;
    forgeRepoId: string;
    host: string;
  }>;
  readonly resolution: PublicationFenceResolution;
}
const preparations = new WeakSet<PreparedPublicationFence>();
function registerPublicationFence(input: PreparedPublicationFence): PreparedPublicationFence {
  const prepared = Object.freeze(input);
  preparations.add(prepared);
  return prepared;
}
function assertPublicationFencePrepared(prepared: PreparedPublicationFence): void {
  if (!preparations.has(prepared)) throw new Error("publication_fence_unprepared");
}

/** Local preparation freezes repository and connection before any provider operation. */
export async function preparePublicationFence(
  db: AppDb,
  projectId: string,
  expectedRepository: SourceRepositoryIdentity,
): Promise<PreparedPublicationFence> {
  if (!expectedRepository.forgeRepoId) throw new Error("Frozen repository identity required");
  const [project] = await db
    .select({
      project: projects,
      hasGitToken: secretExistsSql("project", sql`${projects.id}`, SECRET_NAMES.gitToken),
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project?.project.repoUrl || !project.project.forgeRepoId || !project.project.gitProvider)
    throw new Error("Frozen repository identity required");
  if (
    project.project.gitProvider !== expectedRepository.provider ||
    project.project.forgeRepoId !== expectedRepository.forgeRepoId ||
    project.project.repoUrl !== expectedRepository.repoUrl ||
    new URL(project.project.repoUrl).host !== new URL(expectedRepository.repoUrl).host
  )
    throw new RoutingRetry("connection_changed");
  const [connection] = await resolveProjectConnections(db, [
    { ...project.project, hasGitToken: project.hasGitToken },
  ]);
  if (
    !connection?.kind ||
    (connection.forgeRepoId !== null && connection.forgeRepoId !== project.project.forgeRepoId)
  )
    throw new RoutingRetry("connection_changed");
  const repository = Object.freeze({
    provider: expectedRepository.provider,
    repoUrl: expectedRepository.repoUrl,
    forgeRepoId: expectedRepository.forgeRepoId,
    host: new URL(expectedRepository.repoUrl).host,
  });
  const provider = getIntegrationProvider(repository.provider);
  const resolution = await provider.resolvePublicationFence?.(db, {
    project: project.project,
    connection,
  });
  if (!resolution) throw new RoutingRetry("connection_changed");
  return registerPublicationFence({
    projectId,
    repository,
    resolution,
  });
}

/** FIRST operation in the publication transaction: source/project fences precede all owners. */
export async function fencePublicationFence(
  tx: Tx,
  prepared: PreparedPublicationFence,
): Promise<void> {
  assertPublicationFencePrepared(prepared);
  await lockAccountDeletionAuthority(tx, prepared.resolution.accountId);
  await prepared.resolution.fence(tx);
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, prepared.projectId))
    .for("share")
    .limit(1);
  if (
    !project ||
    project.gitProvider !== prepared.repository.provider ||
    project.forgeRepoId !== prepared.repository.forgeRepoId ||
    !project.repoUrl ||
    new URL(project.repoUrl).host !== prepared.repository.host
  )
    throw new RoutingRetry("connection_changed");
  const [currentConnection] = await resolveProjectConnections(tx, [
    {
      ...project,
      hasGitToken:
        (
          await tx
            .select({
              present: secretExistsSql("project", sql`${project.id}`, SECRET_NAMES.gitToken),
            })
            .from(projects)
            .where(eq(projects.id, project.id))
            .limit(1)
        )[0]?.present ?? false,
    },
  ]);
  if (
    !currentConnection?.kind ||
    (currentConnection.forgeRepoId !== null &&
      currentConnection.forgeRepoId !== prepared.repository.forgeRepoId)
  )
    throw new RoutingRetry("connection_changed");
}
