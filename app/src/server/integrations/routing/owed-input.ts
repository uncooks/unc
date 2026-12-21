import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { exactTuple } from "./staged-repair";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  integrationInboxDeliveries as deliveries,
  integrationSubjects as subjects,
  taskInputMailbox as mail,
  taskSubscriptions,
  taskStates,
  tasks,
  pendingAgentInputs,
  projectLoopRevisions,
  type PendingInputDispatchGuard,
  type ForgeMailObligation,
  type ForgeTargetAdoption,
  taskFollowupCycleOwners as cycles,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { ownerMachineUserId } from "./owner-principal";
import { getIntegrationProvider, type InboxDelivery, type InboxOccurrence } from "./registry";
import { loadEffectiveInbox } from "./occurrence-preparation";
import { RoutingRefusal, RoutingRetry, RoutingDeferred } from "./settlement-errors";
import {
  checkFrozenForgeDestination,
  checkFrozenForgeCandidateRoute,
  lockRemoteRouting,
  remoteRoutingEvidence,
} from "../forge/remote-routing";
import { prepareRoutingWitness, authorizeRoutingActor, withEffectiveActor } from "./eligibility";
import { subjectRoutingBasis } from "./subject-basis";
import { routingCloseEligibility } from "./lifecycle-eligibility";

const registry = globalThis as typeof globalThis & { __uncForgeMailHold?: Set<string> };
export function holdForgeMailForE2e(taskId: string, hold: boolean) {
  if (!e2eFixturesEnabled()) throw Error("E2E only");
  const held = (registry.__uncForgeMailHold ??= new Set());
  if (hold) held.add(taskId);
  else held.delete(taskId);
}

type Slot = typeof mail.$inferSelect;
export async function lockReplacementSlot(
  tx: Tx,
  taskId: string,
  guard: PendingInputDispatchGuard | null,
) {
  if (guard?.kind !== "integration_input" || !guard.slotId) return;
  const [slot] = await tx
    .select()
    .from(mail)
    .where(
      and(
        eq(mail.id, guard.slotId),
        eq(mail.deliveryId, guard.deliveryId),
        eq(mail.taskId, taskId),
      ),
    )
    .for("update");
  return slot;
}

