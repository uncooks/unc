import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { CandidateSnapshot } from "@/server/db/json-types";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { integrationReceipts, projectLoops, projectSubscriptions, tasks } from "@/server/db/schema";
import { lockRemoteCoverage } from "@/server/git/remote-connection";
import { repositoryCoordinates } from "@/server/git/repo-url";
import type { Tx } from "@/server/task-state/tx";
import type { AuthorityCheck, InboxDelivery, InboxOccurrence } from "../routing/registry";
import { RoutingRefusal, RoutingRetry } from "../routing/settlement-errors";
import { forgeRoutingEvidenceSchema, type ForgeRoutingEvidence } from "./remote-ingress-contracts";
import { readHistoricalForgeRoutingWinner } from "./remote-ingress";
import {
  forgeConnectionKey,
  forgeRemoteSubscriptionConfigSchema,
  type ForgeRemoteAuthority,
} from "./contracts";
import {
  forgeRemoteRef,
  lockForgeRemoteTargets,
  matchesForgeRemoteSubscription,
  revalidateForgeRemoteAuthority,
} from "./remote-authority";
import {
  forgeRoutingRepositoryKey,
  lockForgeCanonicalRouting,
  readForgeCanonicalOwner,
} from "./remote-routing-owner";

export function remoteRoutingEvidence(inbox: Pick<InboxOccurrence, "accessTarget">) {
  return forgeRoutingEvidenceSchema.safeParse(inbox.accessTarget.frozen).data;
}

/** Logical subject ownership is repository-scoped for staged inbound Forge only. */
export function routingSubjectNamespace(
  inbox: Pick<InboxOccurrence, "connectionKey"> & Partial<Pick<InboxOccurrence, "accessTarget">>,
) {
  const evidence =
    inbox.accessTarget && remoteRoutingEvidence({ accessTarget: inbox.accessTarget });
  return evidence ? forgeRoutingRepositoryKey(evidence.authority) : inbox.connectionKey;
}

export function frozenForgeDestination(evidence: ForgeRoutingEvidence, projectId: string) {
  return evidence.routing.destinations.find((candidate) => {
    const { authority } = evidence;
    return (
      candidate.accountId === authority.accountId &&
      candidate.anchor.projectId === projectId &&
      candidate.provider === authority.provider &&
      candidate.repository.id === authority.repository.id &&
      repositoryCoordinates(candidate.repository.url).origin ===
        repositoryCoordinates(authority.repository.url).origin
    );
  });
}

const lockedAccounts = new WeakMap<Tx, Set<string>>();

/** Root prefix for staged attempts. No I/O while normal work owner locks are held. */
export async function lockRemoteRouting(tx: Tx, inbox: InboxOccurrence) {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence) return;
  const { authority, routing } = evidence;
  if (authority.accountId !== inbox.accountId || authority.provider !== inbox.provider)
    throw new RoutingRefusal("destination_access_revoked");
  const accounts = lockedAccounts.get(tx) ?? new Set<string>();
  if (!accounts.has(authority.accountId)) {
    await lockRemoteCoverage(tx, authority.accountId);
    accounts.add(authority.accountId);
    lockedAccounts.set(tx, accounts);
  }
  await lockForgeCanonicalRouting(tx, authority, {
    conversationKey: inbox.conversationKey,
    subjectKey: inbox.subjectKey,
    semanticId: routing.semanticId,
  });
}

/** The selected owner/create destination is distinct from the original sender authority. */
export async function frozenForgeReadAuthority(tx: Tx, evidence: ForgeRoutingEvidence) {
  if (evidence.routing.ownerRefusal) throw new RoutingRefusal(evidence.routing.ownerRefusal);
  const projectId = evidence.routing.owner?.projectId ?? evidence.routing.createProjectId;
  const destination = projectId && frozenForgeDestination(evidence, projectId);
  if (!destination) throw new RoutingRefusal("destination_access_revoked");
  const checked = await checkFrozenForgeDestination(tx, evidence, {
    projectId: destination.anchor.projectId,
  });
  if ("refused" in checked) throw new RoutingRefusal(checked.refused);
  return destination;
}

