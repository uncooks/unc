import { effectiveDueAtSql } from "@/server/db/effective-due";
import { currentProof, proofOwners, episodes } from "./ci-gitlab";
import { busy, machineTransaction, lockLiveProjects, retired } from "@/server/git/forge-recovery";
import {
  type Recipient,
  recipientSchema,
  freezeMachineGrant,
  machineGrant,
  machineReceiptSchema,
  saveMachineReceipt,
  needsMachineDelivery,
} from "./machine-progress";
import { lockPinnedCiProjection } from "./ci-handoff";
import { and, arrayContains, eq, isNull, sql } from "drizzle-orm";

import type { AppDb } from "@/server/db/client";
import {
  forgeCiHeadStates as heads,
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  projectLoops,
  projectLoopRevisions,
  projectSubscriptions,
  resultAttempts,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { publishProviderSignalReviewPostCommit } from "@/server/engine/results/provider-signal-review";
import { requestResultChangesInTransaction } from "@/server/engine/results/review";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
} from "@/server/engine/results/review-locks";
import { lockProjectCoverage, finishRemoteFence } from "@/server/git/remote-connection";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import { isEligibleUncUser } from "../routing/eligibility";
import {
  evaluateCandidateTrigger,
  evaluateTaskConditions,
  hasTaskConditions,
  usesTaskTemplate,
} from "../routing/filter";
import { appendMachineInput } from "../routing/mailbox";
import { readRoutingTaskSnapshot } from "../routing/task-snapshot";
import { forgeEventFields } from "./normalize";
import { formatForAgent, render } from "../routing/template-language/render";
import { ciOutcomeOccurrenceId, pinnedEpisodeStart } from "./ci-outcome-occurrence";
import { lockedCiOwners, pinnedRequests, type PinnedOwner } from "./ci-pinned-owners";
import type { PinnedCiReceiptWriter } from "./ci-pinned-settle";
import {
  forgeCiPayloadSchema,
  forgeConnectionKey,
  forgeRepoRoutingKey,
  forgeRemoteSubscriptionConfigSchema,
} from "./contracts";
import { CI_KEY, insertMachineWork } from "./machine-inbox";
import {
  matchesForgeRemoteSubscription,
  prepareForgeRemoteAuthority,
  revalidateForgeRemoteAuthority,
} from "./remote-authority";
import { FORGE_OWNER_RESOLVER } from "./routing-types";

type Receipt = Parameters<PinnedCiReceiptWriter>[1];
async function route(
  tx: Tx,
  owner: Pick<PinnedOwner, "pin" | "taskId">,
  payload: Receipt["payload"],
  receivedAt: Date,
) {
  const { pin, taskId } = owner;
  const { accountId, projectId, remoteId, provider } = pin;
  const authority = await prepareForgeRemoteAuthority(tx, { accountId, projectId, remoteId }, pin);
  if (
    !authority ||
    !(await revalidateForgeRemoteAuthority(tx, authority, { activation: "enabled" }))
  )
    return null;
  const type = provider + ".ci";
  const connectionKey = forgeConnectionKey(provider, authority.config);
  const event = {
    provider,
    type,
    actor: { providerUserId: "", isBot: true, machine: true },
    ...forgeEventFields(payload, { machine: true, eventType: type }),
    receivedAt: receivedAt.toISOString(),
  };
  const occurrence = {
    provider,
    connectionKey,
    eventType: type,
    eventSubtype: payload.action,
    payload,
    envelope: event,
    routingKeys: [{ key: forgeRepoRoutingKey(payload.repository) }],
  };
  const rows = await tx
    .select({ sub: projectSubscriptions, revision: projectLoopRevisions })
    .from(projectSubscriptions)
    .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
    .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, projectLoops.currentRevisionId))
    .where(
      and(
        eq(projectSubscriptions.accountId, accountId),
        eq(projectSubscriptions.projectId, projectId),
        eq(projectSubscriptions.provider, provider),
        eq(projectSubscriptions.connectionKey, connectionKey),
        arrayContains(projectSubscriptions.eventTypes, [type]),
        eq(projectSubscriptions.enabled, true),
        eq(projectLoops.enabled, true),
        eq(projectLoops.action, "follow_up"),
        isNull(projectLoops.deletedAt),
      ),
    )
    .orderBy(projectLoops.priority, projectSubscriptions.id)
    .for("share", { noWait: true });
  for (const { sub, revision } of rows) {
    const config = forgeRemoteSubscriptionConfigSchema.safeParse(sub.authorityConfig);
    const c = revision.config;
    if (
      !config.success ||
      !matchesForgeRemoteSubscription(authority, config.data) ||
      c.action !== "follow_up" ||
      c.ownerResolver !== FORGE_OWNER_RESOLVER ||
      !evaluateCandidateTrigger(revision, occurrence).matched
    )
      continue;
    const user = revision.runAsUserId;
    const template = c.messages[type];
    if (
      !template ||
      !user ||
      !(await isEligibleUncUser(tx, { accountId, projectId, userId: user }))
    )
      return null;
    let task;
    if (hasTaskConditions(revision) || usesTaskTemplate(template)) {
      const [row] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));
      if (!row) return null;
      task = await readRoutingTaskSnapshot(tx, row);
      if (!evaluateTaskConditions(revision, occurrence, task).matched) continue;
    }
    return {
      taskId,
      projectId,
      remoteId,
      subscriptionId: sub.id,
      revisionId: revision.id,
      runAs: user,
      activation: authority.activationEpoch,
      authority,
      message: render(template, { payload, event, task }, { mode: "markdown" }),
    };
  }
  return null;
}

