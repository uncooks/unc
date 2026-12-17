import { isMachineDelivery } from "./delivery-lane";
import { rotateMailClaim, retireParkedInput } from "./owed-input";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { clearChannelContext } from "./channel-context";
import {
  terminallyRemovePendingInput,
  pendingInputTerminalRemovalIdentity,
} from "@/server/engine/pending-input-outbox";
import {
  resetDecisionRuntimeInput,
  settleAbsentDecisionAssignment,
} from "./decision-runtime-order";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { TaskState } from "@/lib/task-state/state";
import {
  integrationInbox,
  integrationSubjects,
  integrationInboxDeliveries,
  integrationReceipts,
  pendingAgentInputs,
  projectLoopRevisions,
  projectLoops,
  projectSubscriptions,
  taskInputMailbox,
  taskSubscriptions,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { lockRoutingKeys, releaseRoutingClaim } from "./claims";
import { lockIntegrationSubject } from "./subject-lock";
import { forgeSubscriptionConfigSchema } from "../forge/contracts";
import { forgeSenderLinkingAvailable, loopNeedsLinkedSender } from "../forge/sender-linking";

function sameEventTypes(left: readonly string[] | null, right: readonly string[]): boolean {
  return (
    left !== null && left.length === right.length && left.every((type) => right.includes(type))
  );
}

/**
 * Whether the task holds a routed input needing a reservation or an undrained
 * mailbox entry: without one, a terminal close has no delivery to rearm.
 */
export function routedTerminalInputsExistSql(tx: Tx, taskId: string) {
  return sql<boolean>`(exists (${tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        sql`(${pendingAgentInputs.dispatchClaimedAt} is null or ${pendingAgentInputs.dispatchGuard}->>'staged'='true')`,
        sql`(${pendingAgentInputs.integrationDeliveryId} IS NOT NULL OR EXISTS (${tx
          .select({ accountId: integrationSubjects.accountId })
          .from(integrationSubjects)
          .where(
            and(
              eq(integrationSubjects.taskId, taskId),
              eq(integrationSubjects.pendingInputId, pendingAgentInputs.id),
            ),
          )}))`,
      ),
    )}) or exists (${tx
    .select({ id: taskInputMailbox.id })
    .from(taskInputMailbox)
    .where(and(eq(taskInputMailbox.taskId, taskId), isNull(taskInputMailbox.drainedAt)))}))`;
}

/** Task subscriptions a terminal close releases. */
function terminalReleasableClaims(taskId: string) {
  return and(
    eq(taskSubscriptions.taskId, taskId),
    inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
    sql`${taskSubscriptions.closureReason} IS DISTINCT FROM 'superseded'`,
  );
}

export function terminalReleasableClaimsExistSql(tx: Tx, taskId: string) {
  return sql<boolean>`exists (${tx
    .select({ id: taskSubscriptions.id })
    .from(taskSubscriptions)
    .where(terminalReleasableClaims(taskId))})`;
}

/** The caller holds the task row; all delivery locks precede the sorted business-key locks. */
export async function rearmIntegrationInputsOnTerminal(
  tx: Tx,
  taskId: string,
  /** The caller already probed `routedTerminalInputsExistSql` true in this transaction. */
  probed = false,
): Promise<void> {
  if (!probed) {
    const [routed] = await tx
      .select({ exists: routedTerminalInputsExistSql(tx, taskId) })
      .from(sql`(SELECT 1) AS routed_terminal_inputs`);
    if (!routed?.exists) return;
  }
  // Reserve the entire pending prefix while the owner is locked. A claimed
  // row retains its pending identity until an exact transport verdict.
  const mixed = await reserveMixedPrefix(tx, taskId);
  const pending = await tx
    .select()
    .from(pendingAgentInputs)
    .where(
      and(eq(pendingAgentInputs.taskId, taskId), isNull(pendingAgentInputs.dispatchClaimedAt)),
    );
  const mailbox = await tx
    .select()
    .from(taskInputMailbox)
    .where(and(eq(taskInputMailbox.taskId, taskId), isNull(taskInputMailbox.drainedAt)));
  const subjects = (
    await tx.select().from(integrationSubjects).where(eq(integrationSubjects.taskId, taskId))
  ).filter(
    (subject) =>
      pending.some((row) => row.id === subject.pendingInputId) ||
      mailbox.some((row) => row.id === subject.mailboxEntryId),
  );
  const ids = [
    ...new Set([
      ...subjects.flatMap((row) => (row.canonicalDeliveryId ? [row.canonicalDeliveryId] : [])),
      ...pending.flatMap((row) => (row.integrationDeliveryId ? [row.integrationDeliveryId] : [])),
      ...mailbox.flatMap((row) => (row.deliveryId ? [row.deliveryId] : [])),
    ]),
  ].sort();
  if (!ids.length) return;
  const deliveries = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(inArray(integrationInboxDeliveries.id, ids))
    .orderBy(integrationInboxDeliveries.id)
    .for("update");
  await lockTaskRoutingKeys(tx, taskId);
  for (const subject of subjects) await lockIntegrationSubject(tx, subject);
  for (const delivery of deliveries) {
    if (mixed && delivery.inputRearmedAt) continue;
    const inputs = pending.filter((row) => row.integrationDeliveryId === delivery.id);
    const entries = mailbox.filter((row) => row.deliveryId === delivery.id);
    if (!inputs.length && !entries.length) continue;
    const [inbox] = await tx
      .select()
      .from(integrationInbox)
      .where(eq(integrationInbox.id, delivery.inboxId));
    async function removeInputs() {
      for (const row of inputs)
        await terminallyRemovePendingInput(tx, {
          identity: pendingInputTerminalRemovalIdentity(row),
          reason: "task_terminal",
        });
    }
    // A coordinator input is one recipient, not ownership of a shared delivery.
    // Only the machine can settle the delivery after all recipients finish.
    if (inbox && isMachineDelivery(inbox)) {
      await removeInputs();
      for (const entry of entries) {
        const { closeMachineSlot } = await import("../forge/machine-progress");
        await closeMachineSlot(tx, delivery.id, taskId, entry.id);
      }
      if (entries.length)
        await tx
          .update(taskInputMailbox)
          .set({ drainedAt: dbNow(), dueAt: null })
          .where(
            inArray(
              taskInputMailbox.id,
              entries.map((e) => e.id),
            ),
          );
      continue;
    }
    const entry = entries[0];
    const obligation = entry?.presentation?.obligation;
    if (
      mixed &&
      !inputs.length &&
      delivery.pendingInputId &&
      (
        await tx
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, delivery.pendingInputId))
      ).length
    )
      continue;
    const reopenAuthority = obligation
      ? !!inbox
      : inbox !== undefined &&
        inbox.reopenAuthority &&
        !subjects.some(
          (subject) =>
            subject.provider === inbox.provider &&
            subject.connectionKey === inbox.connectionKey &&
            subject.subjectKey === inbox.subjectKey &&
            !subject.reopenAuthority,
        );
    await tx
      .update(integrationInboxDeliveries)
      .set({
        status: reopenAuthority ? "pending" : "settled",
        decision: reopenAuthority ? null : "ignored",
        reason: reopenAuthority ? null : "context_only",
        settledAt: reopenAuthority ? null : dbNow(),
        pendingInputId: null,
        inputRearmedAt:
          reopenAuthority &&
          (mixed ||
            inbox?.eventClass === "input_mutation" ||
            delivery.decisionSequence ||
            (inbox?.provider === "slack" && inputs.length > 0 && !entries.length))
            ? dbNow()
            : null,
        dueAt: reopenAuthority ? dbNow() : null,
        claimToken: null,
        claimUntil: null,
        retryAttempts: 0,
        retryGaveUpAt: null,
        retryNotBefore: null,
        retryFirstFailedAt: null,
        retryLastError: null,
        routingTrace: [
          ...delivery.routingTrace.slice(-62),
          {
            step: reopenAuthority ? "requeued" : "settlement",
            reason: reopenAuthority ? "owner_closed_before_delivery" : "context_only",
          },
        ],
      })
      .where(eq(integrationInboxDeliveries.id, delivery.id));
    if (reopenAuthority)
      wakeDueWorkJobs([obligation ? "staged-forge-inbox-delivery" : "integration-inbox-delivery"]);
    if (delivery.receiptId)
      await tx
        .update(integrationReceipts)
        .set({
          decision: reopenAuthority ? null : "ignored",
          reason: reopenAuthority ? null : "context_only",
          updatedAt: dbNow(),
        })
        .where(eq(integrationReceipts.id, delivery.receiptId));
    await removeInputs();
    if (reopenAuthority) for (const input of inputs) await resetDecisionRuntimeInput(tx, input);
    for (const subject of subjects) {
      if (
        !inputs.some((row) => row.id === subject.pendingInputId) &&
        !entries.some((row) => row.id === subject.mailboxEntryId)
      )
        continue;
      await tx
        .update(integrationSubjects)
        .set({
          pendingInputId: null,
          mailboxEntryId: obligation && reopenAuthority ? entry.id : null,
          updatedAt: dbNow(),
        })
        .where(
          and(
            eq(integrationSubjects.accountId, subject.accountId),
            eq(integrationSubjects.provider, subject.provider),
            eq(integrationSubjects.connectionKey, subject.connectionKey),
            eq(integrationSubjects.subjectKey, subject.subjectKey),
          ),
        );
      // Each mixed obligation clears its own delivery above. Touching the
      // canonical delivery again can erase a separately claimed predecessor
      // and recheck its attachment FKs under the terminal task lock.
      if (!mixed && subject.canonicalDeliveryId && subject.canonicalDeliveryId !== delivery.id)
        await tx
          .update(integrationInboxDeliveries)
          .set({ pendingInputId: null })
          .where(eq(integrationInboxDeliveries.id, subject.canonicalDeliveryId));
    }
    if (mixed && entry) {
      if (!reopenAuthority) await retireParkedInput(tx, delivery.id);
      else {
        await tx
          .update(taskInputMailbox)
          .set({ dueAt: null, claimUntil: null, claimToken: null })
          .where(eq(taskInputMailbox.id, entry.id));
      }
      continue;
    }
    await tx
      .delete(taskInputMailbox)
      .where(
        and(
          eq(taskInputMailbox.taskId, taskId),
          eq(taskInputMailbox.deliveryId, delivery.id),
          isNull(taskInputMailbox.drainedAt),
        ),
      );
    if (entries.length) wakeDueWorkJobs(["integration-mailbox-drain"]);
  }
}

