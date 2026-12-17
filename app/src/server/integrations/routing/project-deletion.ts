import type { InboxDelivery } from "./registry";
import { lockDecisionGroup } from "./decision-lock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import {
  advancePastExpiredDecisions,
  decisionMembersWhere,
  finishedDecisionGroupDemand,
  transferDecisionSubscriptions,
  unlinkDecisionAnchor,
  withExpiredMembers,
} from "./decision-group-state";
import { projectStateSubjectConnectionKey } from "./subject-lock";
import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import {
  integrationConnectionDefaults,
  integrationInbox,
  integrationOutbox,
  integrationReceipts,
  integrationInboxDeliveries,
  integrationSubjects,
  projectRoutingKeys,
  projectSubscriptions,
  projectLoopRevisions,
  projectLoops,
  tasks,
  taskSubscriptions,
} from "@/server/db/schema";
import { RoutingRetry } from "./settlement";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";

/** Publication owns heads/subscriptions before project authority. Deletion never waits on that inverse edge. */
export async function lockProjectRoutingLoopDeletion(
  tx: Tx,
  projectIds: readonly string[],
): Promise<void> {
  if (projectIds.length === 0) return;
  const ids = [...projectIds];
  await tx
    .select({ id: projectLoops.id })
    .from(projectLoops)
    .where(inArray(projectLoops.projectId, ids))
    .orderBy(projectLoops.id)
    .for("update", { noWait: true });
  await tx
    .select({ id: projectSubscriptions.id })
    .from(projectSubscriptions)
    .where(inArray(projectSubscriptions.projectId, ids))
    .orderBy(projectSubscriptions.id)
    .for("update", { noWait: true });
}

/** Probe dependents of the task FK without waiting on a late delivery lock. */
export async function lockFailureOwnerDeliveryDependents(
  tx: Tx,
  taskIds: readonly string[],
): Promise<void> {
  if (taskIds.length === 0) return;
  await tx
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInboxDeliveries)
    .where(inArray(integrationInboxDeliveries.failureOwnerTaskId, taskIds))
    .orderBy(integrationInboxDeliveries.id)
    .for("update", { noWait: true });
}

