import { and, eq } from "drizzle-orm";
import {
  integrationConnectionDefaults as defaults,
  projectGitRemotes as remotes,
} from "@/server/db/schema";
import { assertRemoteCoverageHeld } from "@/server/git/remote-connection";
import { forgeConnectionKey, type ForgeRemoteAuthority } from "../forge/contracts";
import { lockForgeRemoteAuthority, prepareForgeRemoteAuthority } from "../forge/remote-authority";
import type { Tx } from "@/server/task-state/tx";
import type { ConnectionIdentity } from "./registry";

interface DefaultRepository {
  origin: string;
  id: string;
}

export function forgeRepositoryDefaultKey(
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
  return readDefault(tx, forgeRepositoryDefaultKey(connection, repository));
}

/** Explicit staged writer; caller authorizes the setting actor and holds the coverage prefix. */
export async function setForgeRepositoryDefaultProject(
  tx: Tx,
  connection: ConnectionIdentity,
  repository: DefaultRepository,
  projectId: string,
  expected?: ForgeRemoteAuthority,
): Promise<void> {
  const key = forgeRepositoryDefaultKey(connection, repository);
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
  const ref = remote && { accountId: connection.accountId, projectId, ...remote };
  const frozen = ref ? (expected ?? (await prepareForgeRemoteAuthority(tx, ref))) : null;
  if (
    !ref ||
    !frozen ||
    frozen.anchor.accountId !== ref.accountId ||
    frozen.anchor.projectId !== ref.projectId ||
    frozen.anchor.remoteId !== ref.remoteId ||
    frozen.provider !== connection.provider ||
    forgeConnectionKey(frozen.provider, frozen.config) !== connection.connectionKey ||
    !(await lockForgeRemoteAuthority(tx, frozen, { coverageHeld: true, activation: "enabled" }))
  )
    throw new Error("Forge routing default is outside the live repository connection");
  await tx
    .insert(defaults)
    .values({ ...key, defaultProjectId: projectId })
    .onConflictDoUpdate({
      target: [defaults.accountId, defaults.provider, defaults.connectionKey],
      set: { defaultProjectId: projectId },
    });
}
