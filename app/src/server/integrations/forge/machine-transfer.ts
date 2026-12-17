import { readFile } from "node:fs/promises";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  forgeCiHeadStates as heads,
  instanceSettings,
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  integrationReceipts,
  taskInputMailbox as mailbox,
  pendingAgentInputs,
  projectGitRemotes,
  projectLoopRevisions,
  projects,
  resultAttempts,
  resultAttemptPublications,
  resultItems,
  tasks,
  uploads,
} from "@/server/db/schema";
import { fence, pendingWork } from "@/server/git/backfill-fence";
import { legacyOriginId, legacyPatId } from "@/server/git/legacy-authority";
import { sameRepositoryUrl } from "@/server/git/repo-url";
import {
  checkUpgrade,
  completedTransfers,
  transferCompletion,
  machineReceipt,
  releaseReceipt,
  type MachineReceipt,
  type ReleaseReceipt,
  type UpgradeReceipt,
  type UpgradeState,
} from "@/server/git/upgrade-state";
import { hashTaskStatePayload as hash } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import { ciOutcomeOccurrenceId, pinnedEpisodeStart } from "./ci-outcome-occurrence";
import {
  forgeAuthorityKind,
  forgeFrozenAuthoritySchema,
  forgeConnectionKey,
  forgeCiPayloadSchema,
} from "./contracts";
import { MACHINE_MODE } from "./machine-inbox";
import { machineReceiptSchema } from "./machine-progress";

function binding(b: UpgradeReceipt) {
  return { version: 1 as const, run: b.run, database: b.database, baseline: hash(b) };
}
type Input = typeof inbox.$inferSelect;
type Delivery = typeof work.$inferSelect;

function evidence(i: Input, d: Delivery) {
  const { recipients, ...frozen } = machineReceiptSchema.parse(i.accessTarget.frozen);
  return hash({
    id: d.id,
    receipt: d.receiptId,
    account: i.accountId,
    inbox: i.id,
    key: i.connectionKey,
    occurrence: i.occurrenceId,
    provider: i.provider,
    payload: i.payload,
    candidates: d.candidates,
    frozen,
    recipients: recipients.map(
      ({
        taskId,
        attemptId,
        projectId,
        remoteId,
        revisionId,
        subscriptionId,
        activation,
        runAs,
        mailboxId,
      }) => ({
        taskId,
        attemptId,
        projectId,
        remoteId,
        revisionId,
        subscriptionId,
        activation,
        runAs,
        mailboxId: mailboxId ?? null,
      }),
    ),
  });
}