export async function releaseRoutingClaimsOnTerminal(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  state: TaskState,
  now: Date,
  /** Applicability the caller probed in this transaction. */
  facts?: { routedInputs: boolean; releasableClaims: boolean; channelContext?: boolean },
): Promise<void> {
  if (facts?.routedInputs !== false)
    await rearmIntegrationInputsOnTerminal(tx, task.id, facts?.routedInputs === true);
  if (facts?.routedInputs !== false) {
    await tx.execute(sql`update task_input_mailbox m set presentation=jsonb_set(presentation,'{obligation,expiresAt}',to_jsonb(to_char((${now.toISOString()}::timestamptz + make_interval(days=>coalesce((r.config#>>'{afterClose,ttlDays}')::int,0))) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      from project_loop_revisions r where m.task_id=${task.id} and m.presentation#>>'{obligation,revisionId}'=r.id::text
      and m.presentation#>>'{obligation,expiresAt}' is null and m.drained_at is null`);
  }
  if (state.outcome !== "success") await settleAbsentDecisionAssignment(tx, task);
  if (facts?.releasableClaims === false) {
    if (facts.channelContext !== false) await clearChannelContext(tx, { taskId: task.id });
    return;
  }
  const eligible = terminalReleasableClaims(task.id);
  const discovered = await tx
    .select({
      id: taskSubscriptions.id,
      scope: taskSubscriptions.keyScope,
      key: taskSubscriptions.key,
    })
    .from(taskSubscriptions)
    .where(eligible);
  await lockRoutingKeys(tx, discovered);
  if (!discovered.length) {
    if (facts?.channelContext !== false) await clearChannelContext(tx, { taskId: task.id });
    return;
  }
  // Discovery provides keys, not closure authority. Retirement can commit while keys wait.
  const claims = await tx
    .select({ claim: taskSubscriptions, config: projectLoopRevisions.config })
    .from(taskSubscriptions)
    .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, taskSubscriptions.loopRevisionId))
    .where(
      and(
        eligible,
        inArray(
          taskSubscriptions.id,
          discovered.map((claim) => claim.id),
        ),
      ),
    )
    .orderBy(taskSubscriptions.id)
    .for("update", { of: taskSubscriptions });
  for (const { claim, config } of claims) {
    await applyTerminalClosureToClaim(tx, claim, config, state, now);
  }
  if (facts?.channelContext !== false) await clearChannelContext(tx, { taskId: task.id });
}