export async function retainMailAdmission(
  tx: Tx,
  input: {
    taskId: string;
    delivery: InboxDelivery;
    mailboxId: string;
    revisionId: string;
    claimId?: string | null;
    originalId?: string;
    originalUserId?: string;
    reopen?: boolean;
    replacementSlot?: Slot;
    correctionSource?: InboxOccurrence;
    targetAdoption?: ForgeTargetAdoption;
  },
  inbox: InboxOccurrence,
  staged?: InboxOccurrence,
) {
  if (!input.originalUserId) throw new RoutingRefusal("context_only");
  const originalId = input.originalId ?? input.delivery.id;
  const [original] = input.originalId
    ? await tx.select().from(deliveries).where(eq(deliveries.id, originalId))
    : [input.delivery];
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, input.taskId));
  const [entry] = await tx
    .select()
    .from(mail)
    .where(
      and(
        eq(mail.id, input.mailboxId),
        eq(mail.taskId, input.taskId),
        eq(mail.deliveryId, input.delivery.id),
      ),
    )
    .for("update");
  if (!state || !original || !entry?.presentation) throw new RoutingRetry("mailbox_changed");
  const [claim] = input.claimId
    ? await tx
        .select()
        .from(taskSubscriptions)
        .where(
          and(eq(taskSubscriptions.id, input.claimId), eq(taskSubscriptions.taskId, input.taskId)),
        )
    : [];
  if (input.claimId && !claim) throw new RoutingRefusal("owner_unauthorized");
  const previous = input.replacementSlot;
  const obligation: ForgeMailObligation = {
    ...(previous?.presentation?.obligation ?? {
      originalId,
      originalUserId: input.originalUserId,
      revisionId: input.revisionId,
      subscriptionId:
        claim?.projectSubscriptionId ??
        original.selectedSubscriptionId ??
        original.candidates.find((c) => c.revisionId === input.revisionId)?.subscriptionId ??
        null,
      acceptedAt: (await dueWorkTime(tx)).toISOString(),
      acceptedCycle: state.cycle,
      cycle: state.cycle,
      reopen: input.reopen ?? inbox.reopenAuthority,
      ...(claim
        ? {
            claim: {
              id: claim.id,
              generation: claim.generation,
              key: claim.key,
              keyScope: claim.keyScope,
              channelId: claim.channelId,
            },
          }
        : {}),
    }),
    subjectRevision: inbox.subjectRevision,
    stagedSource: staged?.accessTarget,
    stagedActor: staged?.actor,
  };
  if (!previous && !claim && input.originalId && input.correctionSource) {
    const source = input.correctionSource;
    if (source.id !== original.inboxId || source.subjectKey !== inbox.subjectKey)
      throw new RoutingRetry("subject_changed");
    obligation.targetProof = await correctionTarget(
      tx,
      entry,
      obligation,
      source,
      input.targetAdoption,
    );
  }
  if (previous) {
    // Transfer the new payload into the existing order slot, not the queue tail.
    await tx.delete(mail).where(eq(mail.id, entry.id));
    await tx
      .update(mail)
      .set({
        deliveryId: entry.deliveryId,
        payload: entry.payload,
        sender: entry.sender,
        sourceChannelIds: entry.sourceChannelIds,
        presentation: { ...entry.presentation, obligation },
        drainedAt: null,
        dueAt: entry.dueAt,
        claimToken: null,
        claimUntil: null,
        retryAttempts: 0,
        retryNotBefore: null,
        retryGaveUpAt: null,
      })
      .where(eq(mail.id, previous.id));
    const { linkDeliveryAttachments } = await import("./attachments");
    await linkDeliveryAttachments(tx, entry.deliveryId, { mailboxEntryId: previous.id });
    return previous.id;
  }
  await tx
    .update(mail)
    .set({
      presentation: { ...entry.presentation, obligation },
      ...(e2eFixturesEnabled() && registry.__uncForgeMailHold?.has(entry.taskId)
        ? { dueAt: sql`clock_timestamp()+interval '1 day'` }
        : {}),
    })
    .where(eq(mail.id, entry.id));
  return entry.id;
}

export async function owedTaskId(tx: Tx, deliveryId: string) {
  const [entry] = await tx
    .select({ taskId: mail.taskId })
    .from(mail)
    .where(and(eq(mail.deliveryId, deliveryId), isNull(mail.drainedAt)));
  return entry?.taskId ?? null;
}

// A retained credential-key subject may belong to a different delivery
// from the edit occupying the slot. Verify the canonical key on the result.
export const canonicalSubjectTuple = (
  id: string,
) => sql`ctid=(select case when canonical_delivery_id=${id} then ctid end
  from integration_subjects where canonical_delivery_id >= (select ${id}::uuid)
  order by canonical_delivery_id limit 1)`;

/** Local, under the task fence. A subject pointer can already belong to a newer correction. */
export async function retireParkedInput(
  tx: Tx,
  deliveryId: string,
  rearmedTaskId?: string | null,
  exhausted?: { entry: Slot; canonical?: string | null },
) {
  const [entry] = await tx
    .update(mail)
    .set({ drainedAt: dbNow(), dueAt: null, claimToken: null, claimUntil: null })
    .where(
      and(
        eq(mail.deliveryId, deliveryId),
        isNull(mail.drainedAt),
        exhausted
          ? and(
              exactTuple(sql`task_input_mailbox`, exhausted.entry.id),
              eq(mail.id, exhausted.entry.id),
              eq(mail.taskId, exhausted.entry.taskId),
            )
          : undefined,
      ),
    )
    .returning();
  if (!entry) {
    if (exhausted) throw new RoutingRetry("mailbox_changed");
    if (rearmedTaskId) await wakeScalarSuccessors(tx, rearmedTaskId);
    return;
  }
  const pointer = and(eq(subjects.taskId, entry.taskId), eq(subjects.mailboxEntryId, entry.id));
  const canonical =
    entry.presentation?.obligation?.originalId ?? exhausted?.canonical ?? deliveryId;
  await tx
    .update(subjects)
    .set({ mailboxEntryId: null, updatedAt: dbNow() })
    .where(
      and(
        pointer,
        exhausted
          ? and(canonicalSubjectTuple(canonical), eq(subjects.canonicalDeliveryId, canonical))
          : undefined,
      ),
    );
  await wakeMailHead(tx, entry.taskId, !!exhausted);
}