async function ciRecipients(tx: Tx, receipt: Receipt, receivedAt: Date) {
  const recipients: Recipient[] = [];
  const { payload, owners, logOwnerTaskId } = receipt;
  for (const owner of owners) {
    if (logOwnerTaskId && owner.taskId !== logOwnerTaskId) continue;
    const attempt = payload.settlement?.attempts.find((a) => a.taskId === owner.taskId);
    if (payload.settlement?.episodeStart && !attempt) continue;
    const candidate = await route(tx, owner, payload, receivedAt);
    if (!candidate) continue;
    recipients.push(
      recipientSchema.parse({
        ...candidate,
        grant: await freezeMachineGrant(tx, candidate.authority),
        attemptId: attempt?.attemptId ?? null,
        disposition: "pending",
      }),
    );
  }
  return recipients;
}

export const writeMachineCi: PinnedCiReceiptWriter = async (tx, receipt) => {
  const { accountId, provider, occurrenceId, payload, logOwnerTaskId, mr } = receipt;
  if (!payload.settlement) return false;
  const receivedAt = await dueWorkTime(tx);
  const recipients = await ciRecipients(tx, receipt, receivedAt);
  const evidence = {
    head: payload.settlement.headStateId,
    recipients,
    logOwnerTaskId,
    ...(mr === undefined
      ? {}
      : {
          mr,
          ...(receipt.requestId && { requestId: receipt.requestId }),
          ...(receipt.fingerprint && { fingerprint: receipt.fingerprint }),
          ...(receipt.revision && { revision: receipt.revision }),
        }),
  };
  const { delivery, created } = await insertMachineWork(tx, {
    accountId,
    provider,
    connectionKey: CI_KEY,
    receivedAt,
    occurrenceId,
    payload,
    evidence,
  });
  if (!created) return false;
  if (!recipients.length)
    await tx
      .update(work)
      .set({
        status: "settled",
        decision: "ignored",
        dueAt: null,
        settledAt: await dueWorkTime(tx),
      })
      .where(eq(work.id, delivery.id));
  else if (payload.outcome === "failed") {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The aggregate settlement owns this delivery and publishes its owners.
    await tx
      .update(heads)
      .set({ outcomeDeliveryId: delivery.id })
      .where(eq(heads.id, evidence.head));
  }
  return true;
};

function readWork(tx: Tx, id: string, scheduled: boolean) {
  return tx
    .select({ delivery: work, inbox })
    .from(work)
    .innerJoin(inbox, eq(inbox.id, work.inboxId))
    .where(
      and(
        eq(work.id, id),
        eq(inbox.connectionKey, CI_KEY),
        scheduled
          ? and(
              eq(work.machineKind, "ci"),
              isNull(work.claimToken),
              isNull(work.retryGaveUpAt),
              sql`${work.dueAt} is not null and ${effectiveDueAtSql(work.dueAt, work.retryNotBefore)}<=statement_timestamp()`,
            )
          : undefined,
        eq(work.status, "pending"),
        sql`${inbox.accessTarget}#>>'{frozen,mode}'='pinned_machine'`,
      ),
    );
}