/** Shared closure policy for claims installed before or after the task closes. */
export async function applyTerminalClosureToClaim(
  tx: Tx,
  claim: typeof taskSubscriptions.$inferSelect,
  config: (typeof projectLoopRevisions.$inferSelect)["config"],
  state: Pick<TaskState, "outcome" | "transitionId">,
  now: Date,
): Promise<void> {
  const withinHardLimit = !claim.hardExpiresAt || claim.hardExpiresAt > now;
  const reopenable =
    withinHardLimit &&
    claim.purpose === "continuation" &&
    state.outcome === "success" &&
    config.afterClose.mode === "reopen" &&
    config.afterClose.ttlDays > 0;
  if (reopenable) await rotateMailClaim(tx, claim.taskId, claim.id, claim.generation);
  await tx
    .update(taskSubscriptions)
    .set({
      status: reopenable ? "reopenable" : "closed",
      closedAt: now,
      closedEventId: state.transitionId,
      closureReason: state.outcome,
      expiresAt: reopenable
        ? new Date(
            Math.min(
              now.getTime() + config.afterClose.ttlDays * 86_400_000,
              claim.hardExpiresAt?.getTime() ?? Infinity,
            ),
          )
        : null,
      generation: claim.generation + 1,
    })
    .where(
      and(
        eq(taskSubscriptions.id, claim.id),
        eq(taskSubscriptions.generation, claim.generation),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
        sql`${taskSubscriptions.closureReason} IS DISTINCT FROM 'superseded'`,
      ),
    );
}

