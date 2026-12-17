import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { replayable } from "../forge/prompt-expiry";
import { resolveForgeIdentity } from "../forge/sender";
import { forgeFrozenAuthoritySchema, type ForgeRemoteAuthority } from "../forge/contracts";
import { forgeRoutingEvidenceSchema } from "../forge/remote-ingress-contracts";
import { isDeepStrictEqual } from "node:util";
import {
  checkFrozenForgeDestination,
  frozenForgeDestination,
  remoteRoutingEvidence,
  routingSubjectNamespace,
} from "../forge/remote-routing";
import {
  readForgeRoutingSubject,
  sameForgeRoutingRepository,
  verifyRetainedForgeRoutingOrigin,
} from "../forge/remote-routing-owner";
import { RoutingRefusal } from "./settlement-errors";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationSubjects,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { isHeldRoute } from "../forge/held-route";
import type { InboxDelivery, InboxOccurrence, NormalizedOccurrence } from "./registry";

type Mutation = Pick<
  NormalizedOccurrence,
  "accountId" | "provider" | "connectionKey" | "eventClass"
> & {
  subjectKey?: string | null;
  accessTarget?: import("./registry").InboxOccurrence["accessTarget"];
};

export async function readForgeMutationOrigin(
  tx: Tx,
  inbox: Pick<Mutation, "eventClass" | "subjectKey">,
  authority: ForgeRemoteAuthority,
  preferredProjectId?: string | null,
  eligiblePending?: ReadonlySet<string>,
): Promise<string | { refused: string } | null> {
  if (inbox.eventClass !== "input_mutation" || !inbox.subjectKey) return null;
  const resolved = await readForgeRoutingSubject(tx, authority, inbox.subjectKey);
  if (resolved && "refused" in resolved) return resolved;
  const subject = resolved?.subject;
  // Staged work cannot mutate scalar identity/chooser holds or passive channel context.
  if (resolved?.legacy && (!subject?.taskId || subject.winningContent?.channelContext))
    return { refused: "subject_origin_not_settled" };
  if (subject?.taskId) {
    const [owner] = await tx
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, subject.taskId));
    return owner?.projectId ?? { refused: "owner_changed" };
  }
  const rows = await tx
    .select({
      accessTarget: integrationInbox.accessTarget,
      connectionKey: integrationInbox.connectionKey,
      selected: integrationInboxDeliveries.createProjectId,
      destination: integrationInboxDeliveries.destinationProjectId,
      status: integrationInboxDeliveries.status,
    })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.accountId, authority.accountId),
        eq(integrationInbox.provider, authority.provider),
        eq(integrationInbox.subjectKey, inbox.subjectKey),
        inArray(integrationInbox.eventClass, ["fresh", "state_fact"]),
      ),
    );
  const selected = new Set<string>();
  for (const row of rows) {
    const projectId = row.destination ?? row.selected;
    if (!projectId) continue;
    const prior = forgeRoutingEvidenceSchema.safeParse(row.accessTarget.frozen);
    if (prior.success) {
      if (
        eligiblePending?.has(projectId) &&
        row.status !== "settled" &&
        sameForgeRoutingRepository(prior.data.authority, authority) &&
        !("refused" in (await checkFrozenForgeDestination(tx, prior.data, { projectId })))
      )
        selected.add(projectId);
      continue;
    }
    const legacy = forgeFrozenAuthoritySchema.safeParse(row.accessTarget.frozen);
    if (legacy.success && sameForgeRoutingRepository(legacy.data, authority)) {
      return {
        refused: (await verifyRetainedForgeRoutingOrigin(tx, authority, { ...row, projectId }))
          ? "subject_origin_not_settled"
          : "subject_origin_unverified",
      };
    }
  }
  if (selected.size <= 1) return [...selected][0] ?? null;
  return preferredProjectId && selected.has(preferredProjectId)
    ? preferredProjectId
    : { refused: "ambiguous_owner" };
}

function scalarStagingProject(subject?: typeof integrationSubjects.$inferSelect) {
  const marker = subject?.winningContent?.stagingAuthority;
  return marker &&
    typeof marker === "object" &&
    !Array.isArray(marker) &&
    typeof marker.projectId === "string"
    ? marker.projectId
    : null;
}

