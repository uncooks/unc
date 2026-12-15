import { and, eq } from "drizzle-orm";
import {
  integrationConnectionDefaults as defaults,
  projectGitRemotes as remotes,
  projects,
} from "@/server/db/schema";
import { applicableForgeAutomation } from "@/lib/forge-automation";
import { legacyOriginId } from "@/server/git/legacy-authority";
import { assertRemoteCoverageHeld } from "@/server/git/remote-connection";
import { matchesClone } from "@/server/git/legacy-authority";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { forgeConnectionKey, type ForgeRemoteAuthority } from "../forge/contracts";
import {
  forgeRemoteRef,
  lockForgeRemoteAuthority,
  prepareForgeRemoteAuthority,
} from "../forge/remote-authority";
import type { Tx } from "@/server/task-state/tx";
import type { ConnectionIdentity } from "./registry";

interface DefaultRepository {
  origin: string;
  id: string;
}

function repositoryConnection(
  connection: ConnectionIdentity,
  { origin, id }: DefaultRepository,
): ConnectionIdentity {
  const url = new URL(origin);
  if (
    (connection.provider !== "github" && connection.provider !== "gitlab") ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.origin !== origin ||
    !/^[1-9][0-9]{0,19}$/.test(id)
  )
    throw new Error("Invalid Forge routing default repository");
  return {
    ...connection,
    connectionKey: JSON.stringify([
      "forge-repository-default-v1",
      connection.connectionKey,
      origin,
      id,
    ]),
  };
}

async function readDefault(tx: Tx, connection: ConnectionIdentity) {
  const [row] = await tx
    .select({ projectId: defaults.defaultProjectId })
    .from(defaults)
    .where(
      and(
        eq(defaults.accountId, connection.accountId),
        eq(defaults.provider, connection.provider),
        eq(defaults.connectionKey, connection.connectionKey),
      ),
    );
  return row?.projectId ?? null;
}

/** The returned project remains advisory: routing must check the frozen eligible destinations. */
export function readForgeRepositoryDefaultProject(
  tx: Tx,
  connection: ConnectionIdentity,
  repository: DefaultRepository,
): Promise<string | null> {
  return readDefault(tx, repositoryConnection(connection, repository));
}

async function writeDefault(
  tx: Tx,
  connection: ConnectionIdentity,
  projectId: string,
  replace: boolean,
) {
  const insert = tx.insert(defaults).values({ ...connection, defaultProjectId: projectId });
  const target = [defaults.accountId, defaults.provider, defaults.connectionKey];
  if (replace) await insert.onConflictDoUpdate({ target, set: { defaultProjectId: projectId } });
  else await insert.onConflictDoNothing({ target });
}

/** Explicit staged writer; caller authorizes the setting actor and holds the coverage prefix. */
export async function setForgeRepositoryDefaultProject(
  tx: Tx,
  connection: ConnectionIdentity,
  repository: DefaultRepository,
  projectId: string,
): Promise<void> {
  const key = repositoryConnection(connection, repository);
  assertRemoteCoverageHeld(tx, connection.accountId);
  // Only an attached identity in the requested project may become the default.
  const [remote] = await tx
    .select({ remoteId: remotes.id })
    .from(remotes)
    .where(
      and(
        eq(remotes.accountId, connection.accountId),
        eq(remotes.projectId, projectId),
        eq(remotes.state, "attached"),
        eq(remotes.gitProvider, connection.provider === "github" ? "github" : "gitlab"),
        eq(remotes.origin, repository.origin),
        eq(remotes.forgeRepoId, repository.id),
      ),
    );
  const frozen = remote
    ? await prepareForgeRemoteAuthority(tx, {
        accountId: connection.accountId,
        projectId,
        ...remote,
      })
    : null;
  if (
    !frozen ||
    forgeConnectionKey(frozen.provider, frozen.config) !== connection.connectionKey ||
    !(await lockForgeRemoteAuthority(tx, frozen, { coverageHeld: true, activation: "enabled" }))
  )
    throw new Error("Forge routing default is outside the live repository connection");
  await writeDefault(tx, key, projectId, true);
}

/** Run only from staged seed publication, after offline verification. Copies no scalar authority. */
export async function initializeForgeRepositoryDefault(tx: Tx, frozen: ForgeRemoteAuthority) {
  const ref = forgeRemoteRef(frozen);
  const connection = {
    accountId: ref.accountId,
    provider: frozen.provider,
    connectionKey: forgeConnectionKey(frozen.provider, frozen.config),
  };
  if (!(await lockForgeRemoteAuthority(tx, frozen, { coverageHeld: true, activation: "enabled" })))
    throw new Error("Forge routing default is outside the live repository connection");
  const legacyOriginal =
    ref.remoteId === legacyOriginId(ref) && frozen.config.via !== "account_pat"
      ? await matchesLegacyDefault(tx, connection, frozen)
      : false;
  if (legacyOriginal || frozen.anchor.kind === "pat")
    await writeDefault(
      tx,
      repositoryConnection(connection, {
        origin: new URL(frozen.repository.url).origin,
        id: frozen.repository.id,
      }),
      ref.projectId,
      false,
    );
}

async function matchesLegacyDefault(
  tx: Tx,
  connection: ConnectionIdentity,
  frozen: ForgeRemoteAuthority,
): Promise<boolean> {
  const { projectId } = forgeRemoteRef(frozen);
  if ((await readDefault(tx, connection)) !== projectId) return false;
  const [project] = await tx
    .select({
      repoUrl: projects.repoUrl,
      provider: projects.gitProvider,
      forgeRepoId: projects.forgeRepoId,
      activation: projects.forgeAutomation,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, frozen.accountId)));
  return Boolean(
    project?.repoUrl &&
    project.provider === frozen.provider &&
    (project.forgeRepoId === null || project.forgeRepoId === frozen.repository.id) &&
    matchesClone(repositoryCoordinates(frozen.repository.url), project.repoUrl, frozen.provider) &&
    applicableForgeAutomation(project.activation, {
      provider: frozen.provider,
      host: frozen.repository.host,
      repositoryId: frozen.repository.id,
      connectionKey: connection.connectionKey,
    }),
  );
}