export async function wakeMailHead(tx: Tx, taskId: string, stagedExhaustion = false) {
  // Verify the exact FIFO owner after seeking the partial (task, sequence) index.
  if (stagedExhaustion)
    await tx.execute(sql`with head as materialized (
    select case when task_id=${taskId} then delivery_id end delivery_id from task_input_mailbox
    where task_id >= (select ${taskId}::text) and drained_at is null order by task_id,sequence limit 1)
    update integration_inbox_deliveries set due_at=${dbNow()} where input_rearmed_at is not null and status='pending' and claim_token is null
    and id=(select delivery_id from head)
    and ctid=(select ctid from integration_inbox_deliveries where id>=(select delivery_id from head) order by id limit 1)
    returning id`);
  else
    await tx.execute(
      sql`update integration_inbox_deliveries set due_at=${dbNow()} where input_rearmed_at is not null and status='pending' and claim_token is null and id=(select delivery_id from task_input_mailbox where task_id=${taskId} and drained_at is null order by sequence limit 1)`,
    );
  wakeDueWorkJobs([
    "integration-mailbox-drain",
    "staged-forge-mailbox",
    "integration-inbox-delivery",
    "staged-forge-inbox-delivery",
  ]);
}

export function scalarRequeueSql(guard: import("drizzle-orm").SQL) {
  return sql`(${guard}->>'scalarRequeue' is not distinct from 'true')`;
}

export async function wakeScalarSuccessors(tx: Tx, taskId: string) {
  const resumed = await tx.execute(
    sql`update integration_inbox_deliveries set due_at=date_trunc('milliseconds',now()) where status='pending' and claim_token is null and failure_owner_task_id=${taskId} and routing_trace @> '[{"step":"deferred","reason":"scalar_predecessor"}]'::jsonb returning id`,
  );
  if (resumed.rows.length) wakeDueWorkJobs(["staged-forge-inbox-delivery"]);
  return resumed.rows.length > 0;
}

/** Scalar recovery owns legacy or cleared sends until disposition. */
export async function deferUnresolvedScalarPrefix(tx: Tx, taskId: string) {
  const proven = await tx
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        sql`coalesce(${pendingAgentInputs.dispatchGuard}#>>'{prior,verdict}',${pendingAgentInputs.dispatchGuard}#>>'{attempt,verdict}') is not null`,
      ),
    )
    .for("update");
  if (proven.length) {
    const { applyPriorVerdict } = await import("@/server/engine/input-transport");
    for (const row of proven) await applyPriorVerdict(tx, row, true);
  }
  if (await hasUnresolvedScalarPrefix(tx, taskId)) throw new RoutingDeferred("scalar_predecessor");
}

async function hasUnresolvedScalarPrefix(tx: Tx, taskId: string) {
  const result = await tx.execute(sql`select 1 from pending_agent_inputs p
 where p.task_id=${taskId} and p.kind='integration_delivery' and p.integration_delivery_id is not null
 and (${scalarRequeueSql(sql`p.dispatch_guard`)} or p.dispatch_guard->>'kind' is distinct from 'integration_input' or
      (p.dispatch_guard->>'staged'='false' and (p.dispatch_guard->'prior' is not null or
       (p.dispatch_claimed_at is null and p.dispatch_guard#>>'{attempt,phase}'='possible_send') or (p.dispatch_claimed_at is not null and p.dispatch_guard#>>'{attempt,attemptId}' is distinct from p.delivery_attempt_id))))
 union all
 select 1 from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id
 where d.task_id=${taskId} and i.provider='slack' and d.status<>'settled'
   and d.input_rearmed_at is not null and d.decision_sequence is null
   and not exists(select from task_input_mailbox m where m.task_id=d.task_id and m.delivery_id=d.id and m.drained_at is null)
 limit 1`);
  return result.rows.length > 0;
}