/** A mutation's prose cannot re-designate an already selected subject. */
export async function readMutationOrigin(tx: Tx, inbox: Mutation): Promise<string | null> {
  if (inbox.eventClass !== "input_mutation" || !inbox.subjectKey) return null;
  const remote = forgeRoutingEvidenceSchema.safeParse(inbox.accessTarget?.frozen);
  if (remote.success) {
    const origin = await readForgeMutationOrigin(tx, inbox, remote.data.authority);
    if (origin && typeof origin !== "string") throw new RoutingRefusal(origin.refused);
    return origin;
  }
  const [subject] = await tx
    .select()
    .from(integrationSubjects)
    .where(
      and(
        eq(integrationSubjects.accountId, inbox.accountId),
        eq(integrationSubjects.provider, inbox.provider),
        eq(integrationSubjects.connectionKey, inbox.connectionKey),
        eq(integrationSubjects.subjectKey, inbox.subjectKey),
      ),
    );
  if (subject?.taskId) {
    const [owner] = await tx
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, subject.taskId));
    return owner?.projectId ?? null;
  }
  if (subject?.canonicalDeliveryId) {
    const [original] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, subject.canonicalDeliveryId));
    const selected = original?.destinationProjectId ?? original?.createProjectId;
    if (selected) return selected;
  }
  // Admission selects a destination before a worker reserves the canonical subject.
  const [admittedOriginal] = await tx
    .select({
      destination: integrationInboxDeliveries.destinationProjectId,
      selected: integrationInboxDeliveries.createProjectId,
    })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.accountId, inbox.accountId),
        eq(integrationInbox.provider, inbox.provider),
        eq(integrationInbox.connectionKey, inbox.connectionKey),
        eq(integrationInbox.subjectKey, inbox.subjectKey),
        inArray(integrationInbox.eventClass, ["fresh", "state_fact"]),
        or(
          isNotNull(integrationInboxDeliveries.destinationProjectId),
          isNotNull(integrationInboxDeliveries.createProjectId),
        ),
      ),
    )
    .orderBy(asc(integrationInboxDeliveries.admittedAt), asc(integrationInboxDeliveries.id))
    .limit(1);
  const selected = admittedOriginal?.destination ?? admittedOriginal?.selected;
  if (selected) return selected;
  return scalarStagingProject(subject);
}

export function semanticOriginal(i: InboxOccurrence) {
  const e = remoteRoutingEvidence(i);
  if (!e?.routing.semanticHash) return null;
  return {
    repository: routingSubjectNamespace(i),
    sender: i.actor.providerUserId,
    subject: i.subjectKey,
    semanticId: e.routing.semanticId,
    semanticHash: e.routing.semanticHash,
  };
}

/** Equivalence before canonical election needs a single frozen destination.
 * After election, repository semantic dedupe is independent of changes to the default. */
function pendingGroup(i: InboxOccurrence) {
  const e = remoteRoutingEvidence(i);
  const proof = semanticOriginal(i);
  if (!e || !proof) return null;
  const projectId = e.routing.owner?.projectId ?? e.routing.createProjectId;
  const destination = projectId && frozenForgeDestination(e, projectId);
  return {
    account: i.accountId,
    connection: i.connectionKey,
    conversation: i.conversationKey,
    revision: i.subjectRevision,
    destination: destination
      ? {
          projectId: destination.anchor.projectId,
          remoteId: destination.anchor.remoteId,
          activation: destination.activationEpoch,
        }
      : null,
    ...proof,
  };
}

export async function verifiedPendingCopies(tx: Tx, source: InboxOccurrence, lock: boolean) {
  const proof = semanticOriginal(source);
  if (!proof || !source.subjectKey) return [];
  const query = tx
    .select({ d: integrationInboxDeliveries, i: integrationInbox })
    .from(integrationInbox)
    .innerJoin(
      integrationInboxDeliveries,
      eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
    )
    .where(
      and(
        eq(integrationInbox.accountId, source.accountId),
        eq(integrationInbox.provider, source.provider),
        eq(integrationInbox.subjectKey, source.subjectKey),
        eq(integrationInbox.eventClass, source.eventClass),
        isNull(integrationInboxDeliveries.taskId),
        isNull(integrationInboxDeliveries.settledAt),
      ),
    )
    .orderBy(asc(integrationInboxDeliveries.id));
  const rows = await (lock ? query.for("update", { of: integrationInboxDeliveries }) : query);
  return rows.filter(({ i }) => isDeepStrictEqual(proof, semanticOriginal(i))).map(({ d }) => d);
}

