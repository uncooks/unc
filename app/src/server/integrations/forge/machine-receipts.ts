import { machineTransaction, lockLiveProjects, restarting } from "@/server/git/forge-recovery";
import { lockPinnedCiProjection } from "./ci-handoff";
import { and, arrayContains, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  forgeCiHeadStates as heads,
  integrationReceipts,
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  projectLoops,
  projectLoopRevisions,
  projectSubscriptions,
  resultAttempts,
  taskResults,
  taskInputMailbox,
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
import { lockRemoteCoverage, finishRemoteFence } from "@/server/git/remote-connection";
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
import {
  currentMrCoverage,
  lockedCiOwners,
  pinnedRequests,
  type PinnedOwner,
} from "./ci-pinned-owners";
import type { PinnedCiReceiptWriter } from "./ci-pinned-settle";
import {
  forgeCiPayloadSchema,
  forgeFrozenAuthoritySchema,
  forgeConnectionKey,
  forgeRepoRoutingKey,
  forgeRemoteSubscriptionConfigSchema,
} from "./contracts";
import { CI_KEY, insertMachineWork, MACHINE_MODE } from "./machine-inbox";
import {
  readForgeRemote,
  resolveRetainedForgeRemoteAuthority,
  matchesForgeRemoteSubscription,
  prepareForgeRemoteAuthority,
  revalidateForgeRemoteAuthority,
} from "./remote-authority";
import { FORGE_OWNER_RESOLVER } from "./routing-types";

type Receipt = Parameters<PinnedCiReceiptWriter>[1];
const recipientSchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  remoteId: z.string(),
  attemptId: z.string().nullable(),
  subscriptionId: z.uuid(),
  revisionId: z.uuid(),
  runAs: z.string(),
  activation: z.string(),
  disposition: z.enum(["pending", "served", "stale"]),
  inputId: z.string().optional(),
  mailboxId: z.string().optional(),
});
export const machineReceiptSchema = z.object({
  mode: z.literal(MACHINE_MODE),
  head: z.string(),
  transfer: forgeFrozenAuthoritySchema.optional(),
  mr: z.number().optional(),
  logOwnerTaskId: z.string().nullable(),
  recipients: z.array(recipientSchema),
});
type Recipient = z.infer<typeof recipientSchema>;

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
    ...(mr === undefined ? {} : { mr }),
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

function readWork(tx: Tx, id: string) {
  return tx
    .select({ delivery: work, inbox })
    .from(work)
    .innerJoin(inbox, eq(inbox.id, work.inboxId))
    .where(
      and(
        eq(work.id, id),
        eq(work.status, "pending"),
        sql`${inbox.accessTarget}#>>'{frozen,mode}'='pinned_machine'`,
      ),
    );
}