/** Every canonical reopen fences provenance keys, including stop/zero-TTL revisions. */
export async function lockTaskRoutingKeys(
  tx: Tx,
  taskId: string,
  extra: import("@/server/db/json-types").IntegrationScopedKey[] = [],
): Promise<void> {
  const claims = await tx
    .select()
    .from(taskSubscriptions)
    .where(eq(taskSubscriptions.taskId, taskId));
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  const [revision] = task?.loopRevisionId
    ? await tx
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, task.loopRevisionId))
    : [];
  const provenance =
    revision && task?.integrationDedupeKey
      ? [
          { scope: `loop:${revision.loopId}`, key: task.integrationDedupeKey },
          { scope: `dedupe:loop:${revision.loopId}`, key: task.integrationDedupeKey },
        ]
      : [];
  await lockRoutingKeys(tx, [
    ...claims.map((claim) => ({ scope: claim.keyScope, key: claim.key })),
    ...provenance,
    ...extra,
  ]);
}

/**
 * Called under the task and sorted key fences. Parent fences never wait: publication owns
 * parents before keys. A visible parent skipped by the fence aborts the entire owner for retry.
 * A successful SHARE fence holds the checked publication through reconstruction, even when
 * retention has removed every earlier claim. Immutable revisions alone are not authority.
 */
