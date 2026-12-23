import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { CandidateSnapshot } from "@/server/db/json-types";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  projectLoops,
  projectSubscriptions,
  tasks,
} from "@/server/db/schema";
import { retainAccessRevision, lockProjectCoverage } from "@/server/git/remote-connection";
import { repositoryCoordinates } from "@/server/git/repo-url";
import type { Tx } from "@/server/task-state/tx";
import type { AuthorityCheck, InboxDelivery, InboxOccurrence } from "../routing/registry";
import { resolveCodeOwnership } from "../routing/code-ownership";
import { forgeHeadOwnerLookup } from "./remote-head-owner";
import { RoutingRefusal, RoutingRetry } from "../routing/settlement-errors";
import { forgeRoutingEvidenceSchema, type ForgeRoutingEvidence } from "./remote-ingress-contracts";
import { forgeSemanticContentHash } from "./semantic-content";
import {
  forgeConnectionKey,
  forgeConversationKey,
  forgePayloadSchema,
  type ForgePushOwnerProof,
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

/** Push learns its conversation from the repository-bound PR read, not from caller input. */
export function forgeRoutingConversation(inbox: InboxOccurrence, authority: ForgeRemoteAuthority) {
  if (inbox.conversationKey) return inbox.conversationKey;
  const payload = forgePayloadSchema.safeParse(inbox.payload).data;
  const pr =
    payload?.kind === "push" && payload.livePullRequestHead?.owner
      ? payload.discoveredPullRequest
      : null;
  return pr ? forgeConversationKey(authority.repository, { kind: "pr", number: pr.number }) : null;
}

/** Root prefix for staged attempts. No I/O while normal work owner locks are held. */
export async function lockRemoteRouting(
  tx: Tx,
  inbox: InboxOccurrence,
  options: { nonWaiting?: true } = {},
) {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence) return true;
  const { authority, routing } = evidence;
  if (authority.accountId !== inbox.accountId || authority.provider !== inbox.provider)
    throw new RoutingRefusal("destination_access_revoked");
  await lockProjectCoverage(tx, authority.accountId, [authority.anchor.projectId], options);
  return lockForgeCanonicalRouting(
    tx,
    authority,
    {
      conversationKey: forgeRoutingConversation(inbox, authority),
      subjectKey: inbox.subjectKey,
      semanticId: routing.semanticId,
    },
    options,
  );
}