/** Disposition wakes unclaimed successors. Hold the same task fence through
 * claim release so a disposition during the lease cannot miss its wake. */
export async function recheckScalarDeferral(tx: Tx, claim: InboxDelivery) {
  if (!claim.claimToken) return null;
  const [owner] = await tx
    .select({ id: tasks.id })
    .from(deliveries)
    .innerJoin(tasks, eq(tasks.id, deliveries.failureOwnerTaskId))
    .where(and(eq(deliveries.id, claim.id), eq(deliveries.claimToken, claim.claimToken)))
    .for(TASK_ROW_LOCK, { of: tasks });
  if (!owner || (await hasUnresolvedScalarPrefix(tx, owner.id))) return null;
  wakeDueWorkJobs(["staged-forge-inbox-delivery"]);
  return { next: await dueWorkTime(tx), preserveRetry: true };
}

export async function checkMailPosition(tx: Tx, taskId: string, deliveryId: string) {
  const [head] = await tx
    .select()
    .from(mail)
    .where(and(eq(mail.taskId, taskId), isNull(mail.drainedAt)))
    .orderBy(mail.sequence)
    .limit(1);
  if (head && head.deliveryId !== deliveryId) throw new RoutingDeferred("mailbox_predecessor");
  return head;
}

export async function prepareMailAuthority(
  db: AppDb,
  entry: Slot,
  prepare = prepareRoutingWitness,
) {
  const basis = entry.presentation?.obligation;
  if (
    !basis ||
    (basis.targetProof &&
      (basis.targetProof.slotId !== entry.id ||
        basis.targetProof.originalId !== basis.originalId ||
        basis.targetProof.taskId !== entry.taskId))
  )
    throw new RoutingRefusal("owner_unauthorized");
  const [original] = await db.select().from(deliveries).where(eq(deliveries.id, basis.originalId));
  const source = original && (await loadEffectiveInbox(db, original));
  if (!source || original.taskId !== entry.taskId || !original.destinationProjectId)
    throw new RoutingRefusal("owner_unauthorized");
  const projectId = original.destinationProjectId;
  const inputs = [source];
  let presented = source;
  if (entry.deliveryId !== original.id) {
    const [winner] = await db.select().from(deliveries).where(eq(deliveries.id, entry.deliveryId));
    const edit = winner && (await loadEffectiveInbox(db, winner));
    if (
      !edit ||
      winner.taskId !== entry.taskId ||
      edit.subjectKey !== source.subjectKey ||
      edit.subjectRevision !== basis.subjectRevision
    )
      throw new RoutingRefusal("subject_changed");
    presented = edit;
    inputs.push(edit);
  } else if (basis.stagedSource) {
    if (!basis.stagedActor) throw new RoutingRefusal("subject_changed");
    inputs.push(
      withEffectiveActor({ ...source, accessTarget: basis.stagedSource }, basis.stagedActor),
    );
  }
  const actors = await Promise.all(
    inputs.map(async (inbox) => ({ inbox, witness: await prepare(db, inbox) })),
  );
  return async (tx: Tx) => {
    for (const actor of actors) await lockRemoteRouting(tx, actor.inbox);
    const [revision] = await tx
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, basis.revisionId));
    const [task] = await tx
      .select({ createdBy: tasks.createdBy })
      .from(tasks)
      .where(and(eq(tasks.id, entry.taskId), eq(tasks.projectId, projectId)));
    if (!task || !revision || revision.projectId !== projectId)
      throw new RoutingRefusal("owner_unauthorized");
    const candidate = original.candidates.find(
      (c) => c.revisionId === basis.revisionId && c.subscriptionId === basis.subscriptionId,
    );
    // A continuation can share a revision with a disabled discovery
    // candidate. checkMailOwner locks and verifies its exact claim instead.
    if (
      !basis.claim &&
      candidate &&
      "refused" in (await checkFrozenForgeCandidateRoute(tx, source, candidate, true))
    )
      throw new RoutingRefusal("destination_access_revoked");
    for (const { inbox, witness } of actors) {
      const evidence = remoteRoutingEvidence(inbox);
      if (
        !evidence ||
        "refused" in
          (await checkFrozenForgeDestination(
            tx,
            evidence,
            {
              projectId,
              subscriptionId: inbox === source ? (basis.subscriptionId ?? undefined) : undefined,
            },
            true,
          ))
      )
        throw new RoutingRefusal("destination_access_revoked");
      const actor = await authorizeRoutingActor(
        tx,
        inbox,
        projectId,
        ownerMachineUserId(inbox, { task, revision, claim: basis.claim }),
        witness,
      );
      if (
        "refused" in actor ||
        !actor.userId ||
        (inbox === source && actor.userId !== basis.originalUserId) ||
        (inbox === presented && actor.userId !== entry.sender.userId)
      )
        throw new RoutingRefusal("context_only");
    }
    return { basis, source, revision };
  };
}