async function serve(db: AppDb, id: string, taskId: string) {
  const result = await machineTransaction(db, async (tx) => {
    const [sample] = await readWork(tx, id);
    if (!sample) return null;
    const input = sample.inbox;
    const payload = forgeCiPayloadSchema.parse(input.payload);
    const mark = payload.settlement;
    const evidence = machineReceiptSchema.parse(input.accessTarget.frozen);
    const r = evidence.recipients.find((t) => t.taskId === taskId);
    if (!mark || !payload.headSha || r?.disposition !== "pending") return null;
    if (input.provider !== "gitlab" && input.provider !== "github") return null;
    const { attemptId } = r;
    await lockRemoteCoverage(tx, input.accountId);
    if (restarting()) await lockLiveProjects(tx, input.accountId, [r.projectId]);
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
    const publish = await lockPinnedCiProjection(tx, [
      {
        accountId: input.accountId,
        provider: input.provider,
        host: payload.repository.host,
        forgeRepoId: payload.repository.id,
        headSha: payload.headSha,
      },
    ]);
    const [head] = await tx
      .select()
      .from(heads)
      .where(eq(heads.id, mark.headStateId))
      .for("update", { noWait: true });
    const [current] = await readWork(tx, id).for("update", { noWait: true });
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
          (evidence.transfer || evidence.mr === undefined ? "" : ":mr:" + evidence.mr)
    )
      return null;
    const witness = head.prWitnesses.find((w) => w.prNumber === evidence.mr);
    const start =
      evidence.mr === undefined && !r.mailboxId
        ? await pinnedEpisodeStart(tx, head)
        : witness?.episodeStart;
    const status = evidence.mr === undefined ? head.inventoryStatus : witness?.status;
    const [attempt] = attemptId
      ? await tx
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(and(eq(resultAttempts.id, attemptId), eq(resultAttempts.taskId, taskId)))
          .for("share", { noWait: true })
      : [];
    // lockedCiOwners holds the attachment independently of reader availability.
    // A new Connect epoch can never authorize an earlier admission.
    const remote =
      state?.remote === r.remoteId &&
      (await readForgeRemote(tx, {
        accountId: input.accountId,
        remoteId: r.remoteId,
        projectId: r.projectId,
      }));
    const [mail] = r.mailboxId
      ? await tx
          .select({ drainedAt: taskInputMailbox.drainedAt })
          .from(taskInputMailbox)
          .where(
            and(
              eq(taskInputMailbox.id, r.mailboxId),
              eq(taskInputMailbox.taskId, taskId),
              eq(taskInputMailbox.deliveryId, id),
            ),
          )
          .for("update")
      : [];
    // Only undecided work remains tied to the current loop. A revision
    // replacement cannot win again; disabled access alone is reversible.
    const [policy] = r.mailboxId
      ? []
      : await tx
          .select({ current: projectLoops.currentRevisionId, deleted: projectLoops.deletedAt })
          .from(projectLoopRevisions)
          .innerJoin(projectLoops, eq(projectLoops.id, projectLoopRevisions.loopId))
          .where(
            and(eq(projectLoopRevisions.id, r.revisionId), eq(projectLoops.projectId, r.projectId)),
          )
          .for("share", { noWait: true });
    const stale =
      (!r.mailboxId && (!policy || !!policy.deleted || policy.current !== r.revisionId)) ||
      (!!remote && remote.activationEpoch !== r.activation) ||
      !!mail?.drainedAt ||
      state?.phase === "closed" ||
      state?.remote !== r.remoteId ||
      (!r.mailboxId &&
        ((!attemptId && !liveWitness) ||
          (!!attemptId && (!result || attempt?.state !== "submitted")) ||
          (!!start && mark.generation < start)));
    let post, event;
    if (stale) {
      if (r.mailboxId && mail && !mail.drainedAt)
        await tx
          .update(taskInputMailbox)
          .set({ drainedAt: await dueWorkTime(tx), dueAt: null })
          .where(eq(taskInputMailbox.id, r.mailboxId));
      r.disposition = "stale";
    } else {
      if (
        state.phase === "setup" ||
        !pin ||
        pin.projectId !== r.projectId ||
        pin.remoteId !== r.remoteId ||
        (payload.uploadRefs && evidence.logOwnerTaskId !== taskId)
      )
        return null;
      // Accepted follow-ups already own a FIFO position and a decision. A
      // rerun cannot withdraw them or turn them back into a review command.
      if (
        r.mailboxId
          ? !evidence.transfer
          : !owner ||
            !start ||
            !status ||
            status !== payload.outcome ||
            !currentMrCoverage(head, !evidence.transfer && evidence.mr ? witness : undefined) ||
            (attemptId &&
              (owner.attempt?.link.attemptId !== attemptId ||
                !mark.attempts.some((a) => a.taskId === taskId && a.attemptId === attemptId))) ||
            (evidence.mr &&
              !pinnedRequests(owner).some(
                (p) => p.prNumber === evidence.mr && p.refData.providerId === witness?.coveredMrId,
              ))
      )
        return null;
      const retained =
        evidence.transfer &&
        (await resolveRetainedForgeRemoteAuthority(
          tx,
          { accountId: input.accountId, remoteId: r.remoteId, projectId: r.projectId },
          evidence.transfer,
        ));
      if (evidence.transfer && !retained) return null;
      let message: ReturnType<typeof render> | undefined;
      if (r.mailboxId) {
        // Admission freezes the loop revision and rendered input. Recheck
        // access, not which revision would win a new routing contest.
        if (
          !retained ||
          retained.activationEpoch !== r.activation ||
          !(await revalidateForgeRemoteAuthority(tx, retained, { activation: "enabled" })) ||
          !(await isEligibleUncUser(tx, {
            accountId: input.accountId,
            projectId: r.projectId,
            userId: r.runAs,
          }))
        )
          return null;
        const [revision] = await tx
          .select()
          .from(projectLoopRevisions)
          .where(
            and(
              eq(projectLoopRevisions.id, r.revisionId),
              eq(projectLoopRevisions.projectId, r.projectId),
              eq(projectLoopRevisions.runAsUserId, r.runAs),
            ),
          )
          .for("share");
        if (
          revision?.config.action !== "follow_up" ||
          revision.config.ownerResolver !== FORGE_OWNER_RESOLVER
        )
          return null;
      } else {
        const live = await route(tx, { taskId, pin }, payload, input.receivedAt);
        if (
          !live ||
          live.activation !== r.activation ||
          live.subscriptionId !== r.subscriptionId ||
          live.revisionId !== r.revisionId ||
          live.runAs !== r.runAs
        )
          return null;
        message = live.message;
      }
      const [earlier] = await tx
        .select({ id: inbox.id })
        .from(inbox)
        .where(
          sql`${inbox.accountId}=${input.accountId} AND ${inbox.accessTarget}#>'{frozen,recipients}' @> ${JSON.stringify([{ taskId, disposition: "pending" }])}::jsonb AND (${inbox.createdAt},${inbox.id}) < (${input.createdAt},${input.id}::uuid)`,
        )
        .limit(1);
      if (earlier && !r.mailboxId) return null;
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
        message === undefined
          ? { taskId, deliveryId: id, mailboxId: r.mailboxId }
          : {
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
        r.mailboxId ? "integration:" + id : key,
      );
      if (!inputId) return null;
      if (result && attemptId && status === "failed" && !r.mailboxId) {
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
      r.disposition = "served";
      r.inputId = inputId.id;
      event = inputId.event;
      await finishRemoteFence(tx, pin);
    }
    await tx
      .update(inbox)
      .set({ accessTarget: { ...input.accessTarget, frozen: evidence } })
      .where(eq(inbox.id, input.id));
    if (
      evidence.transfer &&
      current.delivery.receiptId &&
      !r.mailboxId &&
      evidence.recipients.every((t) => t.disposition !== "pending")
    ) {
      const served = evidence.recipients.filter((t) => t.disposition === "served");
      await tx
        .update(integrationReceipts)
        .set({
          decision: served.length ? "followup" : "ignored",
          taskId: served.length === 1 ? served[0]?.taskId : null,
        })
        .where(eq(integrationReceipts.id, current.delivery.receiptId));
    }
    if (evidence.recipients.every((t) => t.disposition !== "pending")) {
      const decision = evidence.recipients.some((t) => t.inputId) ? "followup" : "ignored";
      if (evidence.transfer) {
        const { sealTransferredDelivery } = await import("./machine-transfer");
        await sealTransferredDelivery(tx, input, current.delivery, decision);
      }
      await tx
        .update(work)
        .set({
          status: "settled",
          decision,
          settledAt: await dueWorkTime(tx),
          dueAt: null,
        })
        .where(eq(work.id, id));
    }
    await publish("integration_inbox_deliveries");
    return { post, event, served: r.disposition === "served" };
  });
  if (result?.post) await publishProviderSignalReviewPostCommit(db, result.post);
  if (result?.event) await publishInsertedTaskEvent(db, result.event);
  if (result?.served) await ensurePendingInputsDrainableForTask(db, taskId);
  return !!result;
}

export async function deliverMachineCi(db: AppDb, id: string) {
  const [row] = await machineTransaction(db, (tx) => readWork(tx, id));
  if (!row) return 0;
  let count = 0;
  for (const recipient of machineReceiptSchema.parse(row.inbox.accessTarget.frozen).recipients)
    if (recipient.disposition === "pending" && (await serve(db, id, recipient.taskId))) count++;
  return count;
}
