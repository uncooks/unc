import { projectUpgradeHeld } from "@/server/git/upgrade-state";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { applicableForgeAutomation, forgeAutomationSchema } from "@/lib/forge-automation";
import {
  assertAccountDeletionAuthorityHeld,
  assertAccountNotDeleting,
} from "@/server/db/account-deletion-authority";
import { accounts, members, projectGitRemotes as remotes, projects } from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { legacyOriginId, originalPatAuthority } from "@/server/git/legacy-authority";
import {
  assertRemoteCoverageHeld,
  currentRemoteSelection,
  lockRemoteCoverage,
  readBackfillAutomationAnchor,
  requireRemoteSelection,
  type RemoteAnchor,
  type RemoteRef,
} from "@/server/git/remote-connection";
import {
  parseGitLabRepoUrl,
  repositoryCoordinates,
  sameRepositoryUrl,
} from "@/server/git/repo-url";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import {
  forgeConnectionKey,
  forgeRemoteAuthoritySchema,
  forgeRemoteSubscriptionConfigSchema,
  forgeRepositorySchema,
  type ForgeFrozenAuthority,
  type ForgeProvider,
  type ForgeRemoteAuthority,
  type ForgeRemoteAuthorityConfig,
  type ForgeRemoteSubscriptionConfig,
  type ForgeRepository,
} from "./contracts";

export const remoteProjection = {
  accountId: remotes.accountId,
  projectId: remotes.projectId,
  remoteId: remotes.id,
  provider: remotes.gitProvider,
  origin: remotes.origin,
  repoUrl: remotes.repoUrl,
  forgeRepoId: remotes.forgeRepoId,
  defaultBranch: remotes.defaultBranch,
  forgeAutomation: remotes.forgeAutomation,
  activationEpoch: remotes.forgeAutomationEpoch,
};

function availableRemotes(db: AppDbOrTx) {
  return db
    .select(remoteProjection)
    .from(remotes)
    .innerJoin(
      projects,
      and(
        eq(projects.id, remotes.projectId),
        eq(projects.accountId, remotes.accountId),
        isNull(projects.canvasDeletionStartedAt),
      ),
    )
    .innerJoin(
      accounts,
      and(eq(accounts.id, remotes.accountId), isNull(accounts.deletionStartedAt)),
    );
}

function sameOwner(ref: RemoteRef) {
  return and(
    eq(remotes.accountId, ref.accountId),
    eq(remotes.projectId, ref.projectId),
    eq(remotes.id, ref.remoteId),
  );
}

/** Advisory attached-row projection. Never returns hook or credential material. */
export async function readForgeRemote(db: AppDbOrTx, ref: RemoteRef) {
  const [row] = await availableRemotes(db)
    .where(and(sameOwner(ref), eq(remotes.state, "attached")))
    .limit(1);
  return row?.forgeRepoId ? row : null;
}

type ForgeRemote = NonNullable<Awaited<ReturnType<typeof readForgeRemote>>>;

function repositoryOf(row: ForgeRemote): ForgeRepository | null {
  try {
    const repo = repositoryCoordinates(row.repoUrl);
    if (repo.origin !== row.origin || repo.gitProvider !== row.provider) return null;
    const parsed = forgeRepositorySchema.safeParse({
      id: row.forgeRepoId,
      host: new URL(row.origin).host,
      url: row.repoUrl,
      fullPath: parseGitLabRepoUrl(row.repoUrl).projectPath,
    });
    return parsed.data ?? null;
  } catch {
    return null;
  }
}

function consistentRepository(repository: ForgeRepository, provider: ForgeProvider): string | null {
  const parsed = forgeRepositorySchema.safeParse(repository);
  if (!parsed.success) return null;
  const { url, host, fullPath } = parsed.data;
  try {
    const repo = repositoryCoordinates(url);
    return repo.gitProvider === provider &&
      new URL(repo.origin).host === host &&
      parseGitLabRepoUrl(url).projectPath === fullPath
      ? repo.origin
      : null;
  } catch {
    return null;
  }
}

async function connectionConfig(
  db: AppDbOrTx,
  ref: RemoteRef,
  anchor: RemoteAnchor,
  repository: ForgeRepository,
): Promise<ForgeRemoteAuthorityConfig> {
  if (anchor.kind !== "pat") return { via: "installation", integrationId: anchor.integrationId };
  if (ref.remoteId === legacyOriginId(ref) && anchor.slot) {
    // Legacy persisted PAT witnesses encode milliseconds. The winner itself retains
    // the precise account slot timestamp and key so later rechecks cannot round them.
    const mapped = await originalPatAuthority(
      db,
      {
        ...ref,
        provider: anchor.provider,
        repoUrl: repository.url,
        forgeRepoId: repository.id,
        secretId: anchor.slot.secretId,
        secretUpdatedAt: new Date(anchor.slot.updatedAt).toISOString(),
      },
      anchor.slot,
    );
    if (mapped?.remoteId === ref.remoteId && mapped.integrationId === anchor.integrationId)
      return { via: "pat", projectId: ref.projectId };
  }
  return { via: "account_pat", integrationId: anchor.integrationId };
}