export async function checkMailOwner(
  tx: Tx,
  taskId: string,
  owner: Awaited<ReturnType<Awaited<ReturnType<typeof prepareMailAuthority>>>>,
) {
  const { basis, source, revision } = owner;
  if (
    basis.targetProof &&
    (await reopenEvent(tx, taskId, basis.cycle)) !== basis.targetProof.eventId
  )
    throw new RoutingRefusal("owner_changed");
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
  if (
    !state ||
    state.cycle !== basis.cycle ||
    (basis.expiresAt && new Date(basis.expiresAt) <= (await dueWorkTime(tx)))
  )
    throw new RoutingRefusal("task_terminal");
  const expected = basis.claim;
  if (expected) {
    const [claim] = await tx
      .select()
      .from(taskSubscriptions)
      .where(and(eq(taskSubscriptions.id, expected.id), eq(taskSubscriptions.taskId, taskId)))
      .for("share");
    if (
      claim?.purpose !== "continuation" ||
      claim.key !== expected.key ||
      claim.keyScope !== expected.keyScope ||
      claim.channelId !== expected.channelId ||
      claim.generation !== expected.generation ||
      claim.status !== (state.phase === "closed" ? "reopenable" : "open")
    )
      throw new RoutingRefusal("owner_changed");
    return claim;
  }
  if (revision.config.action === "follow_up") {
    const type = getIntegrationProvider(source.provider).eventTypes[source.eventType];
    const resolved = basis.targetProof
      ? await (
          await import("../forge/routing-types")
        ).resolveRetainedForgeOwner(tx, source, revision.config.ownerResolver, basis.targetProof)
      : await type?.resolveFollowUpOwner?.(tx, source, revision.config.ownerResolver);
    if (!resolved || "refused" in resolved || resolved.taskId !== taskId)
      throw new RoutingRefusal("owner_changed");
  }
  return undefined;
}

export async function checkMailReopen(
  tx: Tx,
  taskId: string,
  delivery: InboxDelivery,
  owner: Awaited<ReturnType<Awaited<ReturnType<typeof prepareMailAuthority>>>>,
) {
  const head = await checkMailPosition(tx, taskId, delivery.id);
  if (
    !head?.presentation?.obligation ||
    !delivery.inputRearmedAt ||
    head.presentation.obligation.originalId !== owner.basis.originalId
  )
    throw new RoutingRefusal("owner_unauthorized");
  const claim = await checkMailOwner(tx, taskId, owner);
  const { basis, revision } = owner;
  return routingCloseEligibility(
    tx,
    taskId,
    { ...delivery, admittedAt: new Date(basis.acceptedAt) },
    revision.config.afterClose,
    claim,
    basis.reopen,
    basis,
  );
}

/** Only an actual claim transition may carry a waiting slot across generations. */
export async function rotateMailClaim(tx: Tx, taskId: string, claimId: string, generation: number) {
  await tx.execute(sql`update task_input_mailbox m set presentation=jsonb_set(presentation,'{obligation,claim,generation}',to_jsonb(${generation + 1}::int))
 where task_id=${taskId} and presentation#>>'{obligation,claim,id}'=${claimId}
 and presentation#>>'{obligation,claim,generation}'=${String(generation)}
 and (drained_at is null or exists(select from pending_agent_inputs p where p.task_id=m.task_id and p.integration_delivery_id=m.delivery_id))`);
}

