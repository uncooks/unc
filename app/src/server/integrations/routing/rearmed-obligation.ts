import { routingSubjectNamespace } from "../forge/remote-routing";
import { assertDecisionGroupLocked } from "./decision-lock";
import { liveDecisionMembers, decisionRoutingOutcome } from "./decision-group-state";
import { loadEffectiveInbox } from "./occurrence-preparation";
import { subjectRoutingBasis } from "./subject-basis";
import { and, eq, inArray, lt, isNotNull } from "drizzle-orm";
import {
  integrationInboxDeliveries,
  integrationSubjects,
  projectLoopRevisions,
  tasks,
  projects,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { InboxDelivery, InboxOccurrence } from "./registry";
import { lockTaskRoutingKeys } from "./claim-lifecycle";
import { lockIntegrationSubject } from "./subject-lock";
import { lockRoutingDelivery, RoutingDeferred, RoutingRefusal, RoutingRetry } from "./settlement";

/** A terminal retry retains its original destination and frozen close profile. */
export async function lockRearmedObligation(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  taskId: string,
) {
  const where = and(
    eq(integrationSubjects.accountId, inbox.accountId),
    eq(integrationSubjects.provider, inbox.provider),
    eq(integrationSubjects.connectionKey, routingSubjectNamespace(inbox)),
    eq(integrationSubjects.subjectKey, inbox.subjectKey ?? ""),
  );
  const [snapshot] = await tx.select().from(integrationSubjects).where(where);
  if (
    !snapshot ||
    snapshot.taskId !== taskId ||
    (!snapshot.canonicalDeliveryId &&
      !subjectRoutingBasis(snapshot) &&
      snapshot.winningContent?.materializedOriginal !== true)
  )
    throw new RoutingRefusal("task_terminal");
  const [decisionOriginal] = snapshot.canonicalDeliveryId
    ? await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, snapshot.canonicalDeliveryId))
    : [];
  if (decisionOriginal?.decisionKey) assertDecisionGroupLocked(tx, decisionOriginal.decisionKey);
  const members = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(
      inArray(integrationInboxDeliveries.id, [
        delivery.id,
        ...(decisionOriginal
          ? [decisionOriginal.id, decisionOriginal.decisionGroupId ?? decisionOriginal.id]
          : []),
      ]),
    )
    .orderBy(integrationInboxDeliveries.id)
    .for("update");
  if (decisionOriginal?.decisionSequence) {
    const root = members.find(
      (row) => row.id === (decisionOriginal.decisionGroupId ?? decisionOriginal.id),
    );
    if (decisionRoutingOutcome(root?.decisionState)?.taskId !== taskId)
      throw new RoutingRefusal("owner_unauthorized");
    const sequence = delivery.decisionSequence;
    if (
      sequence &&
      root &&
      (
        await tx
          .select({ id: integrationInboxDeliveries.id })
          .from(integrationInboxDeliveries)
          .where(
            and(
              liveDecisionMembers(root.id),
              lt(integrationInboxDeliveries.decisionSequence, sequence),
              isNotNull(integrationInboxDeliveries.inputRearmedAt),
            ),
          )
          .limit(1)
      ).length
    )
      throw new RoutingDeferred("decision_predecessor_pending");
  }
  const live = await lockRoutingDelivery(tx, delivery);
  if (!live.inputRearmedAt || live.taskId !== taskId) throw new RoutingRetry("obligation_changed");
  await lockTaskRoutingKeys(tx, taskId);
  await lockIntegrationSubject(tx, snapshot);
  const [slot] = await tx.select().from(integrationSubjects).where(where);
  if (!slot || slot.canonicalDeliveryId !== snapshot.canonicalDeliveryId || slot.taskId !== taskId)
    throw new RoutingRetry("subject_changed");
  const [original] = snapshot.canonicalDeliveryId
    ? await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, snapshot.canonicalDeliveryId))
    : [];
  if (
    original?.decisionKey !== decisionOriginal?.decisionKey ||
    original?.decisionGroupId !== decisionOriginal?.decisionGroupId ||
    original?.decisionGeneration !== decisionOriginal?.decisionGeneration
  )
    throw new RoutingRetry("decision_group_changed");
  const [owner] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, taskId), eq(projects.accountId, inbox.accountId)));
  if (!owner) throw new RoutingRefusal("owner_unauthorized");
  const revisionId =
    subjectRoutingBasis(slot)?.revisionId ??
    original?.selectedRevisionId ??
    (slot.winningContent?.materializedOriginal === true ? owner.task.loopRevisionId : null);
  const source = original ? await loadEffectiveInbox(tx, original) : undefined;
  const [revision] = revisionId
    ? await tx.select().from(projectLoopRevisions).where(eq(projectLoopRevisions.id, revisionId))
    : [];
  if (
    !revision ||
    (snapshot.canonicalDeliveryId && (!original || !source || original.taskId !== taskId))
  )
    throw new RoutingRefusal("owner_unauthorized");
  return { live, slot, original, source, revision, where };
}
