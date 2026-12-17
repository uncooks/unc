import { lockRoutingAccountPrefix } from "./access-fence";
import { effectiveInbox } from "./occurrence-preparation";
import type { Tx } from "@/server/task-state/tx";
import type { IntegrationDecisionGroup } from "@/server/db/json-types";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { routingDeliveryLaneSql } from "./delivery-lane";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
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
import { assertDecisionGroupLocked, lockDecisionGroup } from "./decision-lock";
import {
  assertDecisionGroupLease,
  initialDecisionGroup,
  guardReplacement,
  replacementOpen,
  decisionRoutingOutcome,
  finishedDecisionGroupDemand,
  decisionGroupDeadline,
  lockLiveDecisionMembers,
  decisionProgress,
  decisionProofPage,
  decisionSkips,
  liveDecisionMembers,
  skipExpiredDecisionSequences,
} from "./decision-group-state";
import { lockRoutingKeys, releaseRoutingClaim } from "./claims";
import { lockOriginalDestination } from "./mutations";
import { planRouting } from "./processor";
import { RoutingRetry, RoutingDeferred, settleRoutingDelivery } from "./settlement";

/** A terminally failed outcome is retained; only the first unsettled member fails with it. */
export async function failDecisionGroup(
  db: AppDbOrTx,
  root: InboxDelivery,
  reason: string,
  exhausted = false,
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
    const members = await lockLiveDecisionMembers(tx, root);
    const live = members.find((row) => row.id === root.id);
    if (!live?.decisionState) throw new RoutingRetry("decision_missing");
    if (exhausted) {
      if (
        !live.decisionRetryGaveUpAt ||
        live.decisionClaimToken ||
        live.decisionRetryGaveUpAt.getTime() !== root.decisionRetryGaveUpAt?.getTime()
      )
        return;
      // A parked proof is not a new activation failure. Only live members
      // can require exhaustion disposition on this root.
      if (live.decisionState.missingFallback && members.every((row) => row.status === "settled")) {
        if (live.decisionDueAt) {
          const runtime = await decisionProgress(tx, live, live.decisionState, "runtime");
          await tx
            .update(integrationInboxDeliveries)
            .set({
              decisionState: { ...live.decisionState, runtimeThrough: runtime.through },
              decisionDueAt: runtime.more ? dbNow() : null,
            })
            .where(eq(integrationInboxDeliveries.id, live.id));
        }
        return;
      }
      const d = integrationInboxDeliveries;
      const [reserved] = await tx
        .update(d)
        .set({
          ...finishedDecisionGroupDemand,
          decisionClaimToken: ulid(),
          decisionClaimUntil: new Date((await dueWorkTime(tx)).getTime() + 60000),
        })
        .where(and(eq(d.id, root.id), routingDeliveryLaneSql("scalar")))
        .returning({ id: d.id });
      if (!reserved) return;
      if (
        live.decisionReserved &&
        live.decisionState.replacementCutoff &&
        !(await replacementOpen(tx, live))
      ) {
        await settleChooserExpiry(
          tx,
          live,
          live.decisionState,
          members
            .filter((row) => row.status !== "settled")
            .sort((a, b) => (a.decisionSequence ?? 0) - (b.decisionSequence ?? 0)),
          "decision_expired",
          access && !("refused" in access) ? origin : undefined,
        );
        return;
      }
    } else assertDecisionGroupLease(live, root.decisionClaimToken ?? "", await dueWorkTime(tx));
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
    const drained = await decisionProgress(tx, live, live.decisionState, "drained");
    const through = drained.through;
    const runtime = await decisionProgress(
      tx,
      live,
      { ...live.decisionState, drainedThrough: through },
      "runtime",
    );
    const suffix = members.filter(
      (row) =>
        row.id !== leader?.id &&
        row.status !== "settled" &&
        row.reason !== "deleted_before_decision",
    );
    const remaining = suffix.length > 0;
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
    await tx
      .update(integrationInboxDeliveries)
      .set({
        status: "settled",
        settledAt: live.settledAt ?? dbNow(),
        decisionReserved: await suffixReservation(tx, live, suffix),
        ...(exhausted || !remaining ? finishedDecisionGroupDemand : {}),
        ...(remaining || runtime.more || drained.more ? { decisionDueAt: dbNow() } : {}),
        decisionState: {
          ...live.decisionState,
          phase: "failed",
          failure: reason,
          drainedThrough: through,
          // Transferred positions need not be present in the local drained prefix.
          fallbackThrough: Math.max(live.decisionState.fallbackThrough, through),
          runtimeThrough: runtime.through,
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

const d = integrationInboxDeliveries;

export async function settleChooserExpiry(
  tx: Tx,
  live: InboxDelivery,
  current: IntegrationDecisionGroup,
  suffix: InboxDelivery[],
  reason: string,
  authorizedInbox: InboxOccurrence | undefined,
) {
  if (
    current.replacementCutoff &&
    suffix.some(
      (row) => row.taskId !== null || row.status !== "awaiting_decision" || row.inputRearmedAt,
    )
  )
    throw new RoutingRetry("decision_group_changed");
  for (const row of suffix) {
    const token = ulid();
    await tx
      .update(d)
      .set({
        claimToken: token,
        claimUntil: new Date((await dueWorkTime(tx)).getTime() + 60000),
      })
      .where(eq(d.id, row.id));
    await settleRoutingDelivery(
      tx,
      { ...row, claimToken: token },
      row.reason === "deleted_before_decision" ? "ignored" : "refused",
      row.reason ?? reason,
    );
    await tx.update(d).set({ claimToken: null, claimUntil: null }).where(eq(d.id, row.id));
  }
  const [closed] = await tx
    .update(d)
    .set({
      decisionReserved: false,
      ...finishedDecisionGroupDemand,
      decisionState: {
        ...current,
        phase: "settled",
        ...(current.replacementCutoff ? { failure: reason, replacementCutoff: undefined } : {}),
        drainedThrough: current.nextSequence - 1,
        runtimeThrough: current.nextSequence - 1,
      },
    })
    .where(eq(d.id, live.id))
    .returning();
  if (authorizedInbox && closed && reason === "decision_expired")
    await getIntegrationProvider(authorizedInbox.provider).eventTypes[
      authorizedInbox.eventType
    ]?.decisionGroup?.notify?.(tx, { root: closed, inbox: authorizedInbox, reason: "expired" });
}

/** An active holder accepts fresh positions without a chooser reservation.
 * On failure they need one for transfer; owner-bound rearms do not. */
async function suffixReservation(tx: Tx, root: InboxDelivery, suffix: InboxDelivery[]) {
  if (!suffix.length) return false;
  if (root.decisionReserved) return true;
  if (
    root.decisionState?.fallbackRootId ||
    root.decisionState?.missingFallback ||
    !suffix.some((row) => row.status === "awaiting_decision" && !row.inputRearmedAt && !row.taskId)
  )
    return false;
  if (!root.decisionKey) throw new RoutingRetry("decision_missing");
  assertDecisionGroupLocked(tx, root.decisionKey);
  const [other] = await tx
    .select({ id: d.id })
    .from(d)
    .where(sql`
      ${d.decisionKey} = ${root.decisionKey} AND ${d.id} <> ${root.id}
      AND ${d.decisionGroupId} IS NULL AND (${d.status} = 'awaiting_decision' OR ${d.decisionReserved})`)
    .limit(1);
  return !other;
}

async function lockedRecovery(tx: Tx, root: InboxDelivery) {
  if (!root.decisionKey) throw new RoutingRetry("decision_missing");
  await lockDecisionGroup(tx, root.decisionKey);
  const owner = decisionRoutingOutcome(root.decisionState);
  if (owner)
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, owner.taskId))
      .for(TASK_ROW_LOCK);
  const members = await lockLiveDecisionMembers(tx, root);
  const live = members.find((row) => row.id === root.id);
  if (
    live?.decisionState?.phase !== "failed" ||
    live.decisionReserved !== root.decisionReserved ||
    live.decisionState.fallbackRootId !== root.decisionState?.fallbackRootId ||
    live.destinationProjectId !== root.destinationProjectId ||
    live.inboxId !== root.inboxId ||
    decisionRoutingOutcome(live.decisionState)?.taskId !== owner?.taskId
  )
    throw new RoutingRetry("decision_group_changed");
  assertDecisionGroupLease(live, root.decisionClaimToken ?? "", await dueWorkTime(tx));
  const drained = await decisionProgress(tx, live, live.decisionState, "drained");
  const state = {
    ...live.decisionState,
    drainedThrough: drained.through,
    fallbackThrough: Math.max(live.decisionState.fallbackThrough, drained.through),
  };
  const runtime = await decisionProgress(tx, live, state, "runtime");
  state.runtimeThrough = runtime.through;
  const suffix = members
    .filter((row) => row.status !== "settled")
    .sort((a, b) => (a.decisionSequence ?? 0) - (b.decisionSequence ?? 0));
  return { live, state, suffix, more: runtime.more || drained.more };
}

/** Prove the non-live runs, independently of the first waiting sequence.
 * A full evidence page never proves anything past its last position. */
async function proveSuffix(
  tx: Tx,
  root: InboxDelivery,
  state: IntegrationDecisionGroup,
  suffix: InboxDelivery[],
) {
  let through = state.drainedThrough;
  for (const member of [...suffix, undefined]) {
    const next = member?.decisionSequence ?? state.nextSequence;
    through = skipExpiredDecisionSequences(state, through);
    if (through >= next) throw new RoutingRetry("decision_group_changed");
    if (next > through + 1) {
      const rows = await decisionProofPage(tx, root, through, next);
      if (rows.some((row) => row.status !== "settled"))
        throw new RoutingRetry("decision_group_changed");
      const end = rows.length === 64 ? rows.at(-1)?.decisionSequence : next - 1;
      if (!end) throw new RoutingRetry("decision_group_changed");
      state.expiredSequences = decisionSkips([
        ...(state.expiredSequences ?? []),
        [through + 1, end],
      ]);
      if (end < next - 1 || next !== state.nextSequence) return false;
    }
    through = next;
  }
  return true;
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
  const [first] = await db
    .select()
    .from(d)
    .where(liveDecisionMembers(root.id))
    .orderBy(asc(d.decisionSequence))
    .limit(1);
  if (
    !root.decisionReserved ||
    state.fallbackRootId ||
    !first ||
    first.inputRearmedAt ||
    first.status !== "awaiting_decision"
  ) {
    await db.transaction(async (tx) => {
      const { live, state: current, more, suffix } = await lockedRecovery(tx, root);
      if (suffix[0]?.id !== first?.id) throw new RoutingRetry("decision_group_changed");
      const end = current.nextSequence - 1;
      if (current.fallbackRootId && !current.missingFallback && current.fallbackThrough < end) {
        const [child] = await tx.select().from(d).where(eq(d.id, current.fallbackRootId));
        const link = child?.decisionState?.fallbackParent;
        if (
          !child?.decisionState ||
          child.accountId !== root.accountId ||
          child.decisionKey !== key ||
          child.decisionGeneration !== current.fallbackGeneration ||
          link?.id !== root.id ||
          link.generation !== root.decisionGeneration ||
          link.boundary !== current.nextSequence
        )
          throw new RoutingRetry("decision_group_changed");
        current.fallbackThrough = Math.max(
          current.fallbackThrough,
          Math.min(
            end,
            Math.max(child.decisionState.drainedThrough, child.decisionState.fallbackThrough),
          ),
        );
      }
      const waiting = current.fallbackThrough < end && !current.missingFallback;
      // A competing chooser can finish between polls. Reclaim only a free
      // slot; waiting for its release does not consume failure attempts.
      const reserved = await suffixReservation(tx, live, suffix);
      await tx
        .update(d)
        .set({
          decisionState: current,
          decisionReserved: reserved,
          ...(more || (reserved && !root.decisionReserved)
            ? { decisionDueAt: dbNow() }
            : waiting || suffix.length
              ? { decisionDueAt: new Date((await dueWorkTime(tx)).getTime() + 1000) }
              : // Retire only the parked poll under this lease. Releasing the token
                // here fences generic completion from resetting retry evidence.
                current.missingFallback
                ? { decisionDueAt: null, decisionClaimToken: null, decisionClaimUntil: null }
                : finishedDecisionGroupDemand),
        })
        .where(eq(d.id, root.id));
    });
    return;
  }
  if (state.replacementCutoff && root.status === "settled") {
    await db.transaction(async (tx) => {
      const access = await lockOriginalDestination(tx, {
        inbox,
        projectId: root.createProjectId ?? "",
        machineUserId: "",
        stage: "decision_activation",
        deferPrincipal: true,
      });
      const { live, state: current, suffix } = await lockedRecovery(tx, root);
      if (
        !current.replacementCutoff ||
        live.status !== "settled" ||
        suffix[0]?.id !== first.id ||
        suffix.some(
          (row) => row.taskId !== null || row.status !== "awaiting_decision" || row.inputRearmedAt,
        )
      )
        throw new RoutingRetry("decision_group_changed");
      if (await replacementOpen(tx, live)) {
        await tx.update(d).set({ decisionDueAt: d.decisionExpiresAt }).where(eq(d.id, live.id));
      } else
        await settleChooserExpiry(
          tx,
          live,
          current,
          suffix,
          "decision_expired",
          "refused" in access ? undefined : inbox,
        );
    });
    return;
  }
  const [original] = await db
    .select()
    .from(integrationInbox)
    .where(eq(integrationInbox.id, first.inboxId));
  if (!original || original.accountId !== root.accountId)
    throw new RoutingRetry("decision_fallback_missing");
  const source = effectiveInbox(original, first);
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
    if ("refused" in access && !state.replacementCutoff)
      throw new RoutingRetry("decision_fallback_authority");
    const { live, state: current, suffix } = await lockedRecovery(tx, root);
    const sequence = first.decisionSequence;
    if (
      !sequence ||
      suffix[0]?.id !== first.id ||
      !live.decisionReserved ||
      current.fallbackRootId ||
      suffix[0].inboxId !== first.inboxId
    )
      throw new RoutingRetry("decision_group_changed");
    if (current.replacementCutoff) {
      if (
        first.id !== live.id ||
        suffix.some((member) => member.taskId !== null || member.status !== "awaiting_decision")
      )
        throw new RoutingRetry("decision_group_changed");
      // A replacement reuses the already reserved head. A late notification
      // rolls the entire provisional choice back before cohort expiry.
      let reason = "decision_expired";
      if (await replacementOpen(tx, live)) {
        if ("refused" in access) reason = access.refused;
        else {
          const fresh = await planRouting(tx, live, { dryRun: false, inbox: source });
          if (fresh.decision === "created" && fresh.candidate && fresh.revision) {
            const candidate = fresh.candidate;
            const revision = fresh.revision;
            if (
              candidate.projectId !== plan.candidate?.projectId ||
              revision.runAsUserId !== plan.revision?.runAsUserId
            )
              throw new RoutingRetry("decision_fallback_authority");
            const choices = await spec.candidates(tx, source, candidate.projectId);
            const next: IntegrationDecisionGroup = {
              ...current,
              phase: "awaiting",
              failure: null,
              outcome: null,
              actor: null,
              renderRevision: current.renderRevision + 1,
            };
            const outcome = {
              kind: "new" as const,
              taskId: ulid(),
              loopId: candidate.loopId,
              revisionId: revision.id,
              subscriptionId: candidate.subscriptionId,
            };
            const permission = await spec.authorizeSelection(tx, {
              root: live,
              inbox: source,
              actor: source.actor,
              outcome,
            });
            if ("refused" in permission) reason = permission.refused;
            else {
              if (!choices.length) {
                next.phase = "selected";
                next.outcome = outcome;
                next.actor = source.actor;
                delete next.replacementCutoff;
              }
              try {
                await tx.transaction(async (choice) => {
                  await lockRoutingAccountPrefix(choice, [live.accountId]);
                  await lockDecisionGroup(choice, key);
                  await guardReplacement(choice, live);
                  const [installed] = await choice
                    .update(d)
                    .set({
                      decisionState: next,
                      decisionDueAt: choices.length ? live.decisionExpiresAt : dbNow(),
                    })
                    .where(and(eq(d.id, live.id), sql`${d.decisionExpiresAt}>clock_timestamp()`))
                    .returning();
                  if (!installed) throw new RoutingDeferred("decision_expiry_pending");
                  await spec.notify?.(choice, {
                    root: installed,
                    inbox: source,
                    reason: choices.length ? "held" : "selected",
                  });
                  await guardReplacement(choice, live);
                });
                return;
              } catch (error) {
                if (
                  !(error instanceof RoutingDeferred) ||
                  error.reason !== "decision_expiry_pending"
                )
                  throw error;
              }
            }
          } else reason = fresh.reason ?? "decision_selection_invalid";
        }
      }
      if (!(await replacementOpen(tx, live))) reason = "decision_expired";
      await settleChooserExpiry(
        tx,
        live,
        current,
        suffix,
        reason,
        "refused" in access ? undefined : source,
      );
      return;
    }
    if (
      suffix.some((row) => row.inputRearmedAt !== null || row.status !== "awaiting_decision") ||
      current.drainedThrough < sequence - 1 ||
      !(await proveSuffix(tx, live, current, suffix))
    ) {
      await tx
        .update(d)
        .set({ decisionState: current, decisionDueAt: dbNow() })
        .where(eq(d.id, root.id));
      return;
    }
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
            ...current,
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
        decisionState: {
          ...current,
          fallbackRootId: first.id,
          fallbackGeneration: live.decisionGeneration + 1,
        },
      })
      .where(eq(integrationInboxDeliveries.id, root.id));
    const next = initialDecisionGroup(spec.policy);
    next.fallbackParent = {
      id: live.id,
      generation: live.decisionGeneration,
      boundary: current.nextSequence,
    };
    next.nextSequence = current.nextSequence;
    next.drainedThrough = sequence - 1;
    next.runtimeThrough = sequence - 1;
    next.fallbackThrough = sequence - 1;
    next.expiredSequences = decisionSkips(current.expiredSequences, sequence);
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
