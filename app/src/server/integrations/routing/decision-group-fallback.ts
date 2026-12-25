import { setInboxRetentionOwner, waitsForRemoval } from "./delivery-owner";
import { and, asc, eq, inArray, or } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  taskSubscriptions,
  projectLoopRevisions,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { getIntegrationProvider, type InboxDelivery, type InboxOccurrence } from "./registry";
import { lockDecisionGroup } from "./decision-lock";
import {
  assertDecisionGroupLease,
  initialDecisionGroup,
  decisionRoutingOutcome,
  finishedDecisionGroupDemand,
  decisionGroupDeadline,
  lockDecisionMembers,
  contiguousDecisionFrontier,
} from "./decision-group-state";
import { lockRoutingKeys, releaseRoutingClaim } from "./claims";
import { lockOriginalDestination } from "./mutations";
import { planRouting } from "./processor";
import { RoutingRetry, settleRoutingDelivery } from "./settlement";

/** A terminally failed outcome is retained; only the first unsettled member fails with it. */
export async function failDecisionGroup(
  db: AppDb,
  root: InboxDelivery,
  reason: string,
): Promise<void> {
  if (!root.decisionKey) return;
  const key = root.decisionKey;
  const [origin] = await db
    .select()
    .from(integrationInbox)
    .where(eq(integrationInbox.id, root.inboxId));
  const outcome = decisionRoutingOutcome(root.decisionState);
  const [owner] = outcome ? await db.select().from(tasks).where(eq(tasks.id, outcome.taskId)) : [];
  const revisionId =
    root.decisionState?.outcome?.kind === "new"
      ? root.decisionState.outcome.revisionId
      : root.candidates[0]?.revisionId;
  const [revision] = revisionId
    ? await db.select().from(projectLoopRevisions).where(eq(projectLoopRevisions.id, revisionId))
    : [];
  await db.transaction(async (tx) => {
    const access = origin
      ? await lockOriginalDestination(tx, {
          inbox: origin,
          projectId: owner?.projectId ?? revision?.projectId ?? root.createProjectId ?? "",
          machineUserId: owner?.createdBy ?? revision?.runAsUserId ?? "",
          stage: "decision_failure",
          deferPrincipal: true,
        })
      : null;
    await lockDecisionGroup(tx, key);
    if (outcome)
      await tx.select().from(tasks).where(eq(tasks.id, outcome.taskId)).for(TASK_ROW_LOCK);
    const members = await lockDecisionMembers(tx, root);
    const live = members.find((row) => row.id === root.id);
    if (!live?.decisionState) throw new RoutingRetry("decision_missing");
    assertDecisionGroupLease(live, root.decisionClaimToken ?? "", await dueWorkTime(tx));
    const leader = members
      .filter((row) => row.status !== "settled" && row.reason !== "deleted_before_decision")
      .sort((a, b) => (a.decisionSequence ?? 0) - (b.decisionSequence ?? 0))[0];
    if (leader) {
      const token = ulid();
      await tx
        .update(integrationInboxDeliveries)
        .set({
          claimToken: token,
          claimUntil: new Date((await dueWorkTime(tx)).getTime() + 60_000),
        })
        .where(eq(integrationInboxDeliveries.id, leader.id));
      await settleRoutingDelivery(tx, { ...leader, claimToken: token }, "refused", reason);
      await tx
        .update(integrationInboxDeliveries)
        .set({ claimToken: null, claimUntil: null })
        .where(eq(integrationInboxDeliveries.id, leader.id));
    }
    for (const deleted of members.filter(
      (row) => row.reason === "deleted_before_decision" && row.status !== "settled",
    ))
      await tx
        .update(integrationInboxDeliveries)
        .set({ status: "settled" })
        .where(eq(integrationInboxDeliveries.id, deleted.id));
    const settled = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(
        or(
          eq(integrationInboxDeliveries.id, root.id),
          eq(integrationInboxDeliveries.decisionGroupId, root.id),
        ),
      );
    const through = contiguousDecisionFrontier(
      settled,
      live.decisionState.drainedThrough,
      "drained",
      0,
      live.decisionState.expiredSequences,
    );
    const remaining = members.some(
      (row) =>
        row.id !== leader?.id &&
        row.status !== "settled" &&
        row.reason !== "deleted_before_decision",
    );
    await lockRoutingKeys(tx, [{ scope: "decision-group", key }]);
    const claims = await tx
      .select()
      .from(taskSubscriptions)
      .where(
        and(
          eq(taskSubscriptions.orderingGroupId, root.id),
          inArray(taskSubscriptions.status, ["open", "reopenable"]),
        ),
      );
    for (const claim of claims)
      await releaseRoutingClaim(tx, claim.id, "decision_activation_failed");
    if (live.id !== leader?.id && waitsForRemoval(live))
      await setInboxRetentionOwner(tx, live.inboxId, live.taskId);
    await tx
      .update(integrationInboxDeliveries)
      .set({
        status: "settled",
        settledAt: live.settledAt ?? dbNow(),
        decisionReserved: remaining,
        ...(remaining ? { decisionDueAt: dbNow() } : finishedDecisionGroupDemand),
        decisionState: {
          ...live.decisionState,
          phase: "failed",
          failure: reason,
          drainedThrough: through,
          fallbackThrough: through,
          runtimeThrough: contiguousDecisionFrontier(
            settled,
            live.decisionState.runtimeThrough,
            "runtime",
            through,
          ),
        },
        routingTrace: [...live.routingTrace.slice(-63), { step: "decision_activation", reason }],
      })
      .where(eq(integrationInboxDeliveries.id, root.id));
    const [inbox] = await tx
      .select()
      .from(integrationInbox)
      .where(eq(integrationInbox.id, root.inboxId));
    const [updated] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, root.id));
    if (inbox && updated && access && !("refused" in access))
      await getIntegrationProvider(inbox.provider).eventTypes[
        inbox.eventType
      ]?.decisionGroup?.notify?.(tx, { root: updated, inbox, reason: "failed" });
  });
}