async function convert(tx: Tx, i: Input, d: Delivery, box?: typeof mailbox.$inferSelect) {
  const payload = forgeCiPayloadSchema.safeParse(i.payload).data;
  const mark = payload?.settlement;
  const authority = forgeFrozenAuthoritySchema.safeParse(i.accessTarget.frozen).data;
  if (
    !authority ||
    !mark ||
    !payload.headSha ||
    !payload.outcome ||
    payload.routingRefusal ||
    !i.actor.machine ||
    i.accessTarget.kind !== forgeAuthorityKind(authority.provider) ||
    i.accountId !== authority.accountId ||
    d.accountId !== i.accountId ||
    i.provider !== authority.provider ||
    i.connectionKey !== forgeConnectionKey(authority.provider, authority.config) ||
    hash(payload.repository) !== hash(authority.repository) ||
    d.decisionReserved ||
    d.decisionGroupId ||
    d.identityHoldActive ||
    d.decisionState ||
    (box
      ? d.status !== "settled" ||
        d.decision !== "followup" ||
        d.taskId !== box.taskId ||
        box.sourceChannelIds.length > 0
      : d.status !== "pending" || !d.receiptId || d.decision)
  )
    return "missing original authority or disposition";
  const [head] = await tx.select().from(heads).where(eq(heads.id, mark.headStateId));
  if (
    !head ||
    head.headSha !== payload.headSha ||
    head.accountId !== i.accountId ||
    head.provider !== i.provider ||
    head.host !== payload.repository.host ||
    head.forgeRepoId !== payload.repository.id ||
    i.occurrenceId !== ciOutcomeOccurrenceId(head, mark.generation) ||
    mark.generation > head.generation ||
    (!box &&
      (head.inventoryStatus !== payload.outcome ||
        head.coveredDemandRevision !== head.demandRevision ||
        mark.generation < (await pinnedEpisodeStart(tx, head))))
  )
    return "unproved episode";
  const [prior] = await tx
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.integrationDeliveryId, d.id));
  const [receipt] = await tx
    .select()
    .from(integrationReceipts)
    .where(
      and(
        eq(integrationReceipts.accountId, i.accountId),
        eq(integrationReceipts.provider, i.provider),
        eq(integrationReceipts.connectionKey, i.connectionKey),
        eq(integrationReceipts.occurrenceId, i.occurrenceId),
      ),
    );
  if (
    prior ||
    (box
      ? !receipt ||
        receipt.taskId !== box.taskId ||
        receipt.id !== d.receiptId ||
        receipt.decision !== "followup" ||
        receipt.payloadHash !== i.payloadHash
      : !receipt ||
        receipt.id !== d.receiptId ||
        receipt.payloadHash !== i.payloadHash ||
        receipt.decision ||
        receipt.tombstone)
  )
    return "ambiguous input progress";
  let mr: number | undefined;
  const recipients = [];
  // Accepted mail is addressed by the committed receipt, not by a list
  // of attempts eligible for a review that may never have existed.
  const targets = box ? [{ taskId: box.taskId, attemptId: null }] : mark.attempts;
  if (!targets.length || targets.length !== new Set(targets.map((a) => a.taskId)).size)
    return "unproved original recipient";
  if (payload.uploadRefs && targets.length !== 1) return "ambiguous logs";
  for (const { taskId, attemptId } of targets) {
    const [owner] = await tx
      .select({
        task: tasks,
        remote: projectGitRemotes,
        hold: projects.gitUpgrade,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(
        projectGitRemotes,
        and(
          eq(projectGitRemotes.id, tasks.remoteId),
          eq(projectGitRemotes.projectId, tasks.projectId),
        ),
      )
      .where(eq(tasks.id, taskId));
    if (!owner || (i.taskId && i.taskId !== taskId) || (d.taskId && d.taskId !== taskId))
      return "task owner missing";
    if (attemptId !== null) {
      const [attempt] = await tx
        .select({ id: resultAttempts.id })
        .from(resultAttempts)
        .innerJoin(resultItems, eq(resultItems.attemptId, resultAttempts.id))
        .where(
          and(
            eq(resultAttempts.taskId, taskId),
            eq(resultAttempts.id, attemptId),
            eq(resultAttempts.state, "submitted"),
            eq(resultItems.role, "primary"),
            eq(resultItems.snapshotHeadSha, head.headSha),
            eq(resultItems.snapshotProvider, head.provider),
            eq(resultItems.snapshotSourceTaskId, taskId),
          ),
        );
      if (!attempt) return "attempt missing or decided";
    }
    if (head.provider === "gitlab" && attemptId !== null) {
      const [d] = await tx
        .select()
        .from(resultAttemptPublications)
        .where(
          and(
            eq(resultAttemptPublications.taskId, taskId),
            eq(resultAttemptPublications.attemptId, attemptId),
          ),
        );
      if (
        !d ||
        d.submittedHeadSha !== head.headSha ||
        d.provider !== "gitlab" ||
        (mr !== undefined && mr !== d.providerPullRequestNumber)
      )
        return "ambiguous MR inventory";
      // A scalar union cannot attest which MR failed. Do not initialize a
      // new scope over an outstanding receipt or route it to a new owner.
      const witness = head.prWitnesses.find(
        (w) =>
          w.prNumber === d.providerPullRequestNumber && w.coveredMrId === d.providerPullRequestId,
      );
      if (
        !witness?.episodeStart ||
        witness.episodeStart > mark.generation ||
        witness.status !== payload.outcome ||
        !witness.fingerprint ||
        witness.fingerprint !== head.lastFingerprint
      )
        return "unproved GitLab CI scope";
      mr = d.providerPullRequestNumber;
    }
    const { remote, hold } = owner;
    const { projectId } = remote;
    const config = authority.config;
    const sourceId =
      config.via === "pat"
        ? config.projectId === projectId &&
          authority.secretId &&
          authority.secretUpdatedAt &&
          legacyPatId(remote, {
            secretId: authority.secretId,
            secretUpdatedAt: authority.secretUpdatedAt,
          })
        : config.integrationId;
    if (
      !sourceId ||
      remote.id !== legacyOriginId(remote) ||
      remote.accountId !== i.accountId ||
      !head.projectIds.includes(projectId) ||
      remote.gitProvider !== head.provider ||
      remote.forgeRepoId !== head.forgeRepoId ||
      !sameRepositoryUrl(remote.repoUrl, authority.repository.url, head.provider) ||
      remote.forgeAutomation?.connectionKey !== i.connectionKey ||
      (hold ? hold.source?.id !== sourceId : remote.state !== "attached")
    )
      return "repository mapping missing";
    const matches = d.candidates.filter(
      (c) =>
        c.enabled &&
        c.projectId === projectId &&
        c.action === "follow_up" &&
        (!d.selectedSubscriptionId || c.subscriptionId === d.selectedSubscriptionId),
    );
    const candidate = matches[0];
    if (
      !candidate ||
      matches.length !== 1 ||
      (d.selectedRevisionId && candidate.revisionId !== d.selectedRevisionId)
    )
      return "ambiguous subscription";
    const [revision] = await tx
      .select()
      .from(projectLoopRevisions)
      .where(
        and(
          eq(projectLoopRevisions.id, candidate.revisionId),
          eq(projectLoopRevisions.loopId, candidate.loopId),
        ),
      );
    if (!revision?.runAsUserId) return "missing execution identity";
    if (payload.uploadRefs) {
      const refs = [...payload.uploadRefs.matchAll(/upload:\/\/([^\s)]+)/g)];
      if (!refs.length) return "unproved log references";
      for (const [, id] of refs) {
        const [upload] = await tx
          .select()
          .from(uploads)
          .where(eq(uploads.id, id ?? ""));
        if (upload?.taskId !== taskId || upload.projectId !== projectId) return "log owner changed";
      }
    }
    recipients.push({
      taskId,
      projectId,
      remoteId: remote.id,
      attemptId,
      runAs: revision.runAsUserId,
      activation: remote.forgeAutomationEpoch,
      subscriptionId: candidate.subscriptionId,
      revisionId: candidate.revisionId,
      disposition: "pending",
      mailboxId: box?.id,
    });
  }
  const frozen = machineReceiptSchema.parse({
    mode: MACHINE_MODE,
    head: head.id,
    transfer: authority,
    mr,
    recipients,
    logOwnerTaskId: payload.uploadRefs ? targets[0]?.taskId : null,
  });
  const [saved] = await tx
    .update(inbox)
    .set({ accessTarget: { kind: i.accessTarget.kind, frozen } })
    .where(eq(inbox.id, i.id))
    .returning();
  if (!saved) throw Error("Lost transfer");
  await tx
    .update(work)
    .set({
      status: "pending",
      claimUntil: null,
      claimToken: null,
      decisionClaimUntil: null,
      decisionClaimToken: null,
      decisionDueAt: null,
      dueAt: sql`clock_timestamp()`,
    })
    .where(eq(work.id, d.id));
  if (box)
    await tx
      .update(mailbox)
      .set({ claimToken: null, claimUntil: null, dueAt: null })
      .where(eq(mailbox.id, box.id));
  return { id: d.id, evidence: evidence(saved, d) };
}