async function currentBusinessSubscription(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  revision: typeof projectLoopRevisions.$inferSelect,
  claims: (typeof taskSubscriptions.$inferSelect)[],
) {
  const frozen = revision.config;
  if (
    frozen.action !== "create" ||
    !frozen.dedupeKeyTemplate?.trim() ||
    revision.projectId !== task.projectId
  )
    return;
  const [head] = await tx
    .select()
    .from(projectLoops)
    .where(and(eq(projectLoops.id, revision.loopId), eq(projectLoops.projectId, task.projectId)))
    .for("share", { skipLocked: true });
  if (!head) {
    const [visible] = await tx
      .select({ id: projectLoops.id })
      .from(projectLoops)
      .where(and(eq(projectLoops.id, revision.loopId), eq(projectLoops.projectId, task.projectId)));
    if (visible) throw new LifecyclePolicyBusyError();
    return;
  }
  if (!head.currentRevisionId || !head.enabled || head.deletedAt) return;
  const [subscription] = await tx
    .select()
    .from(projectSubscriptions)
    .where(
      and(
        eq(projectSubscriptions.loopId, head.id),
        eq(projectSubscriptions.projectId, head.projectId),
        eq(projectSubscriptions.accountId, head.accountId),
      ),
    )
    .for("share", { skipLocked: true });
  if (!subscription) {
    const [visible] = await tx
      .select({ id: projectSubscriptions.id })
      .from(projectSubscriptions)
      .where(
        and(
          eq(projectSubscriptions.loopId, head.id),
          eq(projectSubscriptions.projectId, head.projectId),
          eq(projectSubscriptions.accountId, head.accountId),
        ),
      );
    if (visible) throw new LifecyclePolicyBusyError();
    return;
  }
  if (!subscription.enabled) return;
  const [current] = await tx
    .select()
    .from(projectLoopRevisions)
    .where(eq(projectLoopRevisions.id, head.currentRevisionId));
  if (
    !current ||
    current.loopId !== revision.loopId ||
    current.projectId !== task.projectId ||
    current.config.action !== "create"
  )
    return;
  const policy = current.config;
  if (
    policy.dedupeKeyTemplate !== frozen.dedupeKeyTemplate ||
    policy.followups.repeats.enabled !== frozen.followups.repeats.enabled ||
    policy.afterClose.mode !== frozen.afterClose.mode ||
    policy.afterClose.ttlDays !== frozen.afterClose.ttlDays ||
    policy.trigger.provider !== frozen.trigger.provider ||
    policy.trigger.connectionKey !== frozen.trigger.connectionKey ||
    !sameEventTypes(policy.trigger.eventTypes, frozen.trigger.eventTypes) ||
    subscription.provider !== frozen.trigger.provider ||
    subscription.connectionKey !== frozen.trigger.connectionKey ||
    !sameEventTypes(subscription.eventTypes, frozen.trigger.eventTypes) ||
    claims.some(
      (claim) =>
        claim.accountId !== subscription.accountId ||
        claim.projectId !== subscription.projectId ||
        (claim.projectSubscriptionId !== null && claim.projectSubscriptionId !== subscription.id) ||
        claim.loopId !== revision.loopId ||
        claim.loopRevisionId !== revision.id ||
        claim.triggerProvider !== frozen.trigger.provider ||
        claim.triggerConnectionKey !== frozen.trigger.connectionKey ||
        !sameEventTypes(claim.triggerEventTypes, frozen.trigger.eventTypes),
    )
  )
    return;
  const provider = subscription.provider;
  if (
    (provider === "github" || provider === "gitlab") &&
    loopNeedsLinkedSender(provider, subscription.eventTypes)
  ) {
    const config = forgeSubscriptionConfigSchema.safeParse(subscription.authorityConfig);
    if (
      config.success &&
      !(await forgeSenderLinkingAvailable(tx, {
        accountId: subscription.accountId,
        provider,
        host: config.data.repository.host,
      }))
    )
      return;
  }
  return subscription;
}