/** Transfer the remaining ordered suffix to fresh routing atomically with reservation ownership. */
export async function recoverFailedDecisionGroup(
  db: AppDb,
  root: InboxDelivery,
  inbox: InboxOccurrence,
): Promise<void> {
  const state = root.decisionState;
  const spec = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType]?.decisionGroup;
  if (!state || !root.decisionKey || !spec) throw new RoutingRetry("decision_missing");
  const key = root.decisionKey;
  if (state.fallbackRootId) {
    await db.transaction(async (tx) => {
      await lockDecisionGroup(tx, key);
      const members = await lockDecisionMembers(tx, root);
      const live = members.find((row) => row.id === root.id);
      if (!live?.decisionState) throw new RoutingRetry("decision_missing");
      assertDecisionGroupLease(live, root.decisionClaimToken ?? "", await dueWorkTime(tx));
      const [successor] = await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, state.fallbackRootId ?? ""));
      const through = Math.min(
        state.nextSequence - 1,
        successor?.decisionState?.drainedThrough ?? state.fallbackThrough,
      );
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionState: { ...live.decisionState, fallbackThrough: through },
          ...(through === state.nextSequence - 1
            ? finishedDecisionGroupDemand
            : { decisionDueAt: new Date((await dueWorkTime(tx)).getTime() + 1000) }),
        })
        .where(eq(integrationInboxDeliveries.id, root.id));
    });
    return;
  }
  const pending = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(
      and(
        eq(integrationInboxDeliveries.decisionGroupId, root.id),
        eq(integrationInboxDeliveries.status, "awaiting_decision"),
      ),
    )
    .orderBy(asc(integrationInboxDeliveries.decisionSequence));
  const first = pending[0];
  if (!first) {
    await db.transaction(async (tx) => {
      await lockDecisionGroup(tx, key);
      const members = await lockDecisionMembers(tx, root);
      const live = members.find((row) => row.id === root.id);
      if (!live?.decisionState) throw new RoutingRetry("decision_missing");
      assertDecisionGroupLease(live, root.decisionClaimToken ?? "", await dueWorkTime(tx));
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionReserved: false,
          ...finishedDecisionGroupDemand,
          decisionState: {
            ...live.decisionState,
            fallbackThrough: live.decisionState.nextSequence - 1,
          },
        })
        .where(eq(integrationInboxDeliveries.id, root.id));
    });
    return;
  }
  const [source] = await db
    .select()
    .from(integrationInbox)
    .where(eq(integrationInbox.id, first.inboxId));
  if (!source) throw new RoutingRetry("decision_fallback_missing");
  const plan = await db.transaction((tx) =>
    planRouting(tx, first, { dryRun: false, inbox: source }),
  );
  await db.transaction(async (tx) => {
    const access = await lockOriginalDestination(tx, {
      inbox: source,
      projectId: plan.candidate?.projectId ?? first.createProjectId ?? "",
      machineUserId: plan.revision?.runAsUserId ?? "",
      stage: "decision_fallback",
    });
    if ("refused" in access) throw new RoutingRetry("decision_fallback_authority");
    await lockDecisionGroup(tx, key);
    const members = await lockDecisionMembers(tx, root);
    const live = members.find((row) => row.id === root.id);
    if (!live?.decisionState) throw new RoutingRetry("decision_missing");
    assertDecisionGroupLease(live, root.decisionClaimToken ?? "", await dueWorkTime(tx));
    if (live.decisionState.fallbackRootId) throw new RoutingRetry("decision_group_changed");
    const suffix = members
      .filter((row) => row.status !== "settled")
      .sort((a, b) => (a.decisionSequence ?? 0) - (b.decisionSequence ?? 0));
    const sequence = first.decisionSequence;
    if (suffix[0]?.id !== first.id || !sequence) throw new RoutingRetry("decision_group_changed");
    if (plan.decision !== "created" || !plan.candidate || !plan.revision) {
      const token = ulid();
      await tx
        .update(integrationInboxDeliveries)
        .set({
          claimToken: token,
          claimUntil: new Date((await dueWorkTime(tx)).getTime() + 60_000),
        })
        .where(eq(integrationInboxDeliveries.id, first.id));
      await settleRoutingDelivery(
        tx,
        { ...first, claimToken: token },
        plan.decision === "refused" ? "refused" : "ignored",
        plan.reason,
      );
      await tx
        .update(integrationInboxDeliveries)
        .set({ claimToken: null, claimUntil: null })
        .where(eq(integrationInboxDeliveries.id, first.id));
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionDueAt: dbNow(),
          decisionState: {
            ...live.decisionState,
            drainedThrough: sequence,
            fallbackThrough: sequence,
          },
        })
        .where(eq(integrationInboxDeliveries.id, root.id));
      return;
    }
    // Release the old unique owner and install its successor in this same commit.
    await tx
      .update(integrationInboxDeliveries)
      .set({
        decisionReserved: false,
        decisionDueAt: dbNow(),
        decisionState: { ...live.decisionState, fallbackRootId: first.id },
      })
      .where(eq(integrationInboxDeliveries.id, root.id));
    const next = initialDecisionGroup(spec.policy);
    next.nextSequence = live.decisionState.nextSequence;
    next.drainedThrough = sequence - 1;
    next.runtimeThrough = sequence - 1;
    next.fallbackThrough = sequence - 1;
    next.expiredSequences = live.decisionState.expiredSequences?.filter((seq) => seq >= sequence);
    const choices = await spec.candidates(tx, source, plan.candidate.projectId);
    if (!choices.length) {
      next.phase = "selected";
      next.outcome = {
        kind: "new",
        taskId: ulid(),
        loopId: plan.candidate.loopId,
        revisionId: plan.revision.id,
        subscriptionId: plan.candidate.subscriptionId,
      };
      next.actor = source.actor;
    }
    const expiry = decisionGroupDeadline(spec.policy, await dueWorkTime(tx));
    for (const member of suffix)
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionGroupId: member.id === first.id ? null : first.id,
          decisionGeneration: live.decisionGeneration + 1,
          decisionExpiresAt: expiry,
          decisionActivatedAt: null,
          activationGate: null,
          ...(member.id === first.id
            ? {
                decisionReserved: true,
                decisionState: next,
                decisionDueAt: next.phase === "selected" ? dbNow() : expiry,
              }
            : {}),
        })
        .where(eq(integrationInboxDeliveries.id, member.id));
    const [successor] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, first.id));
    if (successor)
      await spec.notify?.(tx, {
        root: successor,
        inbox: source,
        reason: next.phase === "selected" ? "selected" : "held",
      });
    if (first.receiptId)
      await tx
        .update(integrationReceipts)
        .set({ reason: "previous_activation_failed" })
        .where(eq(integrationReceipts.id, first.receiptId));
  });
}