/** A retained original remains eligible for author retraction after its work authorization expires. */
export function canRetractHeldOriginal(d: InboxDelivery) {
  return (
    isHeldRoute(d) &&
    !d.taskId &&
    (d.status === "awaiting_identity" ||
      d.status === "pending" ||
      (d.status === "settled" && (d.decision === "refused" || d.decision === "ignored")))
  );
}

export async function readHeldOriginal(tx: Tx, deliveryId: string) {
  const [row] = await tx
    .select({ d: integrationInboxDeliveries, i: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(eq(integrationInboxDeliveries.id, deliveryId));
  return row && canRetractHeldOriginal(row.d) ? row : null;
}

/** Bind only after ordinary destination authorization. No authority to choose a project. */
export async function pendingRetraction(
  tx: Tx,
  item: NormalizedOccurrence,
  source: ForgeRemoteAuthority,
  projectId: string,
) {
  const actor = item.envelope.actor;
  if (
    source.provider !== "github" ||
    item.envelope.text === undefined ||
    !item.isDelete ||
    item.eventClass !== "input_mutation" ||
    !item.subjectKey ||
    !item.conversationKey ||
    !actor.providerUserId ||
    actor.machine ||
    actor.isBot ||
    (await resolveForgeIdentity(tx, source, actor.providerUserId))
  )
    return;
  const rows = await originalRows(tx, item.accountId, item.subjectKey);
  const matches = rows.filter(({ i, d }) => {
    const e = remoteRoutingEvidence(i);
    return (
      d.status === "pending" &&
      !d.identityKey &&
      d.createProjectId === projectId &&
      i.connectionKey === item.connectionKey &&
      i.conversationKey === item.conversationKey &&
      !i.actor.machine &&
      !i.actor.isBot &&
      i.actor.providerUserId === actor.providerUserId &&
      semanticOriginal(i) &&
      e &&
      sameForgeRoutingRepository(e.authority, source)
    );
  });
  const origin = matches[0];
  if (!origin?.d.receiptId) return;
  const group = pendingGroup(origin.i);
  if (
    !group?.destination ||
    !group.revision ||
    matches.some(({ i, d }) => !d.receiptId || !isDeepStrictEqual(pendingGroup(i), group))
  )
    return;
  const evidence = remoteRoutingEvidence(origin.i);
  if (!evidence || "refused" in (await checkFrozenForgeDestination(tx, evidence, { projectId })))
    return;
  return { deliveryId: origin.d.id, receiptId: origin.d.receiptId };
}

function originalRows(tx: Tx, account: string, subject: string) {
  return tx
    .select({ i: integrationInbox, d: integrationInboxDeliveries })
    .from(integrationInbox)
    .innerJoin(
      integrationInboxDeliveries,
      eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
    )
    .where(
      and(
        eq(integrationInbox.accountId, account),
        eq(integrationInbox.provider, "github"),
        eq(integrationInbox.subjectKey, subject),
        eq(integrationInbox.eventClass, "fresh"),
        isNull(integrationInboxDeliveries.taskId),
      ),
    )
    .orderBy(asc(integrationInboxDeliveries.id));
}

/** Both markers are minted only by signed ingress under the canonical routing fence. */
export async function hasRetraction(tx: Tx, { i, d }: { i: InboxOccurrence; d: InboxDelivery }) {
  if (
    i.provider !== "github" ||
    !i.subjectKey ||
    !i.conversationKey ||
    !d.receiptId ||
    !i.actor.providerUserId ||
    i.eventClass !== "fresh"
  )
    return false;
  const proof = pendingGroup(i);
  if (!proof) return false;
  if ((await retiredOriginal(tx, i))?.tombstone) return true;
  const pairs = (await originalRows(tx, i.accountId, i.subjectKey))
    .filter(
      (row) =>
        row.d.receiptId &&
        (row.d.id === d.id ||
          (proof.destination && proof.revision && isDeepStrictEqual(pendingGroup(row.i), proof))),
    )
    .map((row) => ({ deliveryId: row.d.id, receiptId: row.d.receiptId }));
  if (!pairs.length) return false;
  const markers = JSON.stringify(pairs);
  const pending = await tx.execute(sql`
 select 1 from integration_inbox i join integration_inbox_deliveries d on d.inbox_id = i.id
 where i.account_id = ${i.accountId} and i.provider = 'github' and i.subject_key = ${i.subjectKey}
 and i.connection_key = ${i.connectionKey} and i.conversation_key=${i.conversationKey} and i.actor->>'providerUserId' = ${i.actor.providerUserId}
 and i.is_delete and i.event_class='input_mutation' and d.status <> 'settled'
 and coalesce(i.access_target#>'{frozen,routing,retraction}', i.access_target#>'{frozen,routing,pendingOriginal}')=any(array(select jsonb_array_elements(${markers}::jsonb))) limit 1`);
  return (
    pending.rows.length > 0 ||
    replayable(
      tx,
      i.accountId,
      sql`
 frozen#>>'{authority,provider}'='github' and occurrence->>'eventClass'='input_mutation'
 and occurrence->'isDelete'='true'::jsonb and occurrence->>'subjectKey'=${i.subjectKey}
 and occurrence->>'conversationKey'=${i.conversationKey}
 and occurrence#>>'{envelope,actor,providerUserId}'=${i.actor.providerUserId}
 and coalesce(occurrence#>'{routing,retraction}', occurrence#>'{routing,pendingOriginal}')=any(array(select jsonb_array_elements(${markers}::jsonb)))`,
    )
  );
}

export async function heldDisposition(
  tx: Tx,
  i: InboxOccurrence,
  deliveryId: string,
  canonical: string | null,
) {
  const proof = semanticOriginal(i);
  if (!proof || !i.subjectKey || i.eventClass !== "fresh") return;
  const retired = await retiredOriginal(tx, i);
  if (retired) return retired.tombstone ? "deleted" : "duplicate";
  if (canonical) {
    const held = await readHeldOriginal(tx, canonical);
    if (held && isDeepStrictEqual(semanticOriginal(held.i), proof)) {
      if (await hasRetraction(tx, held)) return "deleted";
      if (deliveryId !== canonical) return "duplicate";
      return;
    }
  }
  if (i.provider === "github") {
    const row = (await originalRows(tx, i.accountId, i.subjectKey)).find(
      ({ d }) => d.id === deliveryId,
    );
    if (row && (await hasRetraction(tx, row))) return "deleted";
  }
  return;
}

/** Signed retraction conveys no permission to create or deliver input. */
export async function heldRetraction(
  tx: Tx,
  item: NormalizedOccurrence,
  source: ForgeRemoteAuthority,
) {
  if (
    source.provider !== "github" ||
    item.envelope.text === undefined ||
    item.envelope.actor.machine ||
    item.envelope.actor.isBot ||
    !item.envelope.actor.providerUserId ||
    !item.conversationKey ||
    !item.isDelete ||
    !item.subjectKey ||
    item.eventClass !== "input_mutation"
  )
    return null;
  const found = await readForgeRoutingSubject(tx, source, item.subjectKey);
  if (
    !found ||
    !("subject" in found) ||
    found.legacy ||
    found.subject.taskId ||
    found.subject.handoff !== "awaiting_identity" ||
    !found.subject.canonicalDeliveryId
  )
    return null;
  const row = await readHeldOriginal(tx, found.subject.canonicalDeliveryId);
  if (!row) return null;
  const { d, i } = row;
  const e = forgeRoutingEvidenceSchema.safeParse(i.accessTarget.frozen).data;
  if (
    !e ||
    !sameForgeRoutingRepository(e.authority, source) ||
    i.connectionKey !== item.connectionKey ||
    i.actor.providerUserId !== item.envelope.actor.providerUserId ||
    i.conversationKey !== item.conversationKey ||
    !d.receiptId ||
    !d.destinationProjectId
  )
    return null;
  const target = frozenForgeDestination(e, d.destinationProjectId);
  return target ? { target, retraction: { deliveryId: d.id, receiptId: d.receiptId } } : null;
}

function retiredKey(proof: NonNullable<ReturnType<typeof semanticOriginal>>) {
  return "retired:" + hashTaskStatePayload(proof);
}
export async function retiredOriginal(tx: Tx, i: InboxOccurrence) {
  if (i.eventClass !== "fresh" || !i.subjectKey) return;
  const proof = semanticOriginal(i);
  if (!proof) return;
  const keys = [retiredKey(proof), retiredKey(pendingGroup(i) ?? proof)];
  const rows = await tx
    .select()
    .from(integrationSubjects)
    .where(
      and(
        eq(integrationSubjects.accountId, i.accountId),
        eq(integrationSubjects.provider, i.provider),
        eq(integrationSubjects.connectionKey, proof.repository),
        inArray(integrationSubjects.subjectKey, keys),
      ),
    );
  const matches = rows.filter((row) =>
    isDeepStrictEqual(row.winningContent?.retiredOriginal, proof),
  );
  return matches.find((row) => row.tombstone) ?? matches[0];
}
/** Capture before route trimming, including a withdrawal still in signed retry. */
export async function preserveRetiredOriginals(tx: Tx, account: string, project: string) {
  const rows = await tx
    .select({ i: integrationInbox, d: integrationInboxDeliveries })
    .from(integrationInbox)
    .innerJoin(
      integrationInboxDeliveries,
      eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
    )
    .where(
      and(
        eq(integrationInbox.accountId, account),
        eq(integrationInbox.eventClass, "fresh"),
        isNull(integrationInboxDeliveries.taskId),
        sql`${integrationInbox.accessTarget}#>>'{frozen,mode}'='remote_ingress' and
 (${integrationInbox.accessTarget}#>>'{frozen,authority,anchor,projectId}'=${project} or coalesce(${integrationInboxDeliveries.destinationProjectId},${integrationInbox.accessTarget}#>>'{frozen,routing,owner,projectId}',${integrationInboxDeliveries.createProjectId},${integrationInbox.accessTarget}#>>'{frozen,routing,createProjectId}')=${project})
 and (${integrationInboxDeliveries.status}<>'settled' or ${integrationInboxDeliveries.identityKey} is not null or ${integrationInboxDeliveries.reason} in ('deleted_before_identity','deletion_cancelled'))`,
      ),
    )
    .orderBy(integrationInboxDeliveries.id)
    .for("update", { noWait: true });
  for (const { i, d } of rows) {
    const proof = semanticOriginal(i);
    if (!proof || !i.subjectKey || i.actor.machine || i.actor.isBot) continue;
    const deleted = d.reason === "deleted_before_identity" || (await hasRetraction(tx, { i, d }));
    // Loss of an admission source does not revoke a sibling's independent grant.
    if (!deleted && pendingGroup(i)?.destination?.projectId !== project && !d.identityKey) continue;
    await saveRetiredOriginal(tx, i, d, deleted);
  }
}

/** Keep a pending withdrawal independent of the subject slot: a different
 * destination can win that slot without erasing or inheriting this proof. */
export async function saveRetiredOriginal(
  tx: Tx,
  i: InboxOccurrence,
  d: InboxDelivery,
  deleted: boolean,
) {
  const proof = semanticOriginal(i);
  const group = d.identityKey ? proof : pendingGroup(i);
  if (!proof || !group) throw new RoutingRefusal("subject_changed");
  const key = {
    accountId: i.accountId,
    provider: i.provider,
    connectionKey: proof.repository,
    // Before election, withdrawal and destination loss own only the frozen group. An elected
    // identity hold owns the repository occurrence across default changes.
    subjectKey: retiredKey(group),
  };
  await tx
    .insert(integrationSubjects)
    .values({
      ...key,
      winningContent: { retiredOriginal: proof },
      tombstone: deleted,
      reopenAuthority: false,
    })
    .onConflictDoUpdate({
      target: [
        integrationSubjects.accountId,
        integrationSubjects.provider,
        integrationSubjects.connectionKey,
        integrationSubjects.subjectKey,
      ],
      set: { tombstone: sql`${integrationSubjects.tombstone} or ${deleted}` },
    });
}