export async function reactivateRoutingClaimsOnReopen(tx: Tx, taskId: string): Promise<void> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) return;
  const claims = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.taskId, taskId),
        eq(taskSubscriptions.purpose, "continuation"),
        eq(taskSubscriptions.status, "reopenable"),
      ),
    );
  const [revision] = task.loopRevisionId
    ? await tx
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, task.loopRevisionId))
    : [];
  const provenanceKeys =
    revision && task.integrationDedupeKey
      ? [
          { scope: `loop:${revision.loopId}`, key: task.integrationDedupeKey },
          { scope: `dedupe:loop:${revision.loopId}`, key: task.integrationDedupeKey },
        ]
      : [];
  await lockTaskRoutingKeys(tx, taskId, provenanceKeys);
  for (const claim of claims) {
    if (claim.hardExpiresAt && claim.hardExpiresAt <= (await dueWorkTime(tx))) {
      await releaseRoutingClaim(tx, claim.id, "hard_expired");
      continue;
    }
    // Business continuations share the current-publication gate with dedupe reconstruction.
    if (claim.keyScope.startsWith("loop:") || claim.keyScope.startsWith("dedupe:loop:")) continue;
    const [channel] = claim.channelId
      ? await tx.select().from(taskChannels).where(eq(taskChannels.id, claim.channelId))
      : [];
    if (claim.channelId && (!channel || channel.status === "closed")) {
      await tx
        .update(taskSubscriptions)
        .set({
          status: "closed",
          closureReason: "channel_closed",
          expiresAt: null,
          generation: claim.generation + 1,
        })
        .where(eq(taskSubscriptions.id, claim.id));
      continue;
    }
    const [other] = await tx
      .select({ taskId: taskSubscriptions.taskId })
      .from(taskSubscriptions)
      .where(
        and(
          eq(taskSubscriptions.accountId, claim.accountId),
          eq(taskSubscriptions.keyScope, claim.keyScope),
          eq(taskSubscriptions.key, claim.key),
          inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
          sql`${taskSubscriptions.taskId} <> ${taskId}`,
        ),
      );
    if (!other) await rotateMailClaim(tx, taskId, claim.id, claim.generation);
    await tx
      .update(taskSubscriptions)
      .set(
        other
          ? { status: "closed", closureReason: "superseded", generation: claim.generation + 1 }
          : {
              status: "open",
              closedAt: null,
              closedEventId: null,
              closureReason: null,
              expiresAt: claim.hardExpiresAt,
              generation: claim.generation + 1,
            },
      )
      .where(eq(taskSubscriptions.id, claim.id));
  }
  if (!revision || !task.integrationDedupeKey || revision.config.action !== "create") return;
  const key = task.integrationDedupeKey;
  const provenanceClaims = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.taskId, taskId),
        inArray(taskSubscriptions.keyScope, [
          `loop:${revision.loopId}`,
          `dedupe:loop:${revision.loopId}`,
        ]),
        eq(taskSubscriptions.key, key),
      ),
    );
  // Either namespace can retain retirement, but the publication fence is authoritative
  // even when retention has deleted both namespaces and all delivery provenance.
  if (provenanceClaims.some((claim) => claim.closureReason === "superseded")) return;
  const subscription = await currentBusinessSubscription(tx, task, revision, provenanceClaims);
  if (!subscription) {
    for (const claim of provenanceClaims)
      if (claim.status !== "closed") await releaseRoutingClaim(tx, claim.id, "policy_not_current");
    return;
  }
  const [other] = await tx
    .select({ taskId: taskSubscriptions.taskId })
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.accountId, subscription.accountId),
        inArray(
          taskSubscriptions.keyScope,
          provenanceKeys.map((entry) => entry.scope),
        ),
        eq(taskSubscriptions.key, key),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
        sql`${taskSubscriptions.taskId} <> ${taskId}`,
      ),
    );
  if (other) {
    for (const claim of provenanceClaims)
      if (claim.closureReason !== "superseded")
        await releaseRoutingClaim(tx, claim.id, "superseded");
    return;
  }
  const trigger = revision.config.trigger;
  const base = {
    accountId: subscription.accountId,
    projectId: task.projectId,
    taskId,
    projectSubscriptionId: subscription.id,
    loopId: revision.loopId,
    loopRevisionId: revision.id,
    triggerProvider: trigger.provider,
    triggerConnectionKey: trigger.connectionKey,
    triggerEventTypes: trigger.eventTypes,
    followupRow: "repeats" as const,
    key,
    acceptance: { eventTypes: trigger.eventTypes },
  };
  for (const purpose of ["dedupe", "continuation"] as const) {
    const keyScope =
      purpose === "dedupe" ? `loop:${revision.loopId}` : `dedupe:loop:${revision.loopId}`;
    const [own] = await tx
      .select()
      .from(taskSubscriptions)
      .where(
        and(
          eq(taskSubscriptions.taskId, taskId),
          eq(taskSubscriptions.keyScope, keyScope),
          eq(taskSubscriptions.key, key),
          eq(taskSubscriptions.purpose, purpose),
        ),
      );
    if (own?.status === "open") continue;
    if (own)
      await tx
        .update(taskSubscriptions)
        .set({
          status: "open",
          projectSubscriptionId: subscription.id,
          closedAt: null,
          closedEventId: null,
          closureReason: null,
          expiresAt: null,
          generation: own.generation + 1,
        })
        .where(eq(taskSubscriptions.id, own.id));
    else
      await tx
        .insert(taskSubscriptions)
        .values({ ...base, purpose, keyScope, status: "open" })
        .onConflictDoNothing();
  }
}