/** Run under the project deletion fences, before deleting tasks. Receipts are independent. */
export async function preDeleteProjectRoutingData(
  tx: Tx,
  projectIds: readonly string[],
): Promise<void> {
  if (projectIds.length === 0) return;
  const ids = [...projectIds];
  const projectSet = new Set(ids);
  const taskRows = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(inArray(tasks.projectId, ids));
  const taskIds = taskRows.map((task) => task.id);
  await lockFailureOwnerDeliveryDependents(tx, taskIds);
  const heads = await tx
    .select({ id: projectLoops.id })
    .from(projectLoops)
    .where(inArray(projectLoops.projectId, ids));
  const loopIds = heads.map((head) => head.id);
  const revisions = await tx
    .select({ id: projectLoopRevisions.id })
    .from(projectLoopRevisions)
    .where(inArray(projectLoopRevisions.projectId, ids));
  const revisionIds = revisions.map((revision) => revision.id);
  const subscriptions = await tx
    .select({ id: projectSubscriptions.id })
    .from(projectSubscriptions)
    .where(inArray(projectSubscriptions.projectId, ids));
  const subscriptionIds = subscriptions.map((subscription) => subscription.id);
  const deliveries = await tx
    .select({
      delivery: integrationInboxDeliveries,
      retired: sql<boolean>`coalesce(${inArray(sql`${integrationInbox.accessTarget}#>>'{frozen,authority,anchor,projectId}'`, ids)} and ${integrationInbox.accessTarget}#>>'{frozen,mode}'='remote_ingress' and ${integrationInboxDeliveries.taskId} is null and ${integrationInboxDeliveries.status}='settled',false)`,
      taskProjectId: tasks.projectId,
      selectedProjectId: projectLoops.projectId,
      selectedRevisionProjectId: projectLoopRevisions.projectId,
    })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .leftJoin(tasks, eq(tasks.id, integrationInboxDeliveries.taskId))
    .leftJoin(projectLoops, eq(projectLoops.id, integrationInboxDeliveries.selectedLoopId))
    .leftJoin(
      projectLoopRevisions,
      eq(projectLoopRevisions.id, integrationInboxDeliveries.selectedRevisionId),
    )
    .where(
      or(
        inArray(sql`${integrationInbox.accessTarget}#>>'{frozen,authority,anchor,projectId}'`, ids),
        inArray(integrationInboxDeliveries.destinationProjectId, ids),
        inArray(integrationInboxDeliveries.createProjectId, ids),
        inArray(tasks.projectId, ids),
        inArray(integrationInboxDeliveries.selectedLoopId, loopIds),
        inArray(integrationInboxDeliveries.selectedRevisionId, revisionIds),
        inArray(integrationInboxDeliveries.selectedSubscriptionId, subscriptionIds),
        sql`exists (select 1 from jsonb_array_elements(integration_inbox_deliveries.candidates) candidate where ${inArray(sql`candidate->>'projectId'`, ids)})`,
      ),
    )
    .orderBy(integrationInboxDeliveries.id)
    .for("update", { of: integrationInboxDeliveries, noWait: true });
  const deleted = [];
  const survivors = [];
  for (const {
    delivery,
    retired,
    taskProjectId,
    selectedProjectId,
    selectedRevisionProjectId,
  } of deliveries) {
    const owner =
      delivery.destinationProjectId ??
      taskProjectId ??
      selectedProjectId ??
      selectedRevisionProjectId ??
      delivery.createProjectId;
    const candidates = delivery.candidates.filter(
      (candidate) => !projectSet.has(candidate.projectId),
    );
    const selectedHere =
      (delivery.selectedLoopId !== null && loopIds.includes(delivery.selectedLoopId)) ||
      (delivery.selectedRevisionId !== null && revisionIds.includes(delivery.selectedRevisionId)) ||
      (delivery.selectedSubscriptionId !== null &&
        subscriptionIds.includes(delivery.selectedSubscriptionId));
    if (
      retired ||
      (owner !== null && projectSet.has(owner)) ||
      (owner === null && selectedHere) ||
      (owner === null && delivery.status !== "settled" && candidates.length === 0)
    )
      deleted.push(delivery);
    else survivors.push({ delivery, candidates, selectedHere });
  }
  const deliveryIds = deleted.map((delivery) => delivery.id);
  const inboxIds = deleted.map((delivery) => delivery.inboxId);
  const deletedInboxSubject = sql`exists (
    select 1 from integration_inbox removed_inbox
    where ${inArray(sql`removed_inbox.id`, inboxIds)}
      and removed_inbox.account_id = integration_subjects.account_id
      and removed_inbox.provider = integration_subjects.provider
      and removed_inbox.connection_key = integration_subjects.connection_key
      and removed_inbox.subject_key = integration_subjects.subject_key
  )`;
  // FK SET NULL writes also need their owners. NOWAIT keeps late locks retry-only.
  if (deliveryIds.length > 0)
    await tx
      .select({ id: integrationInboxDeliveries.id })
      .from(integrationInboxDeliveries)
      .where(
        or(
          inArray(integrationInboxDeliveries.canonicalDeliveryId, deliveryIds),
          inArray(integrationInboxDeliveries.decisionGroupId, deliveryIds),
          inArray(integrationInboxDeliveries.identityGroupId, deliveryIds),
        ),
      )
      .orderBy(integrationInboxDeliveries.id)
      .for("update", { noWait: true });
  await tx
    .select({ subjectKey: integrationSubjects.subjectKey })
    .from(integrationSubjects)
    .where(
      or(
        inArray(integrationSubjects.connectionKey, ids.map(projectStateSubjectConnectionKey)),
        inArray(integrationSubjects.taskId, taskIds),
        inArray(integrationSubjects.canonicalDeliveryId, deliveryIds),
        deletedInboxSubject,
      ),
    )
    .orderBy(
      integrationSubjects.accountId,
      integrationSubjects.provider,
      integrationSubjects.connectionKey,
      integrationSubjects.subjectKey,
    )
    .for("update", { noWait: true });
  // Capture composite subject identities before delivery deletion clears canonical pointers.
  const subjects = await tx
    .select()
    .from(integrationSubjects)
    .where(
      or(
        inArray(integrationSubjects.connectionKey, ids.map(projectStateSubjectConnectionKey)),
        inArray(integrationSubjects.taskId, taskIds),
        and(
          or(inArray(integrationSubjects.canonicalDeliveryId, deliveryIds), deletedInboxSubject),
          sql`not exists (select 1 from tasks surviving_task where surviving_task.id = integration_subjects.task_id and ${notInArray(sql`surviving_task.project_id`, ids)})`,
          sql`not exists (select 1 from integration_inbox_deliveries surviving_delivery join integration_inbox inbox on inbox.id = surviving_delivery.inbox_id where ${notInArray(sql`surviving_delivery.id`, deliveryIds)} and inbox.account_id = integration_subjects.account_id and inbox.provider = integration_subjects.provider and inbox.connection_key = integration_subjects.connection_key and inbox.subject_key = integration_subjects.subject_key)`,
        ),
      ),
    );
  await preserveDecisionSurvivors(tx, deleted);
  // A retained identity group needs one leader before its anchor's FK is removed.
  // Deletion already owns rows: acquire the group gate without waiting on the inverse edge.
  for (const delivery of deleted.filter((row) => row.identityKey && !row.identityGroupId)) {
    const result = await tx.execute<{ acquired: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${delivery.identityKey}, 0)) AS acquired`,
    );
    if (!result.rows[0]?.acquired) throw new RoutingRetry("identity_group_busy");
    const remaining = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(
        and(
          eq(integrationInboxDeliveries.identityGroupId, delivery.id),
          eq(integrationInboxDeliveries.status, "awaiting_identity"),
          notInArray(integrationInboxDeliveries.id, deliveryIds),
        ),
      )
      .orderBy(integrationInboxDeliveries.id);
    await tx
      .update(integrationInboxDeliveries)
      .set({ status: "settled", identityHoldActive: false })
      .where(eq(integrationInboxDeliveries.id, delivery.id));
    const leader = remaining[0];
    if (leader) {
      for (const member of remaining.filter((row) => row.id !== leader.id))
        await tx
          .update(integrationInboxDeliveries)
          .set({
            identityGroupId: leader.id,
            identityGeneration: delivery.identityGeneration + 1,
            dueAt: dbNow(),
          })
          .where(eq(integrationInboxDeliveries.id, member.id));
      await tx
        .update(integrationInboxDeliveries)
        .set({
          identityGroupId: null,
          identityGeneration: delivery.identityGeneration + 1,
          dueAt: dbNow(),
        })
        .where(eq(integrationInboxDeliveries.id, leader.id));
    }
  }
  for (const delivery of deleted.filter((row) => row.status === "awaiting_identity"))
    if (delivery.receiptId)
      await tx
        .update(integrationReceipts)
        .set({ decision: "refused", reason: "project_deleted", updatedAt: dbNow() })
        .where(eq(integrationReceipts.id, delivery.receiptId));
  // Connection prompts cascade with their hold; acquire the dependent rows without waiting.
  if (deliveryIds.length > 0)
    await tx
      .select({ id: integrationOutbox.id })
      .from(integrationOutbox)
      .where(inArray(integrationOutbox.identityHoldId, deliveryIds))
      .orderBy(integrationOutbox.id)
      .for("update", { noWait: true });
  if (deliveryIds.length > 0)
    await tx
      .delete(integrationInboxDeliveries)
      .where(inArray(integrationInboxDeliveries.id, deliveryIds));
  for (const { delivery, candidates, selectedHere } of survivors) {
    await tx
      .update(integrationInboxDeliveries)
      .set({
        candidates,
        ...(selectedHere
          ? {
              selectedLoopId: null,
              selectedRevisionId: null,
              selectedSubscriptionId: null,
              subscriptionSnapshot: null,
              renderedIntent: null,
            }
          : {}),
      })
      .where(eq(integrationInboxDeliveries.id, delivery.id));
  }
  await tx.delete(taskSubscriptions).where(inArray(taskSubscriptions.projectId, ids));
  await tx.delete(projectRoutingKeys).where(inArray(projectRoutingKeys.projectId, ids));
  await tx
    .delete(integrationConnectionDefaults)
    .where(inArray(integrationConnectionDefaults.defaultProjectId, ids));
  for (const subject of subjects)
    await tx
      .delete(integrationSubjects)
      .where(
        and(
          eq(integrationSubjects.accountId, subject.accountId),
          eq(integrationSubjects.provider, subject.provider),
          eq(integrationSubjects.connectionKey, subject.connectionKey),
          eq(integrationSubjects.subjectKey, subject.subjectKey),
        ),
      );
  if (deleted.length > 0)
    await tx.delete(integrationInbox).where(
      and(
        inArray(
          integrationInbox.id,
          deleted.map((delivery) => delivery.inboxId),
        ),
        sql`not exists (select 1 from integration_inbox_deliveries surviving where surviving.inbox_id = integration_inbox.id)`,
      ),
    );
}

/** Tasks and claims must be gone before their immutable setup revisions. */
export async function deleteProjectRoutingLoops(
  tx: Tx,
  projectIds: readonly string[],
): Promise<void> {
  if (projectIds.length === 0) return;
  const ids = [...projectIds];
  await tx
    .update(projectLoops)
    .set({ currentRevisionId: null })
    .where(inArray(projectLoops.projectId, ids));
  await tx.delete(projectSubscriptions).where(inArray(projectSubscriptions.projectId, ids));
  await tx.delete(projectLoopRevisions).where(inArray(projectLoopRevisions.projectId, ids));
  await tx.delete(projectLoops).where(inArray(projectLoops.projectId, ids));
}

/** Task retention and project cascades can remove only part of a conversation. */
export async function preserveDecisionSurvivors(tx: Tx, removed: InboxDelivery[]) {
  const d = integrationInboxDeliveries;
  const doomed = new Set(removed.map((row) => row.id));
  const roots = new Set(
    removed.flatMap((row) => (row.decisionKey ? [row.decisionGroupId ?? row.id] : [])),
  );
  for (const id of [...roots].sort()) {
    const [anchor] = await tx.select().from(d).where(eq(d.id, id));
    if (!anchor?.decisionKey || !anchor.decisionState) continue;
    const [attempt] = (
      await tx.execute<{ ok: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${anchor.decisionKey},1145524816)) AS ok`,
      )
    ).rows;
    if (!attempt?.ok) throw new RoutingRetry("decision_group_busy");
    await lockDecisionGroup(tx, anchor.decisionKey);
    const members = await tx
      .select()
      .from(d)
      .where(decisionMembersWhere(id))
      .orderBy(d.id)
      .for("update", { noWait: true });
    const root = members.find((member) => member.id === id);
    const now = await dueWorkTime(tx);
    if (
      !root?.decisionState ||
      root.decisionGeneration !== anchor.decisionGeneration ||
      root.decisionKey !== anchor.decisionKey ||
      members.some(
        (row) =>
          row.decisionGeneration !== root.decisionGeneration ||
          (row.decisionClaimUntil !== null && row.decisionClaimUntil >= now) ||
          (row.claimUntil !== null && row.claimUntil >= now),
      )
    )
      throw new RoutingRetry("decision_group_changed");
    const deleted = members.filter((row) => doomed.has(row.id));
    const remaining = members
      .filter((row) => !doomed.has(row.id))
      .sort((a, b) => (a.decisionSequence ?? 0) - (b.decisionSequence ?? 0));
    const state = advancePastExpiredDecisions(
      withExpiredMembers(root.decisionState, deleted),
      root.decisionState.drainedThrough,
    );
    if (!doomed.has(id)) {
      await tx
        .update(d)
        .set({
          decisionState: state,
          ...(state.phase !== "awaiting" && root.decisionDueAt ? { decisionDueAt: dbNow() } : {}),
        })
        .where(eq(d.id, id));
    } else {
      const first = remaining.find((row) => row.status !== "settled") ?? remaining[0];
      const replan =
        first && !first.taskId && first.status === "awaiting_decision" && root.decisionReserved;
      const generation = root.decisionGeneration + (replan ? 1 : 0);
      await unlinkDecisionAnchor(tx, root, first ? { id: first.id, generation } : undefined);
      const retired = await tx
        .update(d)
        .set({
          decisionKey: null,
          decisionState: null,
          decisionReserved: false,
          ...finishedDecisionGroupDemand,
        })
        .where(
          and(
            eq(d.id, id),
            eq(d.decisionGeneration, root.decisionGeneration),
            eq(d.decisionKey, root.decisionKey),
            eq(d.decisionReserved, root.decisionReserved),
          ),
        )
        .returning({ id: d.id });
      if (retired.length !== 1) throw new RoutingRetry("decision_group_changed");
      await tx
        .update(d)
        .set({ decisionKey: null })
        .where(
          inArray(
            d.id,
            deleted.map((row) => row.id),
          ),
        );
      if (first) {
        if (replan) {
          state.phase = "failed";
          state.failure = "decision_replan";
          state.replacementCutoff = true;
          state.actor = null;
          state.outcome = null;
          delete state.holder;
        }
        const [installed] = await tx
          .update(d)
          .set({
            decisionKey: root.decisionKey,
            decisionGroupId: null,
            decisionState: state,
            decisionReserved: root.decisionReserved,
            decisionGeneration: generation,
            decisionPolicy: root.decisionPolicy,
            decisionExpiresAt: root.decisionExpiresAt,
            ...finishedDecisionGroupDemand,
            decisionDueAt: replan ? dbNow() : root.decisionDueAt,
            activationGate: replan ? null : root.activationGate,
            decisionActivatedAt: replan ? null : root.decisionActivatedAt,
            decisionActivation: replan ? null : root.decisionActivation,
          })
          .where(and(eq(d.id, first.id), eq(d.decisionGroupId, id)))
          .returning({ id: d.id });
        if (!installed) throw new RoutingRetry("decision_group_changed");
        await tx
          .update(d)
          .set({ decisionGroupId: first.id, decisionGeneration: generation })
          .where(
            and(
              eq(d.decisionGroupId, id),
              notInArray(
                d.id,
                deleted.map((row) => row.id),
              ),
            ),
          );
      }
      await transferDecisionSubscriptions(tx, id, first?.id ?? null);
    }
    wakeDueWorkJobs(["integration-decision-group"]);
  }
}

export async function preserveTaskDecisionSurvivors(tx: Tx, taskIds: readonly string[]) {
  if (!taskIds.length) return;
  const d = integrationInboxDeliveries;
  const rows = await tx
    .select()
    .from(d)
    .where(and(inArray(d.taskId, taskIds), sql`${d.decisionKey} IS NOT NULL`))
    .orderBy(d.id)
    .for("update", { noWait: true });
  await preserveDecisionSurvivors(tx, rows);
}
