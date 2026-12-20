import type { AppDb } from "@/server/db/client";
import { acquireRowLocks } from "./row-lock-busy";
import { isDeepStrictEqual } from "node:util";
import { holdsProjectWriteLock } from "@/server/engine/project-row-lock";
import { asc, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { accounts, projects } from "./schema";
import type { Tx } from "@/server/task-state/tx";
import {
  assertAccountDeletionAuthorityHeld,
  assertAccountDeletionAuthorityHeldSync,
  assertAccountNotDeleting,
  lockAccountNotDeleting,
} from "./account-deletion-authority";

/** Projects this transaction holds FOR SHARE or stronger, mapped to their account. */
const normalProjects = new WeakMap<Tx, Map<string, string>>();
type NormalProjectIdentity = Pick<typeof projects.$inferSelect, "id" | "accountId" | "slug">;
const normalProjectIdentities = new WeakMap<Tx, Map<string, NormalProjectIdentity>>();

export class NormalWorkPreparationChangedError extends Error {
  constructor() {
    super("Normal work preparation changed; retry");
    this.name = "NormalWorkPreparationChangedError";
  }
}
/**
 * Row lock of the normal-work project batch. A transaction that will write a
 * project row takes NO KEY UPDATE here: upgrading a held FOR SHARE later waits
 * on every other SHARE holder, and two such writers close a 40P01 cycle.
 */
export type NormalProjectRowLock = "share" | "no key update";

interface NormalProjectParticipants {
  tx: Tx;
  projectIds: ReadonlySet<string>;
  providerDepth: number;
  consumed: boolean;
  rechecks: (() => Promise<void>)[];
  providerOwners: Set<string>;
  projectLockMode: "wait" | "nowait";
  projectRowLock: NormalProjectRowLock;
}
const normalParticipants = new WeakMap<object, NormalProjectParticipants>();

/** Root-only, after authorized read-only discovery and all actually required Canvas prelocks. */
export async function prepareNormalWorkProjectParticipants(
  tx: Tx,
  projectIds: readonly string[],
  accountIds: readonly string[] = [],
  projectLockMode: "wait" | "nowait" = "wait",
  projectRowLock: NormalProjectRowLock = "share",
): Promise<void> {
  const ids = new Set(projectIds);
  const existing = normalParticipants.get(tx);
  if (existing) {
    if ([...ids].some((id) => !existing.projectIds.has(id)))
      throw new NormalWorkPreparationChangedError();
    if (projectLockMode === "nowait") existing.projectLockMode = "nowait";
    if (projectRowLock === "no key update" && existing.projectRowLock === "share") {
      if (existing.consumed) throw new Error("normal-work projects are already held FOR SHARE");
      existing.projectRowLock = projectRowLock;
    }
    return;
  }
  await lockNormalWorkAccounts(tx, { projectIds: [...ids], accountIds });
  normalParticipants.set(tx, {
    tx,
    projectIds: ids,
    providerDepth: 0,
    consumed: false,
    rechecks: [],
    providerOwners: new Set(),
    projectLockMode,
    projectRowLock,
  });
}

/** Register locked rediscovery while the root still owns preparation, not entity owners. */
export function recheckNormalWorkProjectParticipants(tx: Tx, recheck: () => Promise<void>): void {
  const participants = normalParticipants.get(tx);
  if (!participants || participants.consumed || participants.providerDepth > 0)
    throw new NormalWorkPreparationChangedError();
  participants.rechecks.push(recheck);
}

async function consumeNormalProjectParticipants(
  tx: Tx,
  participants: NormalProjectParticipants,
): Promise<void> {
  if (participants.consumed) return;
  await lockNormalWorkProjects(tx, [...participants.projectIds], participants.projectRowLock);
  for (const recheck of participants.rechecks) await recheck();
  participants.consumed = true;
}

/** Complete provider/member prefixes precede the single sorted project-owner batch. */
export async function withNormalWorkProviderPrefix<T>(
  tx: Tx,
  acquire: () => Promise<T>,
): Promise<T> {
  const participants = normalParticipants.get(tx);
  if (!participants || participants.consumed) return acquire();
  participants.providerDepth += 1;
  let value: T;
  try {
    value = await acquire();
  } finally {
    participants.providerDepth -= 1;
  }
  if (participants.providerDepth === 0) await consumeNormalProjectParticipants(tx, participants);
  return value;
}

/** Private TX preparation admits no additional provider owner after the project batch. */
export function recordNormalWorkProviderParticipant(tx: Tx, identity: string): void {
  const participants = normalParticipants.get(tx);
  if (!participants) return;
  if (participants.consumed) {
    if (!participants.providerOwners.has(identity)) throw new NormalWorkPreparationChangedError();
  } else {
    if (participants.providerDepth === 0) throw new NormalWorkPreparationChangedError();
    participants.providerOwners.add(identity);
  }
}

/**
 * A prepared normal prefix can discover a project inside provider acquisition without
 * taking its owner early. The complete prefix locks and rechecks it before returning.
 * With no preparation, the caller retains its ordinary locked-read semantics.
 */
export async function readNormalWorkProjectOwner<T>(
  tx: Tx | AppDb,
  projectId: string,
  read: (lock: boolean) => Promise<T>,
): Promise<T> {
  const participants = normalParticipants.get(tx);
  if (!participants) return read(true);
  if (!participants.projectIds.has(projectId)) throw new NormalWorkPreparationChangedError();
  if (participants.providerDepth === 0) {
    await consumeNormalProjectParticipants(participants.tx, participants);
    return read(true);
  }
  const discovered = await read(false);
  participants.rechecks.push(async () => {
    if (!isDeepStrictEqual(discovered, await read(false)))
      throw new NormalWorkPreparationChangedError();
  });
  return discovered;
}

export class ProjectDeletionStartedError extends Error {
  readonly code = "project_deletion_started";
  constructor() {
    super("Project is being deleted");
    this.name = "ProjectDeletionStartedError";
  }
}

/** Root-only: call after all Canvas prelocks, before provider/project/task owners. */
export async function lockNormalWorkAccounts(
  tx: Tx,
  input: Readonly<{ accountIds?: readonly string[]; projectIds?: readonly string[] }>,
): Promise<void> {
  const projectIds = [...new Set(input.projectIds ?? [])].sort();
  const owners = projectIds.length
    ? await tx
        .select({ accountId: projects.accountId })
        .from(projects)
        .where(inArray(projects.id, projectIds))
    : [];
  const accountIds = [
    ...new Set([...(input.accountIds ?? []), ...owners.map((row) => row.accountId)]),
  ].sort();
  for (const id of accountIds) await lockAccountNotDeleting(tx, id);
}

/** Provider authority precedes project ownership; the account prefix must already be held. */
export async function lockNormalWorkProjects(
  tx: Tx,
  projectIds: readonly string[],
  projectRowLock: NormalProjectRowLock = "share",
  options: Readonly<{ nonWaiting?: true; retainIdentity?: true }> = {},
): Promise<void> {
  const ids = [...new Set(projectIds)].sort();
  const participants = normalParticipants.get(tx);
  if (participants && !participants.consumed) {
    if (ids.some((id) => !participants.projectIds.has(id)))
      throw new NormalWorkPreparationChangedError();
    if (participants.providerDepth > 0) return;
  }
  if (!ids.length) return;
  // The account row is already held FOR SHARE by this transaction; its deletion
  // clock is read in the same statement that locks the projects.
  const query = tx
    .select({
      id: projects.id,
      accountId: projects.accountId,
      deletionStartedAt: projects.canvasDeletionStartedAt,
      flags: projects.flags,
      accountDeletionStartedAt: accounts.deletionStartedAt,
      ...(options.retainIdentity ? { slug: projects.slug } : {}),
    })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(inArray(projects.id, ids))
    .orderBy(asc(projects.id));
  const rows = options.nonWaiting
    ? await acquireRowLocks(tx, {
        site: "normal-work project rows",
        ids,
        lock: () => query.for(projectRowLock, { of: projects, skipLocked: true }),
        idOf: (row) => row.id,
        existing: async (missing, db) =>
          (
            await db
              .select({ id: projects.id })
              .from(projects)
              .innerJoin(accounts, eq(accounts.id, projects.accountId))
              .where(inArray(projects.id, missing))
          ).map((row) => row.id),
      })
    : await query.for(
        projectRowLock,
        participants?.projectLockMode === "nowait"
          ? { of: projects, noWait: true }
          : { of: projects },
      );
  if (rows.length !== ids.length) {
    if (participants) throw new NormalWorkPreparationChangedError();
    throw new Error("Project not found");
  }
  for (const project of rows) {
    assertAccountDeletionAuthorityHeldSync(tx, project.accountId);
    assertAccountNotDeleting({
      id: project.accountId,
      deletionStartedAt: project.accountDeletionStartedAt,
    });
    if (project.deletionStartedAt !== null || project.flags?.providerReportDeletionToken) {
      throw new ProjectDeletionStartedError();
    }
    const held = normalProjects.get(tx) ?? new Map<string, string>();
    held.set(project.id, project.accountId);
    normalProjects.set(tx, held);
    if (project.slug !== undefined) {
      const identities =
        normalProjectIdentities.get(tx) ?? new Map<string, NormalProjectIdentity>();
      identities.set(project.id, {
        id: project.id,
        accountId: project.accountId,
        slug: project.slug,
      });
      normalProjectIdentities.set(tx, identities);
    }
  }
}

/** This exact transaction holds the project FOR SHARE or stronger through `lockNormalWorkProjects`. */
export function isNormalWorkProjectAuthorityHeld(tx: Tx, projectId: string): boolean {
  return normalProjects.get(tx)?.has(projectId) ?? false;
}

/** The account of a project this exact transaction holds through `lockNormalWorkProjects`. */
export function normalWorkProjectAccount(tx: Tx, projectId: string): string | undefined {
  return normalProjects.get(tx)?.get(projectId);
}

/** Scope and slug retained by an exact project row lock, not repository evidence. */
export function normalWorkProjectIdentity(tx: Tx, projectId: string) {
  return normalProjectIdentities.get(tx)?.get(projectId);
}

/** Leaf constructors can recheck retained authority, never acquire an earlier project/account lock. */
export async function assertNormalWorkProjectAuthorityHeld(
  tx: Tx,
  projectId: string,
): Promise<void> {
  if (!normalProjects.get(tx)?.has(projectId))
    throw new Error("Normal project authority is not held");
  const [project] = await tx
    .select({
      accountId: projects.accountId,
      deletionStartedAt: projects.canvasDeletionStartedAt,
      flags: projects.flags,
    })
    .from(projects)
    .where(inArray(projects.id, [projectId]))
    .limit(1);
  if (!project) throw new Error("Project not found");
  assertAccountNotDeleting(await assertAccountDeletionAuthorityHeld(tx, project.accountId));
  if (project.deletionStartedAt !== null || project.flags?.providerReportDeletionToken)
    throw new ProjectDeletionStartedError();
}

/** Fresh deletion facts for a dispatch that already holds this exact account and project. */
export async function assertHeldNormalDispatchAuthority(
  tx: Tx,
  accountId: string,
  projectId: string,
  options: { terminalProjectWriteLock?: true } = {},
): Promise<boolean> {
  const projectWriteLock =
    options.terminalProjectWriteLock &&
    !normalParticipants.has(tx) &&
    holdsProjectWriteLock(tx, projectId);
  if (!projectWriteLock && normalWorkProjectAccount(tx, projectId) !== accountId) return false;
  assertAccountDeletionAuthorityHeldSync(tx, accountId);
  const [authority] = await tx
    .select({
      account: { id: accounts.id, deletionStartedAt: accounts.deletionStartedAt },
      project: {
        accountId: projects.accountId,
        deletionStartedAt: projects.canvasDeletionStartedAt,
        flags: projects.flags,
      },
    })
    .from(accounts)
    .leftJoin(projects, eq(projects.id, projectId))
    .where(eq(accounts.id, accountId))
    .limit(1);
  if (!authority) throw new Error("Account not found");
  assertAccountNotDeleting(authority.account);
  if (!authority.project) throw new Error("Project not found");
  if (authority.project.accountId !== accountId) return false;
  if (
    authority.project.deletionStartedAt !== null ||
    authority.project.flags?.providerReportDeletionToken
  )
    throw new ProjectDeletionStartedError();
  if (projectWriteLock) {
    const held = normalProjects.get(tx) ?? new Map<string, string>();
    held.set(projectId, accountId);
    normalProjects.set(tx, held);
  }
  return true;
}

/** Ordinary task-only roots have no subsequent provider or Canvas prefix. */
export async function lockNormalTaskCreation(
  tx: Tx,
  projectId: string,
  options: Readonly<{ projectRowLock?: NormalProjectRowLock; nonWaiting?: true }> = {},
): Promise<void> {
  await lockNormalWorkAccounts(tx, { projectIds: [projectId] });
  await lockNormalWorkProjects(tx, [projectId], options.projectRowLock, options);
}

/** One normal-access predicate for retained projects and accounts undergoing deletion. */
export function projectAccessSql(projectId: SQLWrapper | string): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM projects AS access_project
    JOIN accounts AS access_account ON access_account.id = access_project.account_id
    WHERE access_project.id = ${projectId}
      AND access_project.canvas_deletion_started_at IS NULL
      AND access_account.deletion_started_at IS NULL
  )`;
}