async function serve(db: AppDb, id: string, taskId: string, scheduled: boolean) {
  const enqueue = machineTransaction(db, async (tx) => {
    const [sample] = await readWork(tx, id, scheduled);
    if (!sample) return null;
    const input = sample.inbox;
    const payload = forgeCiPayloadSchema.parse(input.payload);
    const mark = payload.settlement;
    const evidence = machineReceiptSchema.parse(input.accessTarget.frozen);
    const r = evidence.recipients.find((t) => t.taskId === taskId);
    if (!mark || !payload.headSha || r?.disposition !== "pending" || r.inputId) return null;
    if (input.provider !== "gitlab" && input.provider !== "github") return null;
    const { attemptId } = r;
    await lockProjectCoverage(tx, input.accountId, [r.projectId]);
    await lockLiveProjects(tx, input.accountId, [r.projectId]);
    const [result] = attemptId
      ? await tx
          .select()
          .from(taskResults)
          .where(
            and(
              eq(taskResults.taskId, taskId),
              eq(taskResults.currentAttemptId, attemptId),
              eq(taskResults.state, "open"),
            ),
          )
      : [];
    if (result && attemptId && payload.outcome === "failed") {
      const prepared = await prepareResultReviewTransaction(tx, {
        taskId,
        attemptId,
        resultId: result.id,
        decision: "changes_requested",
      });
      await prelockResultReviewTransaction(tx, prepared, { noWait: true });
    }
    const {
      owners: [owner],
      liveWitness,
      witness: structural,
      taskPin: pin,
    } = await lockedCiOwners(tx, {
      accountId: input.accountId,
      taskId,
      headSha: payload.headSha.toLowerCase(),
    });
    const [state] = await tx
      .select({ remote: tasks.remoteId, phase: taskStates.phase })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(eq(tasks.id, taskId))
      .for("share", { noWait: true });
    const publish = await lockPinnedCiProjection(
      tx,
      [
        {
          accountId: input.accountId,
          provider: input.provider,
          host: payload.repository.host,
          forgeRepoId: payload.repository.id,
          headSha: payload.headSha,
        },
      ],
      input.provider === "gitlab" && evidence.mr !== undefined
        ? { mr: String(evidence.mr), requestId: evidence.requestId ?? null }
        : undefined,
    );
    const [head] = await tx
      .select()
      .from(heads)
      .where(eq(heads.id, mark.headStateId))
      .for("update", { noWait: true });
    const [current] = await readWork(tx, id, scheduled).for("update", { noWait: true });
    if (
      !current ||
      hashTaskStatePayload(input.accessTarget) !== hashTaskStatePayload(current.inbox.accessTarget)
    )
      return null;
    if (
      !head ||
      head.accountId !== input.accountId ||
      head.provider !== input.provider ||
      head.forgeRepoId !== payload.repository.id ||
      head.host !== payload.repository.host ||
      head.headSha !== payload.headSha ||
      evidence.head !== head.id ||
      mark.generation > head.generation ||
      input.occurrenceId !==
        ciOutcomeOccurrenceId(head, mark.generation) +
          (evidence.mr === undefined ? "" : ":mr:" + evidence.mr)
    )
      return null;
    const mr = evidence.mr;
    const episode =
      mr === undefined
        ? undefined
        : (await episodes(tx, head)).find((e) => e.mr === mr && e.requestId === evidence.requestId);
    const exact = mr
      ? (await proofOwners(tx, head)).find(
          (o) => o.taskId === taskId && o.mr === mr && o.requestId === evidence.requestId,
        )
      : undefined;
    const start = mr === undefined ? await pinnedEpisodeStart(tx, head) : episode?.start;
    const status =
      mr === undefined
        ? head.inventoryStatus
        : mr
          ? currentProof(head, exact?.proof)
          : episode?.revision === head.demandRevision
            ? head.inventoryStatus
            : null;
    const removed =
      !!mr &&
      (!structural ||
        structural.displaced === true ||
        !pinnedRequests(structural).some(
          (p) => p.prNumber === mr && p.refData.providerId === evidence.requestId,
        ) ||
        exact?.proof?.status === "displaced");
    const [attempt] = attemptId
      ? await tx
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(and(eq(resultAttempts.id, attemptId), eq(resultAttempts.taskId, taskId)))
          .for("share", { noWait: true })
      : [];
    // Only undecided work remains tied to the current loop. A revision
    // replacement cannot win again; disabled access alone is reversible.
    const [policy] = await tx
      .select({ current: projectLoops.currentRevisionId, deleted: projectLoops.deletedAt })
      .from(projectLoopRevisions)
      .innerJoin(projectLoops, eq(projectLoops.id, projectLoopRevisions.loopId))
      .where(
        and(eq(projectLoopRevisions.id, r.revisionId), eq(projectLoops.projectId, r.projectId)),
      )
      .for("share", { noWait: true });
    const grant = await machineGrant(tx, input.accountId, r);
    const stale =
      grant === "stale" ||
      !policy ||
      !!policy.deleted ||
      policy.current !== r.revisionId ||
      state?.phase === "closed" ||
      state?.remote !== r.remoteId ||
      removed ||
      episode?.fingerprint === null ||
      (!attemptId && !liveWitness) ||
      (!!attemptId && (!result || attempt?.state !== "submitted")) ||
      (!!start && mark.generation < start);
    let post, event;
    if (stale) {
      r.disposition = "stale";
    } else {
      if (
        grant === "unavailable" ||
        grant === "paused" ||
        state.phase === "setup" ||
        !pin ||
        pin.projectId !== r.projectId ||
        pin.remoteId !== r.remoteId ||
        (payload.uploadRefs && evidence.logOwnerTaskId !== taskId)
      )
        return null;
      if (
        !owner ||
        !start ||
        !status ||
        status !== payload.outcome ||
        (!mr && head.coveredDemandRevision !== head.demandRevision) ||
        (attemptId &&
          (owner.attempt?.link.attemptId !== attemptId ||
            !mark.attempts.some((a) => a.taskId === taskId && a.attemptId === attemptId))) ||
        (evidence.mr &&
          !pinnedRequests(owner).some(
            (p) => p.prNumber === evidence.mr && p.refData.providerId === evidence.requestId,
          ))
      )
        return null;
      const live = await route(tx, { taskId, pin }, payload, input.receivedAt);
      if (
        !live ||
        live.activation !== r.activation ||
        live.subscriptionId !== r.subscriptionId ||
        live.revisionId !== r.revisionId ||
        live.runAs !== r.runAs
      )
        return null;
      const message = live.message;
      const [earlier] = await tx
        .select({ id: inbox.id })
        .from(inbox)
        .where(
          sql`${inbox.accountId}=${input.accountId}
            AND ${inbox.accessTarget}#>'{frozen,recipients}' @> '[{"disposition":"pending"}]'::jsonb
            AND ${inbox.accessTarget}#>'{frozen,recipients}' @> ${JSON.stringify([{ taskId, disposition: "pending" }])}::jsonb AND (${inbox.createdAt},${inbox.id}) < (${input.createdAt},${input.id}::uuid)`,
        )
        .limit(1);
      if (earlier) return null;
      const key = [
        "forge-ci",
        head.id,
        evidence.mr ?? "sha",
        start,
        taskId,
        attemptId ?? "owner",
      ].join(":");
      const inputId = await appendMachineInput(
        tx,
        {
          taskId,
          deliveryId: id,
          payload: formatForAgent(message.segments),
          sender: { userId: r.runAs },
          presentation: {
            body: message.text,
            integration: {
              provider: head.provider,
              eventType: head.provider + ".ci",
              author: { kind: "machine" },
            },
          },
        },
        key,
      );
      if (!inputId) return null;
      if (result && attemptId && status === "failed") {
        const decision = await requestResultChangesInTransaction(
          tx,
          {
            taskId,
            resultId: result.id,
            attemptId,
            actor: { kind: "system", ingress: "git_webhook" },
            feedback: "CI failed on submitted head " + head.headSha + ".",
            commandId: key,
          },
          { feedback: "none", requireHeldPrelock: true },
        );
        post = decision.postCommit;
      }
      r.inputId = inputId.id;
      event = inputId.event;
      await finishRemoteFence(tx, pin);
    }
    await saveMachineReceipt(tx, input, current.delivery, evidence);
    await publish("integration_inbox_deliveries");
    return { post, event, enqueued: !!r.inputId };
  });
  const result = await enqueue.catch((error: Error) => {
    // This recipient rolled back. Leave its disposition pending for retry
    // or deletion cleanup, without skipping the rest of the frozen receipt.
    if (busy(error)) return "busy" as const;
    if (retired(error)) return null;
    throw error;
  });
  if (result === "busy") return result;
  if (result?.post) await publishProviderSignalReviewPostCommit(db, result.post);
  if (result?.event) await publishInsertedTaskEvent(db, result.event);
  if (result?.enqueued) await ensurePendingInputsDrainableForTask(db, taskId);
  return !!result;
}