export async function checkFrozenForgeDestination(
  tx: Tx,
  evidence: ForgeRoutingEvidence,
  { projectId, subscriptionId }: { projectId: string; subscriptionId?: string },
  lock = false,
): Promise<AuthorityCheck> {
  const destination = frozenForgeDestination(evidence, projectId);
  if (!destination) return { refused: "destination_access_revoked" };
  if (lock) {
    try {
      await lockForgeRemoteTargets(tx, [
        forgeRemoteRef(evidence.authority),
        forgeRemoteRef(destination),
      ]);
    } catch (error) {
      if (!(error instanceof CoverageChangedError)) throw error;
      return { refused: "destination_access_revoked" };
    }
  }
  if (
    !(await revalidateForgeRemoteAuthority(tx, evidence.authority, { activation: "epoch" })) ||
    !(await revalidateForgeRemoteAuthority(tx, destination, { activation: "enabled" }))
  )
    return { refused: "forge_automation_not_configured" };
  if (subscriptionId) {
    const statement = tx
      .select()
      .from(projectSubscriptions)
      .where(eq(projectSubscriptions.id, subscriptionId));
    const [subscription] = await (lock ? statement.for("share") : statement);
    const config = forgeRemoteSubscriptionConfigSchema.safeParse(subscription?.authorityConfig);
    if (
      !subscription ||
      subscription.accountId !== destination.accountId ||
      subscription.projectId !== projectId ||
      subscription.provider !== destination.provider ||
      subscription.connectionKey !== forgeConnectionKey(destination.provider, destination.config) ||
      !config.success ||
      !matchesForgeRemoteSubscription(destination, config.data)
    )
      return { refused: "destination_access_revoked" };
  }
  return { ok: true as const };
}

export function matchesFrozenForgeCandidate(inbox: InboxOccurrence, candidate: CandidateSnapshot) {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence) return true;
  return evidence.routing.candidates.some(
    (saved) =>
      saved.subscriptionId === candidate.subscriptionId &&
      saved.projectId === candidate.projectId &&
      saved.loopId === candidate.loopId &&
      saved.revisionId === candidate.revisionId &&
      saved.action === candidate.action &&
      saved.priority === candidate.priority &&
      saved.enabled === candidate.enabled,
  );
}

/** A published candidate retains its revision, but cannot retain a revoked route binding. */
export async function checkFrozenForgeCandidateRoute(
  tx: Tx,
  inbox: InboxOccurrence,
  candidate: CandidateSnapshot,
  lock = false,
): Promise<AuthorityCheck> {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence) return { ok: true };
  const exact = evidence.routing.candidates.find(
    (saved) =>
      saved.subscriptionId === candidate.subscriptionId &&
      saved.revisionId === candidate.revisionId,
  );
  const destination = frozenForgeDestination(evidence, candidate.projectId);
  if (!exact?.enabled || !destination || !matchesFrozenForgeCandidate(inbox, candidate))
    return { refused: "destination_access_revoked" };
  const query = tx
    .select({ subscription: projectSubscriptions, loop: projectLoops })
    .from(projectSubscriptions)
    .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
    .where(eq(projectSubscriptions.id, candidate.subscriptionId));
  const [binding] = await (lock
    ? query.for("share", { of: [projectLoops, projectSubscriptions], noWait: true })
    : query);
  if (!binding) return { refused: "destination_access_revoked" };
  const { subscription, loop } = binding;
  const config = forgeRemoteSubscriptionConfigSchema.safeParse(subscription.authorityConfig);
  if (
    !subscription.enabled ||
    !loop.enabled ||
    loop.deletedAt ||
    loop.id !== candidate.loopId ||
    loop.projectId !== candidate.projectId ||
    loop.action !== candidate.action ||
    subscription.accountId !== inbox.accountId ||
    subscription.projectId !== candidate.projectId ||
    subscription.provider !== inbox.provider ||
    subscription.authorityKind !== inbox.accessTarget.kind ||
    subscription.connectionKey !== inbox.connectionKey ||
    !subscription.eventTypes.includes(inbox.eventType) ||
    (exact.routingKey !== undefined && exact.routingKey !== subscription.routingKey) ||
    (subscription.routingKey !== null &&
      !inbox.routingKeys.some(({ key }) => key === subscription.routingKey)) ||
    !config.success ||
    !matchesForgeRemoteSubscription(destination, config.data)
  )
    return { refused: "destination_access_revoked" };
  return { ok: true };
}