type MailAuthority = Awaited<ReturnType<Awaited<ReturnType<typeof prepareMailAuthority>>>>;
const fencedMail = new WeakMap<Tx, { entry: Slot; owner: MailAuthority; token: string }>();

export async function fenceParkedMail(
  tx: Tx,
  entry: Slot,
  token: string,
  prepare: Awaited<ReturnType<typeof prepareMailAuthority>>,
) {
  const owner = await prepare(tx);
  fencedMail.set(tx, { entry, owner, token });
}

/** Only an attempt that obtained the complete pre-task fence can use the retained owner. */
export async function validateParkedMail(tx: Tx, taskId: string, live: InboxDelivery) {
  const proof = fencedMail.get(tx);
  if (
    !proof ||
    proof.token !== live.claimToken ||
    proof.entry.deliveryId !== live.id ||
    live.taskId !== taskId ||
    !live.inputRearmedAt
  )
    throw new RoutingRefusal("owner_unauthorized");
  const slot = await checkMailPosition(tx, taskId, live.id);
  if (
    !slot ||
    slot.id !== proof.entry.id ||
    slot.payload !== proof.entry.payload ||
    JSON.stringify(slot.presentation) !== JSON.stringify(proof.entry.presentation)
  )
    throw new RoutingRetry("mailbox_changed");
  return proof.owner;
}

/** Carry only the exact outstanding rows in the canonical transition; never refresh their clocks. */
export async function carryMail(tx: Tx, taskId: string, cycle: number) {
  await tx.execute(sql`update task_input_mailbox m set presentation=jsonb_set(presentation,'{obligation,cycle}',to_jsonb(${cycle + 1}::int))
 where task_id=${taskId} and presentation#>>'{obligation,cycle}'=${String(cycle)}
 and (drained_at is null or exists(select from pending_agent_inputs p where p.task_id=m.task_id and p.integration_delivery_id=m.delivery_id))`);
  await wakeMailHead(tx, taskId);
}

async function reopenEvent(tx: Tx, taskId: string, cycle: number) {
  const [owner] = await tx
    .select({ eventId: cycles.reopenedEventId })
    .from(cycles)
    .where(and(eq(cycles.taskId, taskId), eq(cycles.cycle, cycle)));
  return owner?.eventId;
}

/** Revalidate the subject's checkout before issuing an independent correction slot. */
async function correctionTarget(
  tx: Tx,
  entry: Slot,
  basis: ForgeMailObligation,
  source: InboxOccurrence,
  prior: ForgeTargetAdoption | undefined,
) {
  if (!prior) return;
  if (prior.originalId !== basis.originalId || prior.taskId !== entry.taskId)
    throw new RoutingRefusal("owner_changed");
  const { resolveRetainedForgeOwner } = await import("../forge/routing-types");
  const live = await resolveRetainedForgeOwner(tx, source, undefined);
  if (live && "taskId" in live && live.taskId === entry.taskId) return;
  if ((await reopenEvent(tx, entry.taskId, basis.cycle)) !== prior.eventId)
    throw new RoutingRefusal("owner_changed");
  const issue = await mailTargetIssuer(
    tx,
    entry.taskId,
    prior.launchEpoch,
    prior.launchEpoch,
    prior.head,
    prior.eventId,
  );
  const proof = await issue?.(basis.originalId, source, prior);
  if (!proof) throw new RoutingRefusal("owner_changed");
  return { ...proof, slotId: entry.id };
}

/** A subject can outlive all its inputs. Advance its checkout only through
 * consecutive, verified same-head reopens; update only still-owed slots. */