async function reserveMixedPrefix(tx: Tx, taskId: string) {
  const [mixed] = await tx
    .select({ id: taskInputMailbox.id })
    .from(taskInputMailbox)
    .where(
      and(
        eq(taskInputMailbox.taskId, taskId),
        sql`${taskInputMailbox.presentation}->'obligation' is not null and (drained_at is null or exists(select from pending_agent_inputs where task_id=${taskId} and integration_delivery_id=task_input_mailbox.delivery_id))`,
      ),
    )
    .limit(1);
  if (!mixed) return false;
  const prefix = await tx
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        eq(pendingAgentInputs.kind, "integration_delivery"),
      ),
    )
    .orderBy(pendingAgentInputs.createdAt, pendingAgentInputs.id);
  if (!prefix.length) return true;
  const [first] = await tx
    .select()
    .from(taskInputMailbox)
    .where(and(eq(taskInputMailbox.taskId, taskId), isNull(taskInputMailbox.drainedAt)))
    .orderBy(taskInputMailbox.sequence)
    .limit(1);
  let sequence = Math.min(first?.sequence ?? 0, 0) - prefix.length;
  for (const pending of prefix) {
    const deliveryId = pending.integrationDeliveryId;
    if (!deliveryId) continue;
    const [delivery] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(
        and(
          eq(integrationInboxDeliveries.id, deliveryId),
          eq(integrationInboxDeliveries.taskId, taskId),
        ),
      );
    if (delivery?.status !== "settled" || delivery.pendingInputId !== pending.id) continue;
    const slot = {
      taskId,
      deliveryId,
      sequence: sequence++,
      drainedAt: null,
      dueAt: null,
      claimToken: null,
      claimUntil: null,
    };
    await tx
      .insert(taskInputMailbox)
      .values({ ...slot, payload: pending.payload, sender: {} })
      .onConflictDoUpdate({
        target: [taskInputMailbox.taskId, taskInputMailbox.deliveryId],
        set: slot,
      });
  }
  return true;
}