/** Prepare a credential-free snapshot, not permission to send or commit. */
export async function prepareForgeRemoteAuthority(
  db: AppDbOrTx,
  ref: RemoteRef,
  expectedAnchor?: RemoteAnchor,
  options?: { branchIndependent: true },
): Promise<ForgeRemoteAuthority | null> {
  if (
    expectedAnchor &&
    (expectedAnchor.accountId !== ref.accountId ||
      expectedAnchor.projectId !== ref.projectId ||
      expectedAnchor.remoteId !== ref.remoteId ||
      expectedAnchor.purpose !== "automation")
  )
    return null;
  if (await projectUpgradeHeld(db, ref.projectId)) return null;
  try {
    const { anchor } = expectedAnchor
      ? await currentRemoteSelection(db, expectedAnchor, options)
      : await requireRemoteSelection(db, ref, "automation");
    return await snapshotForgeRemote(db, ref, anchor, options);
  } catch (error) {
    if (error instanceof CoverageChangedError) return null;
    throw error;
  }
}

/** Derive reproducible offline copies using the manifest's verified time, not live permissions. */
export async function prepareBackfillForgeAuthority(tx: Tx, ref: RemoteRef, verifiedAt: string) {
  const anchor = await readBackfillAutomationAnchor(tx, ref, verifiedAt);
  return anchor && snapshotForgeRemote(tx, ref, anchor);
}

export async function snapshotForgeRemote(
  db: AppDbOrTx,
  ref: RemoteRef,
  anchor: RemoteAnchor,
  options?: { branchIndependent?: true; row?: ForgeRemote },
): Promise<ForgeRemoteAuthority | null> {
  const row = options?.row ?? (await readForgeRemote(db, ref));
  if (!row) return null;
  const repository = repositoryOf(row);
  if (
    !repository ||
    anchor.provider !== row.provider ||
    anchor.repoUrl !== row.repoUrl ||
    (!options?.branchIndependent && anchor.defaultBranch !== row.defaultBranch) ||
    anchor.forgeRepoId !== repository.id
  )
    return null;
  const config = await connectionConfig(db, ref, anchor, repository);
  const parsed = forgeRemoteAuthoritySchema.safeParse({
    mode: "remote",
    accountId: ref.accountId,
    provider: row.provider,
    config,
    repository,
    anchor,
    activationEpoch: row.activationEpoch,
  } satisfies Omit<ForgeRemoteAuthority, "anchor"> & { anchor: RemoteAnchor });
  return parsed.data ?? null;
}

export function forgeRemoteRef(frozen: ForgeRemoteAuthority): RemoteRef {
  const { accountId, projectId, remoteId } = frozen.anchor;
  return { accountId, projectId, remoteId };
}

export function isForgeRemoteActivated(row: ForgeRemote, frozen: ForgeRemoteAuthority): boolean {
  const choices = forgeAutomationSchema.safeParse(row.forgeAutomation);
  return (
    choices.success &&
    row.accountId === frozen.accountId &&
    row.projectId === frozen.anchor.projectId &&
    row.remoteId === frozen.anchor.remoteId &&
    row.provider === frozen.provider &&
    row.repoUrl === frozen.repository.url &&
    row.forgeRepoId === frozen.repository.id &&
    row.activationEpoch === frozen.activationEpoch &&
    applicableForgeAutomation(choices.data, {
      provider: frozen.provider,
      host: frozen.repository.host,
      repositoryId: frozen.repository.id,
      connectionKey: forgeConnectionKey(frozen.provider, frozen.config),
    })
  );
}

interface AuthorityOptions {
  /** Enabled includes the frozen activation epoch; epoch alone also supports disconnected setup. */
  activation?: "epoch" | "enabled";
}

/** Recheck exact attachment, slot, winner and optionally the activation; no provider I/O. */
export async function revalidateForgeRemoteAuthority(
  db: AppDbOrTx,
  frozen: ForgeRemoteAuthority,
  options: AuthorityOptions = {},
): Promise<boolean> {
  const ref = forgeRemoteRef(frozen);
  // The admitted default is launch metadata, not part of the credential identity.
  const fresh = await prepareForgeRemoteAuthority(db, ref, frozen.anchor, {
    branchIndependent: true,
  });
  if (
    !fresh ||
    fresh.accountId !== frozen.accountId ||
    fresh.provider !== frozen.provider ||
    !isDeepStrictEqual(fresh.repository, frozen.repository) ||
    !isDeepStrictEqual(fresh.config, frozen.config) ||
    (options.activation !== undefined && fresh.activationEpoch !== frozen.activationEpoch)
  )
    return false;
  if (options.activation !== "enabled") return true;
  const row = await readForgeRemote(db, ref);
  return row !== null && isForgeRemoteActivated(row, frozen);
}