export async function readFrozenForgeOwner(tx: Tx, inbox: InboxOccurrence) {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence) return null;
  const { authority, routing } = evidence;
  const current = await readForgeCanonicalOwner(tx, authority, inbox);
  if (current && "refused" in current) return current;
  if (routing.ownerRefusal) return { refused: routing.ownerRefusal };
  const expected = routing.owner?.taskId;
  if (expected && current?.taskId && expected !== current.taskId)
    return { refused: "owner_changed" };
  const taskId = expected ?? current?.taskId;
  if (!taskId) return null;
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  const destination = task && frozenForgeDestination(evidence, task.projectId);
  if (
    !task ||
    !destination ||
    (routing.owner &&
      (routing.owner.projectId !== task.projectId ||
        routing.owner.remoteId !== destination.anchor.remoteId)) ||
    !forgeTaskPinMatches(task, destination)
  )
    return { refused: "owner_unauthorized" };
  return { taskId, task };
}

export function forgeTaskPinMatches(
  task: Pick<typeof tasks.$inferSelect, "projectId" | "remoteId" | "deliveryCode" | "codeTarget">,
  authority: ForgeRemoteAuthority,
) {
  if (task.projectId !== authority.anchor.projectId) return false;
  return task.deliveryCode === "required" || task.codeTarget || task.remoteId
    ? task.remoteId === authority.anchor.remoteId
    : true;
}

interface RoutingWinner {
  evidence: ForgeRoutingEvidence;
  hash: string;
}
const reservation = new WeakMap<Tx, Map<string, RoutingWinner>>();
const semanticAliasSchema = z.strictObject({
  version: z.literal(1),
  receiptId: z.uuid(),
  projectId: z.string().min(1),
  remoteId: z.string().min(1),
});

export class ForgeSemanticDuplicate extends Error {
  constructor() {
    super("forge_semantic_duplicate");
  }
}

function semanticKey(evidence: ForgeRoutingEvidence) {
  return {
    accountId: evidence.authority.accountId,
    provider: evidence.authority.provider,
    connectionKey: forgeRoutingRepositoryKey(evidence.authority),
    occurrenceId: evidence.routing.semanticId,
  };
}

/** Merely observes the current winner; no unsuccessful attempt claims an alias. */
export async function prepareForgeRoutingWinner(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
) {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence) return;
  await lockRemoteRouting(tx, inbox);
  const key = semanticKey(evidence);
  const [winner] = await tx
    .select()
    .from(integrationReceipts)
    .where(
      and(
        eq(integrationReceipts.accountId, key.accountId),
        eq(integrationReceipts.provider, key.provider),
        eq(integrationReceipts.connectionKey, key.connectionKey),
        eq(integrationReceipts.occurrenceId, key.occurrenceId),
      ),
    );
  if (winner) {
    if (
      !semanticAliasSchema.safeParse(winner.actionResult).success ||
      winner.payloadHash !== inbox.payloadHash
    )
      throw new RoutingRefusal("forge_occurrence_conflict");
    throw new ForgeSemanticDuplicate();
  }
  if (await readHistoricalForgeRoutingWinner(tx, evidence, inbox.payloadHash))
    throw new ForgeSemanticDuplicate();
  const winners = reservation.get(tx) ?? new Map<string, RoutingWinner>();
  winners.set(delivery.id, { evidence, hash: inbox.payloadHash });
  reservation.set(tx, winners);
}

/** Same transaction as the first successful creation or accepted owner continuation. */
export async function commitForgeRoutingWinner(
  tx: Tx,
  delivery: InboxDelivery,
  taskId: string,
  projectId: string,
) {
  const winner = reservation.get(tx)?.get(delivery.id);
  if (!winner) return;
  const destination = frozenForgeDestination(winner.evidence, projectId);
  if (!destination || !delivery.receiptId) throw new RoutingRetry("owner_changed");
  await tx.insert(integrationReceipts).values({
    ...semanticKey(winner.evidence),
    payloadHash: winner.hash,
    ownerTaskId: taskId,
    taskId,
    decision: "deduped",
    actionResult: {
      version: 1,
      receiptId: delivery.receiptId,
      projectId,
      remoteId: destination.anchor.remoteId,
    },
  });
}