async function stopped(tx: Tx) {
  await tx.execute(
    sql`lock table task_input_mailbox,pending_agent_inputs,integration_receipts,project_loop_revisions,uploads in share mode nowait`,
  );
  const preflight = await readFile(
    new URL("../../../../scripts/gitlab-tag-replay-preflight.sql", import.meta.url),
    "utf8",
  );
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Read-only stopped receipt inventory.
  if ((await tx.execute(sql.raw(preflight))).rows.length) throw Error("Missing GitLab tag receipt");
  const live = await tx.execute(sql`select id from forge_ci_head_states where claim_until>now()
 union all select d.id from integration_inbox_deliveries d join integration_inbox i on d.inbox_id=i.id where i.provider in ('github','gitlab') and (d.claim_until>now() or d.decision_claim_until>now())
 union all select id from task_input_mailbox where claim_until>now()`);
  if (live.rows.length) throw Error("Live delivery lease");
}
function scalarRows(tx: Tx) {
  return tx
    .select({ i: inbox, d: work, box: mailbox })
    .from(inbox)
    .innerJoin(work, eq(work.inboxId, inbox.id))
    .leftJoin(mailbox, and(eq(mailbox.deliveryId, work.id), isNull(mailbox.drainedAt)))
    .where(
      sql`${inbox.provider} in ('github','gitlab') and ${inbox.payload}->>'kind'='ci' and (${inbox.payload} ? 'settlement' or ${inbox.occurrenceId} like 'ci-outcome:%')`,
    )
    .orderBy(work.id);
}
async function inventory(tx: Tx) {
  return (await pendingWork(tx, sql.empty(), true)).rows
    .map(({ kind, id }) => ({ kind, id }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

/** Only durable completion lets live deletion discard the original transfer evidence. */
export async function sealedTransfer(tx: Tx, input: Input, delivery: Delivery) {
  if (delivery.status !== "settled" || !delivery.decision) return false;
  const [saved] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_machine"));
  const [released] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_release"));
  if (!saved || !released) return false;
  const machine = machineReceipt.parse(saved.value);
  const release = releaseReceipt.parse(released.value);
  return (
    hash(machine) === release.machine &&
    machine.transfers.some(
      (t) => t.id === delivery.id && t.evidence === evidence(input, delivery),
    ) &&
    completedTransfers(release, machine).get(delivery.id) === delivery.decision
  );
}

/** Called only in the transaction settling the final original recipient. */
export async function sealTransferredDelivery(
  tx: Tx,
  input: Input,
  delivery: Delivery,
  decision: "followup" | "ignored",
) {
  const [released] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_release"))
    .for("update");
  const release = releaseReceipt.parse(released?.value);
  const [saved] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_machine"));
  const machine = machineReceipt.parse(saved?.value);
  const entry = machine.transfers.find((t) => t.id === delivery.id);
  if (
    !entry ||
    entry.evidence !== evidence(input, delivery) ||
    hash(machine) !== release.machine ||
    completedTransfers(release, machine).has(delivery.id)
  )
    throw Error("Inconsistent original delivery");
  const completed = [...(release.completed ?? []), transferCompletion(release, entry, decision)];
  await tx
    .update(instanceSettings)
    .set({ value: releaseReceipt.parse({ ...release, completed }) })
    .where(eq(instanceSettings.key, "git_release"));
}

async function verify(tx: Tx, b: UpgradeReceipt) {
  const [saved] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_machine"))
    .for("update");
  const machine = machineReceipt.parse(saved?.value);
  if (machine.run !== b.run || machine.database !== b.database || machine.baseline !== hash(b))
    throw Error("Wrong machine baseline");
  const [released] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_release"));
  const done = released
    ? completedTransfers(releaseReceipt.parse(released.value), machine)
    : new Map<string, string>();
  const remaining = new Map(machine.transfers.map((r) => [r.id, r.evidence]));
  for (const { d, i, box } of await scalarRows(tx)) {
    const marker = machineReceiptSchema.safeParse(i.accessTarget.frozen).data;
    if (marker?.transfer) {
      if (remaining.get(d.id) !== evidence(i, d)) throw Error("Inconsistent original delivery");
      const pending = marker.recipients.filter((r) => r.disposition === "pending");
      const disposition = done.get(d.id);
      if (disposition) {
        if (pending.length || d.status !== "settled" || d.decision !== disposition || box)
          throw Error("Inconsistent completed transfer");
      } else if (
        !pending.length ||
        d.status !== "pending" ||
        pending.some((r) => r.mailboxId && (box?.id !== r.mailboxId || box.taskId !== r.taskId))
      ) {
        throw Error("Missing pending transfer evidence");
      }
      remaining.delete(d.id);
    } else if (
      !marker &&
      (d.status !== "settled" || box) &&
      !machine.blocked.some((r) => r.id === d.id)
    )
      throw Error("Unmatched stopped delivery");
  }
  for (const id of done.keys()) remaining.delete(id);
  if (remaining.size) throw Error("Missing original delivery");
  return machine;
}

/** @public Matched runner callback after conversion under its session and table fences. */
export async function transferStoppedMachine(tx: Tx) {
  const b = await checkUpgrade(tx);
  await stopped(tx);
  const [prior] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_machine"));
  if (prior) {
    const saved = await verify(tx, b);
    const [released] = await tx
      .select()
      .from(instanceSettings)
      .where(eq(instanceSettings.key, "git_release"));
    if (!released && hash(saved.work) !== hash(await inventory(tx)))
      throw Error("Stopped inventory changed");
    return;
  }
  const machine: MachineReceipt = { ...binding(b), transfers: [], blocked: [], work: [] };
  for (const { i, d, box } of await scalarRows(tx)) {
    if (d.status === "settled" && !box) continue;
    const result = await convert(tx, i, d, box ?? undefined);
    if (typeof result === "string") machine.blocked.push({ id: d.id, reason: result });
    else machine.transfers.push(result);
  }
  machine.work = await inventory(tx);
  await tx
    .insert(instanceSettings)
    .values({ key: "git_machine", value: machineReceipt.parse(machine) });
  await verify(tx, b);
}

interface Clearance {
  baseline: UpgradeReceipt;
  machine: MachineReceipt;
  holds: { id: string; git_upgrade: UpgradeState }[];
  outstanding: MachineReceipt["work"];
}
/** @public Final owner checks every independent hold under the same fence. The
 * returned digest must identify this exact inventory, not just the connection. */
export async function releaseMachine(
  tx: Tx,
  clear?: (tx: Tx, input: Clearance) => Promise<string | null>,
) {
  await fence(tx);
  const baseline = await checkUpgrade(tx);
  const machine = await verify(tx, baseline);
  if (machine.blocked.length)
    throw Error(
      "Unproved machine work: " + machine.blocked.map((r) => r.id + ": " + r.reason).join(", "),
    );
  const [released] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_release"));
  if (released) return;
  await stopped(tx);
  const rows = await tx
    .select({ id: projects.id, state: projects.gitUpgrade })
    .from(projects)
    .where(sql`${projects.gitUpgrade} is not null`)
    .orderBy(projects.id)
    .for("update");
  const holds = rows.map(({ id, state }) => {
    if (!state || (state.source && state.status !== "verified"))
      throw Error("Unverified connection");
    return { id, git_upgrade: state };
  });
  const missing = await tx
    .select({ id: projectGitRemotes.id })
    .from(projectGitRemotes)
    .where(eq(projectGitRemotes.state, "quarantined"))
    .limit(1);
  if (missing.length) throw Error("Unverified connection");
  const pending = await inventory(tx);
  if (hash(pending) !== hash(machine.work)) throw Error("Stopped inventory changed");
  const outstanding = pending.filter(
    (w) => w.kind !== "forge delivery" || !machine.transfers.some((t) => t.id === w.id),
  );
  const input = { baseline, machine, holds, outstanding };
  const clearance = hash(input);
  if (!clear || (await clear(tx, structuredClone(input))) !== clearance)
    throw Error("Independent release holds");
  const value: ReleaseReceipt = releaseReceipt.parse({
    ...binding(baseline),
    machine: hash(machine),
    holds,
    clearance,
  });
  await tx.insert(instanceSettings).values({ key: "git_release", value });
  await tx
    .update(projects)
    .set({ gitUpgrade: null })
    .where(sql`${projects.gitUpgrade} is not null`);
  await checkUpgrade(tx);
}