/** Acquire all project owners before remote rows, with writer locks from the outset. */
export async function lockForgeRemoteTargets(
  tx: Tx,
  refs: readonly RemoteRef[],
  options: { write?: boolean } = {},
): Promise<void> {
  const [first] = refs;
  if (!first) return;
  if (refs.some((ref) => ref.accountId !== first.accountId))
    throw new Error("Remote Forge targets must belong to one account");
  assertRemoteCoverageHeld(tx, first.accountId);
  const projectIds = [...new Set(refs.map((ref) => ref.projectId))].sort();
  const mode = options.write ? "update" : "share";
  const owners = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, first.accountId),
        inArray(projects.id, projectIds),
        isNull(projects.canvasDeletionStartedAt),
      ),
    )
    .orderBy(asc(projects.id))
    .for(mode, { noWait: true });
  if (owners.length !== projectIds.length) throw new CoverageChangedError();
  const rows = await tx
    .select({ projectId: remotes.projectId, remoteId: remotes.id })
    .from(remotes)
    .where(
      and(
        eq(remotes.accountId, first.accountId),
        inArray(remotes.id, [...new Set(refs.map((ref) => ref.remoteId))]),
        eq(remotes.state, "attached"),
      ),
    )
    .orderBy(asc(remotes.projectId), asc(remotes.id))
    .for(mode, { noWait: true });
  if (
    refs.some(
      (ref) =>
        !rows.some((row) => row.remoteId === ref.remoteId && row.projectId === ref.projectId),
    )
  )
    throw new CoverageChangedError();
}

/** Use coverageHeld only in a composed transaction that already took the complete prefix. */
export async function lockForgeRemoteAuthority(
  tx: Tx,
  frozen: ForgeRemoteAuthority,
  options: AuthorityOptions & { coverageHeld?: boolean } = {},
): Promise<boolean> {
  const ref = forgeRemoteRef(frozen);
  if (!options.coverageHeld) await lockRemoteCoverage(tx, ref.accountId);
  try {
    await lockForgeRemoteTargets(tx, [ref]);
    return await revalidateForgeRemoteAuthority(tx, frozen, options);
  } catch (error) {
    if (error instanceof CoverageChangedError) return false;
    throw error;
  }
}

/** Subscription identity is logical; credential and activation generations are checked separately. */
export function matchesForgeRemoteSubscription(
  frozen: ForgeRemoteAuthority,
  config: ForgeRemoteSubscriptionConfig,
): boolean {
  const parsed = forgeRemoteSubscriptionConfigSchema.safeParse(config);
  return (
    parsed.success &&
    forgeConnectionKey(frozen.provider, parsed.data) ===
      forgeConnectionKey(frozen.provider, frozen.config) &&
    parsed.data.repository.host === frozen.repository.host &&
    parsed.data.repository.id === frozen.repository.id
  );
}

/** Retained witnesses can be matched only at the verified original attachment, not via a default. */
export async function resolveRetainedForgeRemoteAuthority(
  db: AppDbOrTx,
  ref: RemoteRef,
  retained: ForgeFrozenAuthority,
): Promise<ForgeRemoteAuthority | null> {
  if (ref.accountId !== retained.accountId || ref.remoteId !== legacyOriginId(ref)) return null;
  const origin = consistentRepository(retained.repository, retained.provider);
  if (!origin) return null;
  const live = await prepareForgeRemoteAuthority(db, ref);
  if (
    !live ||
    live.provider !== retained.provider ||
    live.repository.id !== retained.repository.id ||
    live.repository.host !== retained.repository.host ||
    origin !== consistentRepository(live.repository, live.provider) ||
    !sameRepositoryUrl(retained.repository.url, live.repository.url, live.provider) ||
    !isDeepStrictEqual(live.config, retained.config)
  )
    return null;
  const { slot } = live.anchor;
  if (retained.config.via === "pat") {
    if (
      !slot ||
      retained.lifecycleRevision !== null ||
      retained.accessRevision !== null ||
      retained.secretId === null ||
      retained.secretUpdatedAt === null
    )
      return null;
    const mapped = await originalPatAuthority(
      db,
      {
        ...ref,
        provider: retained.provider,
        repoUrl: retained.repository.url,
        forgeRepoId: retained.repository.id,
        secretId: retained.secretId,
        secretUpdatedAt: retained.secretUpdatedAt,
      },
      slot,
    );
    if (mapped?.remoteId !== ref.remoteId || mapped.integrationId !== live.anchor.integrationId)
      return null;
  } else if (
    retained.lifecycleRevision !== live.anchor.lifecycleRevision ||
    retained.accessRevision !== live.anchor.accessRevision
  )
    return null;
  if (
    (slot?.secretId ?? null) !== retained.secretId ||
    (slot ? new Date(slot.updatedAt).toISOString() : null) !== retained.secretUpdatedAt
  )
    return null;
  return live;
}

/** Keep membership stable across setup, routing or publication. Call inside the account prefix. */
export async function lockForgeRemoteMember(
  tx: Tx,
  accountId: string,
  userId: string,
  admin = false,
): Promise<boolean> {
  assertAccountNotDeleting(await assertAccountDeletionAuthorityHeld(tx, accountId));
  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, userId)))
    .for("share");
  return !!member && (!admin || member.role === "owner" || member.role === "admin");
}
