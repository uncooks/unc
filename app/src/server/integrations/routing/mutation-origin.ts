import { forgeFrozenAuthoritySchema, type ForgeRemoteAuthority } from "../forge/contracts";
import { forgeRoutingEvidenceSchema } from "../forge/remote-ingress-contracts";
import { checkFrozenForgeDestination, frozenForgeDestination } from "../forge/remote-routing";
import {
  readForgeRoutingSubject,
  sameForgeRoutingRepository,
  verifyRetainedForgeRoutingOrigin,
} from "../forge/remote-routing-owner";
import { RoutingRefusal } from "./settlement-errors";
import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationSubjects,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { isHeldRoute } from "../forge/held-route";
import type { InboxDelivery, NormalizedOccurrence } from "./registry";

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

/** Expiry ends work authorization, not the retained author's right to retract. */
export function canRetractHeldOriginal(d: InboxDelivery) {
  return (
    isHeldRoute(d) &&
    !d.taskId &&
    (d.status === "awaiting_identity" ||
      d.status === "pending" ||
      (d.status === "settled" && (d.decision === "refused" || d.decision === "ignored")))
  );
}

/** Signed retraction conveys no permission to create or deliver input. */
export async function heldRetraction(
  tx: Tx,
  item: NormalizedOccurrence,
  source: ForgeRemoteAuthority,
) {
  if (
    source.provider !== "github" ||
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
  const [row] = await tx
    .select({ d: integrationInboxDeliveries, i: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(eq(integrationInboxDeliveries.id, found.subject.canonicalDeliveryId));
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
    !d.destinationProjectId ||
    !canRetractHeldOriginal(d)
  )
    return null;
  const target = frozenForgeDestination(e, d.destinationProjectId);
  return target ? { target, retraction: { deliveryId: d.id, receiptId: d.receiptId } } : null;
}
