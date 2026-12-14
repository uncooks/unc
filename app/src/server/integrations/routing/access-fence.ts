import { RoutingRefusal, RoutingRetry } from "./settlement";
import {
  assertAccountDeletionAuthorityHeld,
  lockAccountDeletionAuthority,
} from "@/server/db/account-deletion-authority";
import {
  lockNormalWorkProjects,
  ProjectDeletionStartedError,
  withNormalWorkProviderPrefix,
  NormalWorkPreparationChangedError,
  recordNormalWorkProviderParticipant,
} from "@/server/db/normal-work-authority";
import type { Tx } from "@/server/task-state/tx";
import {
  getAuthorityKind,
  type DestinationAccessContext,
  type DestinationAuthorityCheck,
  type AuthorityFenceIdentity,
  type InboxOccurrence,
  type RoutingTask,
} from "./registry";

/** Root-owned, purpose-neutral prefix: refusals and historical settlement may still commit. */
export async function lockRoutingAccountPrefix(
  tx: Tx,
  accountIds: readonly string[],
): Promise<void> {
  for (const accountId of [...new Set(accountIds)].sort())
    await lockAccountDeletionAuthority(tx, accountId);
}

export async function checkAuthorityTaskReuse(
  tx: Tx,
  inbox: InboxOccurrence,
  task: Pick<RoutingTask, "id" | "projectId">,
) {
  return (
    getAuthorityKind(inbox.accessTarget.kind).checkTaskReuse?.(tx, {
      accessTarget: inbox.accessTarget,
      accountId: inbox.accountId,
      task,
    }) ?? { ok: true as const }
  );
}

/** Call before any destination task lock; the kind owns its entire authority chain. */
const destinationFences = new WeakMap<Tx, Set<string>>();

export function assertDestinationAccess(tx: Tx, projectId: string): void {
  if (!destinationFences.get(tx)?.has(projectId))
    throw new Error("Attachment linking requires a destination access fence");
}

export async function lockDestinationAccess(
  tx: Tx,
  input: DestinationAccessContext,
): Promise<DestinationAuthorityCheck> {
  const account = await assertAccountDeletionAuthorityHeld(tx, input.inbox.accountId);
  if (account.deletionStartedAt !== null) return { refused: "account_is_being_deleted" };
  const target = input.inbox.accessTarget;
  const result = await getAuthorityKind(target.kind).lockForDestination(tx, {
    accountId: input.inbox.accountId,
    frozen: target.frozen,
    projectId: input.projectId,
    stage: input.stage,
    subscriptionId: input.subscriptionId,
  });
  if (!("refused" in result)) {
    try {
      await lockNormalWorkProjects(tx, [input.projectId]);
    } catch (error) {
      if (error instanceof ProjectDeletionStartedError)
        return { refused: "project_is_being_deleted" };
      throw error;
    }
    const projects = destinationFences.get(tx) ?? new Set<string>();
    projects.add(input.projectId);
    destinationFences.set(tx, projects);
  }
  return result;
}

export interface RoutingAuthorityFence {
  identity: AuthorityFenceIdentity;
  acquire(tx: Tx): Promise<void>;
  leading?: true;
}

export function authorityFenceSortKey(identity: AuthorityFenceIdentity): string {
  return JSON.stringify([identity.authorityKind, identity.lockOwner, identity.projectId]);
}

/** Acquire source and channel authority chains together, before delivery, key or task locks. */
export async function lockRoutingAuthorityFences(
  tx: Tx,
  fences: readonly RoutingAuthorityFence[],
): Promise<void> {
  const ordered = [...fences].sort((left, right) => {
    if (left.leading !== right.leading) return left.leading ? -1 : 1;
    const a = authorityFenceSortKey(left.identity);
    const b = authorityFenceSortKey(right.identity);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  await withRoutingAuthorityPrefix(tx, async () => {
    for (const fence of ordered) {
      recordNormalWorkProviderParticipant(tx, authorityFenceSortKey(fence.identity));
      await fence.acquire(tx);
    }
  });
}

/** Root-owned batching also maps participant drift and logical clocks to durable routing outcomes. */
export async function withRoutingAuthorityPrefix<T>(tx: Tx, acquire: () => Promise<T>): Promise<T> {
  try {
    return await withNormalWorkProviderPrefix(tx, acquire);
  } catch (error) {
    if (error instanceof NormalWorkPreparationChangedError)
      throw new RoutingRetry("normal_project_participants_changed");
    if (error instanceof ProjectDeletionStartedError)
      throw new RoutingRefusal("project_is_being_deleted");
    throw error;
  }
}

export function destinationAuthorityIdentity(
  input: DestinationAccessContext,
): AuthorityFenceIdentity {
  const target = input.inbox.accessTarget;
  const kind = getAuthorityKind(target.kind);
  const identity =
    kind.fenceIdentity?.({ connection: input.inbox, frozen: target.frozen }) ??
    JSON.stringify([input.inbox.accountId, input.inbox.provider, input.inbox.connectionKey]);
  return { authorityKind: target.kind, lockOwner: identity, projectId: input.projectId };
}

export function destinationFenceSortKey(input: DestinationAccessContext): string {
  return authorityFenceSortKey(destinationAuthorityIdentity(input));
}