export async function deliverMachineCi(db: AppDb, id: string, scheduled = false) {
  const [row] = await machineTransaction(db, (tx) => readWork(tx, id, scheduled));
  if (!row) return 0;
  let count = 0;
  const contended = new Set<string>();
  for (const recipient of machineReceiptSchema.parse(row.inbox.accessTarget.frozen).recipients) {
    if (recipient.disposition !== "pending" || recipient.inputId) continue;
    const outcome = await serve(db, id, recipient.taskId, scheduled);
    if (outcome === "busy") contended.add(recipient.taskId);
    else if (outcome) count++;
  }
  if (scheduled)
    await machineTransaction(db, async (tx) => {
      const [current] = await readWork(tx, id, scheduled).for("update", { noWait: true });
      if (!current) return;
      const m = machineReceiptSchema.parse(current.inbox.accessTarget.frozen);
      if (needsMachineDelivery(m)) {
        // Retry local lock collisions before the next MR poll. The receipt
        // shares one clock, so any ordinary hold keeps the full backoff.
        const onlyContention = m.recipients.every(
          (r) => r.disposition !== "pending" || !!r.inputId || contended.has(r.taskId),
        );
        await tx
          .update(work)
          .set({ dueAt: sql`clock_timestamp() + ${onlyContention ? 1 : 30} * interval '1 second'` })
          .where(and(eq(work.id, id), sql`${work.dueAt}<=clock_timestamp()`));
      } else await saveMachineReceipt(tx, current.inbox, current.delivery, m);
    });
  return count;
}