export async function recordMailAdoption(
  tx: Tx,
  taskId: string,
  previousCycle: number,
  epoch: number,
  head: string,
  eventId: string,
) {
  const issue = await mailTargetIssuer(tx, taskId, epoch - 1, epoch, head, eventId);
  if (!issue) return;
  const retained = await tx
    .select()
    .from(subjects)
    .where(
      and(
        eq(subjects.taskId, taskId),
        sql`coalesce(${subjects.winningContent}#>>'{routingBasis,targetAdoption,launchEpoch}',
        ${subjects.winningContent}#>>'{routingBasis,resolverEpoch}')=${String(epoch - 1)}`,
      ),
    );
  const previousEvent = await reopenEvent(tx, taskId, previousCycle);
  for (const subject of retained) {
    const basis = subjectRoutingBasis(subject);
    const originalId = basis?.originalId;
    if (!basis || !originalId || basis.claimId || originalId !== subject.canonicalDeliveryId)
      continue;
    const prior = basis.targetAdoption;
    if (
      prior &&
      (prior.eventId !== previousEvent ||
        prior.originalId !== originalId ||
        prior.taskId !== taskId)
    )
      continue;
    const [original] = await tx.select().from(deliveries).where(eq(deliveries.id, originalId));
    const source = original && (await loadEffectiveInbox(tx, original));
    if (!source || original.taskId !== taskId) continue;
    const adoption = await issue(originalId, source, prior);
    if (!adoption) continue;
    await tx
      .update(subjects)
      .set({
        winningContent: sql`jsonb_set(${subjects.winningContent},'{routingBasis,targetAdoption}',${JSON.stringify(adoption)}::jsonb)`,
      })
      .where(
        and(
          eq(subjects.taskId, taskId),
          eq(subjects.canonicalDeliveryId, originalId),
          sql`${subjects.winningContent}#>>'{routingBasis,originalId}'=${originalId}`,
        ),
      );
    await tx.execute(sql`
      update task_input_mailbox m set presentation=jsonb_set(presentation,'{obligation,targetProof}',
        ${JSON.stringify(adoption)}::jsonb || jsonb_build_object('slotId',m.id))
      where task_id=${taskId} and presentation#>>'{obligation,originalId}'=${originalId}
        and presentation#>>'{obligation,claim}' is null
        and (drained_at is null or exists(select from pending_agent_inputs p
          where p.task_id=m.task_id and p.integration_delivery_id=m.delivery_id))`);
  }
}

async function mailTargetIssuer(
  tx: Tx,
  taskId: string,
  currentEpoch: number,
  epoch: number,
  head: string,
  eventId: string,
) {
  const { gitPushRequests, artifacts } = await import("@/server/db/schema");
  const { forgePayloadSchema } = await import("../forge/contracts");
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task?.codeTarget || !task.remoteId || task.codeTargetEpoch !== currentEpoch) return;
  const [push] = await tx
    .select()
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.taskId, taskId),
        eq(gitPushRequests.branch, task.codeTarget.branch),
        eq(gitPushRequests.state, "succeeded"),
      ),
    )
    .orderBy(sql`${gitPushRequests.createdAt} desc,${gitPushRequests.id} desc`)
    .limit(1);
  if (
    !push ||
    push.headSha !== head ||
    push.forgeRepoId !== task.codeTarget.repository.forgeRepoId ||
    push.codeTargetEpoch === null
  )
    return;
  const remoteId = task.remoteId;
  const pushEpoch = push.codeTargetEpoch;
  return async (
    originalId: string,
    source: InboxOccurrence,
    prior: ForgeTargetAdoption | undefined,
  ) => {
    const payload = forgePayloadSchema.safeParse(source.payload).data;
    if (!payload || !("target" in payload) || payload.target.kind !== "pr") return;
    const number = payload.target.number;
    const [artifact] = await tx
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.taskId, taskId),
          eq(artifacts.prNumber, number),
          eq(artifacts.type, "pr"),
          prior ? eq(artifacts.id, prior.artifactId) : undefined,
        ),
      );
    if (
      !artifact ||
      artifact.refData.headBranch !== push.branch ||
      artifact.refData.headSha !== head
    )
      return;
    if (prior ? prior.pushId !== push.id || prior.epoch !== pushEpoch : pushEpoch !== currentEpoch)
      return;
    const { resolveRetainedForgeOwner } = await import("../forge/routing-types");
    const resolved = await resolveRetainedForgeOwner(tx, source, undefined, prior);
    if (!resolved || !("taskId" in resolved) || resolved.taskId !== taskId) return;
    return {
      taskId,
      projectId: task.projectId,
      remoteId,
      originalId,
      pushId: push.id,
      branch: push.branch,
      head,
      artifactId: artifact.id,
      number,
      epoch: pushEpoch,
      launchEpoch: epoch,
      eventId,
    };
  };
}