/** The selected owner/create destination is distinct from the original sender authority. */
export async function frozenForgeReadAuthority(
  tx: Tx,
  evidence: ForgeRoutingEvidence,
  headOwner?: ForgePushOwnerProof | null,
) {
  if (evidence.routing.ownerRefusal) throw new RoutingRefusal(evidence.routing.ownerRefusal);
  const projectId =
    headOwner?.projectId ?? evidence.routing.owner?.projectId ?? evidence.routing.createProjectId;
  const destination = projectId && frozenForgeDestination(evidence, projectId);
  if (!destination || (headOwner && headOwner.remoteId !== destination.anchor.remoteId))
    throw new RoutingRefusal("destination_access_revoked");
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
  lock: boolean | "project" = false,
): Promise<AuthorityCheck> {
  const destination = frozenForgeDestination(evidence, projectId);
  if (!destination) return { refused: "destination_access_revoked" };
  if (lock) {
    try {
      await lockForgeRemoteTargets(
        tx,
        [forgeRemoteRef(evidence.authority), forgeRemoteRef(destination)],
        { projectOnly: lock === "project" },
      );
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
  if (lock) {
    retainAccessRevision(tx, evidence.authority.anchor);
    retainAccessRevision(tx, destination.anchor);
  }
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
    (evidence.routing.tagProof !== undefined && loop.currentRevisionId !== candidate.revisionId) ||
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

export async function readFrozenForgeOwner(
  tx: Tx,
  inbox: InboxOccurrence,
  {
    requirePreparedHead = false,
    forCreate = false,
  }: { requirePreparedHead?: boolean; forCreate?: boolean } = {},
) {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence) return null;
  const { authority, routing } = evidence;
  const current = await readForgeCanonicalOwner(tx, authority, {
    conversationKey: forgeRoutingConversation(inbox, authority),
    subjectKey: inbox.subjectKey,
  });
  if (current && "refused" in current) return current;
  if (routing.ownerRefusal) return { refused: routing.ownerRefusal };
  const payload = forgePayloadSchema.safeParse(inbox.payload).data;
  const live =
    payload?.kind === "pr" || payload?.kind === "push" ? payload.livePullRequestHead : undefined;
  const expected = routing.owner?.taskId ?? live?.owner?.taskId;
  if (
    (expected && current?.taskId && expected !== current.taskId) ||
    (live?.owner && live.owner.taskId !== (routing.owner?.taskId ?? current?.taskId))
  )
    return { refused: "owner_changed" };
  const taskId = expected ?? current?.taskId;
  const lookup = payload && forgeHeadOwnerLookup(authority, payload, inbox.eventType);
  if (!taskId) {
    if (lookup && live) {
      const owner = await resolveCodeOwnership(tx, { ...lookup, livePullRequestHead: live });
      if (owner.kind !== "none")
        return { refused: owner.kind === "owner" ? "owner_changed" : owner.reason };
    }
    return null;
  }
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
  if (lookup && (requirePreparedHead || live)) {
    const proof = live?.owner;
    if (
      !proof ||
      proof.taskId !== task.id ||
      proof.projectId !== task.projectId ||
      proof.remoteId !== destination.anchor.remoteId ||
      (routing.owner &&
        (proof.pushId !== routing.owner.pushId ||
          proof.codeTargetEpoch !== routing.owner.codeTargetEpoch))
    )
      return { refused: "stale_head" };
    const ownership = await resolveCodeOwnership(tx, {
      ...lookup,
      livePullRequestHead: live,
      expectedPushOwner: proof,
    });
    if (ownership.kind !== "owner")
      return { refused: ownership.kind === "none" ? "owner_changed" : ownership.reason };
    if (ownership.taskId !== task.id) return { refused: "owner_changed" };
  }
  // An admitted and verified head may compete through its follow-up loop.
  // A canonical conversation, late owner, or changed head still fences create.
  if (
    forCreate &&
    !current &&
    inbox.eventClass === "fresh" &&
    payload?.kind === "pr" &&
    routing.owner?.headPending &&
    routing.createProjectId === task.projectId &&
    live?.owner &&
    lookup
  )
    return null;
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
  version: 1 | 2;
}
const reservation = new WeakMap<Tx, Map<string, RoutingWinner>>();
const semanticAliasSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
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

async function readRetainedAliasContent(
  tx: Tx,
  winner: typeof integrationReceipts.$inferSelect,
  alias: z.infer<typeof semanticAliasSchema>,
) {
  const [original] = await tx
    .select({
      actor: integrationInbox.actor,
      eventType: integrationInbox.eventType,
      payload: integrationInbox.payload,
      frozen: integrationInbox.accessTarget,
    })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInboxDeliveries.inboxId, integrationInbox.id))
    .where(
      and(
        eq(integrationInboxDeliveries.receiptId, alias.receiptId),
        eq(integrationInboxDeliveries.status, "settled"),
        eq(integrationInboxDeliveries.destinationProjectId, alias.projectId),
        eq(integrationInboxDeliveries.taskId, winner.taskId ?? ""),
        eq(integrationInbox.accountId, winner.accountId),
        eq(integrationInbox.provider, winner.provider),
        eq(integrationInbox.payloadHash, winner.payloadHash),
      ),
    );
  if (!original) return undefined;
  const evidence = forgeRoutingEvidenceSchema.safeParse(original.frozen.frozen);
  if (
    !evidence.success ||
    forgeRoutingRepositoryKey(evidence.data.authority) !== winner.connectionKey ||
    evidence.data.routing.semanticId !== winner.occurrenceId ||
    frozenForgeDestination(evidence.data, alias.projectId)?.anchor.remoteId !== alias.remoteId
  )
    return undefined;
  return evidence.data.routing.semanticHash ?? forgeSemanticContentHash(original);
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
  const semanticHash = evidence.routing.semanticHash ?? forgeSemanticContentHash(inbox);
  if (winner) {
    const alias = semanticAliasSchema.safeParse(winner.actionResult).data;
    const matches =
      alias?.version === 2
        ? semanticHash !== undefined && winner.payloadHash === semanticHash
        : alias?.version === 1 &&
          (winner.payloadHash === inbox.payloadHash ||
            (semanticHash !== undefined &&
              semanticHash === (await readRetainedAliasContent(tx, winner, alias))));
    if (!matches) throw new RoutingRefusal("forge_occurrence_conflict");
    throw new ForgeSemanticDuplicate();
  }
  const winners = reservation.get(tx) ?? new Map<string, RoutingWinner>();
  winners.set(delivery.id, {
    evidence,
    hash: semanticHash ?? inbox.payloadHash,
    version: semanticHash === undefined ? 1 : 2,
  });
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
      version: winner.version,
      receiptId: delivery.receiptId,
      projectId,
      remoteId: destination.anchor.remoteId,
    },
  });
}