/** A confirmed movement supersedes even an in-flight CI read. No input already admitted is withdrawn. */
export async function revokeLinkedCi(
  tx: Tx,
  accountId: string,
  source: { host: string },
  r: import("./request-schema").RequestProof,
) {
  const identity = {
    accountId,
    provider: "gitlab" as const,
    host: source.host,
    forgeRepoId: r.repoId,
    headSha: r.sha,
  };
  const publish = await lockPinnedCiProjection(tx, [identity]);
  const [h] = await tx
    .select()
    .from(heads)
    .where(
      and(
        eq(heads.accountId, accountId),
        eq(heads.provider, "gitlab"),
        eq(heads.host, source.host),
        eq(heads.forgeRepoId, r.repoId),
        eq(heads.headSha, r.sha),
      ),
    )
    .for("update", { noWait: true });
  if (!h) return;
  if (h.claimToken) {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Poll owns the locked request and interrupts its shared CI lease under the projection fence.
    await tx
      .update(heads)
      .set({
        claimToken: null,
        claimUntil: null,
        ...(!h.runtimeUnplaceableSince && {
          dueAt: sql`greatest(coalesce(${heads.dueAt},clock_timestamp()),${heads.retryNotBefore})`,
        }),
      })
      .where(and(eq(heads.id, h.id), eq(heads.claimToken, h.claimToken)));
  }
  const rows = await tx
    .select({ i: inbox, d: work })
    .from(inbox)
    .innerJoin(work, eq(work.inboxId, inbox.id))
    .where(
      and(
        eq(inbox.accountId, accountId),
        eq(inbox.connectionKey, CI_KEY),
        eq(work.status, "pending"),
        sql`${inbox.accessTarget} @> ${JSON.stringify({ frozen: { head: h.id, mr: r.number, requestId: r.requestId, recipients: [{ taskId: r.taskId, disposition: "pending" }] } })}::jsonb`,
      ),
    )
    .for("update", { noWait: true });
  for (const { i, d } of rows) {
    const m = machineReceiptSchema.parse(i.accessTarget.frozen);
    for (const recipient of m.recipients)
      if (
        recipient.taskId === r.taskId &&
        recipient.disposition === "pending" &&
        !recipient.inputId
      )
        recipient.disposition = "stale";
    await saveMachineReceipt(tx, i, d, m);
  }
  await publish();
  return {
    head: h.id,
    mr: r.number,
    requestId: r.requestId,
    revision: h.demandRevision,
    status: "displaced",
  };
}
