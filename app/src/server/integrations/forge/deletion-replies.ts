import {
  forgeReplyOperation,
  stagedPrompt,
  replyEndpoint,
  outboundLaneSql,
} from "../outbound/forge-lane";
import { heldTarget, proofDigest } from "./held-route";
import { supersedePrompt } from "./prompt";
import { forgePromptCoordinatesSchema } from "./contracts";
import {
  forgeIdentityPrompts as prompts,
  integrationInboxDeliveries as deliveries,
  integrationInbox as inbox,
} from "@/server/db/schema";
import { runtimeAsleepSql } from "@/server/runtime/presence";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { runtimeInAccountSql } from "@/server/runtime/ownership";
import { repositoryServingRuntimeSql } from "@/server/runtime/repository-reach";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, sql, inArray } from "drizzle-orm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import {
  integrationOutbox as journal,
  hardDeletionRequests as requests,
  projects,
  tasks,
  taskChannels,
} from "@/server/db/schema";
import { beginProviderDispatchLease } from "@/server/db/provider-dispatch-lease";
import {
  lockRemoteCoverage,
  lockRemoteFenceTarget,
  originalReplySelection,
  type RemoteAnchor,
} from "@/server/git/remote-connection";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { deletionReplyReader } from "@/server/git/remote-credentials";
import { wakeDeletion } from "@/server/git/remote-hook-cleanup";
import type { ProviderOperation } from "@/server/runtime/protocol";
import type { Claim } from "@/server/engine/remote-deletion";
import type { HardDeletionTarget } from "@/server/engine/hard-deletion";
import { SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS } from "../slack/client-policy";
import type { DispatchOutcome, OutboxRow, ReconcileOutcome } from "../routing/registry";
import { replyPreflight, wakePendingLane } from "../outbound/processor";
import { recordDisclosureOutcome } from "../outbound/disclosure-grants";
import { forgeReplyCoordinatesSchema } from "./contracts";
import { checkpoint, recordReplyReceipt } from "./reply-fence";
import { reconcileForgeComment } from "./outbox-reconcile";

function owned(target: HardDeletionTarget) {
  return and(
    eq(journal.accountId, target.accountId),
    sql`${journal.destination}->>'provider' in ('github','gitlab')`,
    target.kind === "account" ? undefined : replyEndpoint(sql`${target.projectId}`),
  );
}
function coordinates(row: OutboxRow) {
  if (stagedPrompt(row)) {
    const c = forgePromptCoordinatesSchema.safeParse(row.destination.coordinates).data;
    if (
      !c ||
      row.resendCount !== 0 ||
      row.identityHoldId !== c.prompt.holdId ||
      row.recipientProviderUserId !== c.prompt.sender ||
      row.destination.kind !== "connection_user" ||
      row.destination.connection.connectionKey !== c.connectionKey ||
      !("op" in row.payload) ||
      row.payload.op !== "identity_prompt" ||
      row.payload.holdId !== row.identityHoldId ||
      row.disclosureGrantId ||
      row.originChannel ||
      ![c.authority, c.sourceAuthority].every(
        (a) =>
          a.accountId === row.accountId &&
          a.provider === row.destination.provider &&
          a.repository.id === c.repoId &&
          a.repository.host === c.host,
      )
    )
      return null;
    return c;
  }
  const c = forgeReplyCoordinatesSchema.safeParse(row.destination.coordinates).data;
  if (
    !c ||
    !row.taskId ||
    !row.channelId ||
    !forgeReplyOperation(row) ||
    row.subjectKind !== "task_channel" ||
    row.accountId !== c.authority.accountId ||
    row.accountId !== c.sourceAuthority.accountId ||
    row.projectId !== c.authority.anchor.projectId ||
    row.destination.provider !== c.authority.provider ||
    c.authority.provider !== c.sourceAuthority.provider ||
    c.repoId !== c.authority.repository.id ||
    c.repoId !== c.sourceAuthority.repository.id ||
    c.host !== c.authority.repository.host ||
    c.host !== c.sourceAuthority.repository.host
  )
    return null;
  return c;
}

async function promptProof(tx: Tx, row: OutboxRow) {
  if (!stagedPrompt(row)) return true;
  const c = forgePromptCoordinatesSchema.safeParse(row.destination.coordinates).data;
  if (!c) return false;
  const [origin] = await tx
    .select({ d: deliveries, i: inbox })
    .from(deliveries)
    .innerJoin(inbox, eq(inbox.id, deliveries.inboxId))
    .where(eq(deliveries.id, c.prompt.holdId))
    .for("share", { noWait: true });
  if (
    !origin ||
    origin.d.receiptId !== c.prompt.receiptId ||
    origin.d.identityGeneration !== c.prompt.generation ||
    origin.d.identityKey?.split(".")[0] !== c.prompt.key ||
    origin.i.accountId !== row.accountId ||
    origin.i.actor.providerUserId !== c.prompt.sender ||
    origin.d.identityExpiresAt?.toISOString() !== c.prompt.expiresAt ||
    origin.d.destinationProjectId !== c.authority.anchor.projectId
  )
    return false;
  const bound = heldTarget(origin.i, origin.d.destinationProjectId);
  const a = bound.authority.anchor;
  const credentialKey =
    "forge-remote:" + proofDigest([a.integrationId, a.lifecycleRevision, a.accessRevision, a.slot]);
  if (!isDeepStrictEqual(c, { ...bound, prompt: { ...c.prompt, credentialKey } })) return false;
  const [reservation] = await tx
    .select()
    .from(prompts)
    .where(eq(prompts.outboxOpId, row.id))
    .for("share", { noWait: true });
  return (
    !!reservation &&
    reservation.state !== "sent" &&
    reservation.accountId === row.accountId &&
    reservation.providerUserId === c.prompt.sender &&
    isDeepStrictEqual(reservation.coordinates, c)
  );
}
async function lockRecipient(tx: Tx, row: OutboxRow, noWait = true) {
  if (!row.taskId || !row.channelId) return;
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, row.taskId))
    .for(TASK_ROW_LOCK, noWait ? { noWait: true } : {});
  await tx
    .select({ id: taskChannels.id })
    .from(taskChannels)
    .where(eq(taskChannels.id, row.channelId))
    .for("update", noWait ? { noWait: true } : {});
}

const finished = {
  claimToken: null,
  claimExpiresAt: null,
  dueAt: null,
  retryAfter: null,
  reconcileClaimToken: null,
  reconcileClaimExpiresAt: null,
  reconcileDueAt: null,
  reconcileRetryAfter: null,
  updatedAt: sql`clock_timestamp()`,
};
type Found = Extract<ReconcileOutcome, { found: true }>;
async function finish(tx: Tx, row: OutboxRow, result: Found | null) {
  if (stagedPrompt(row)) {
    if (!result) {
      await supersedePrompt(tx, row);
      return true;
    }
    if (!(await promptProof(tx, row))) return false;
  }
  if (result && !(await recordReplyReceipt(tx, row, row, result.receipt))) return false;
  await tx
    .update(journal)
    .set(
      result
        ? {
            ...finished,
            status: "sent",
            sentAt: sql`clock_timestamp()`,
            providerMessageId: result.providerMessageId,
            receipt: result.receipt,
            lastErrorCode: null,
          }
        : { ...finished, status: "superseded", lastErrorCode: "deletion_cancelled" },
    )
    .where(eq(journal.id, row.id));
  if (result && !stagedPrompt(row))
    await recordDisclosureOutcome(tx, row, result.providerMessageId, result.receipt);
  if (row.channelId && row.laneRole) await wakePendingLane(tx, row.channelId);
  return true;
}

/** The dispatch worker may report its own result, not exercise a successor's authority. */
export async function acceptLateReply(tx: Tx, op: OutboxRow, outcome: DispatchOutcome) {
  const c = coordinates(op);
  if (!c || !op.claimToken) return false;
  // Serialize deletion ownership, not credential selection: this is evidence
  // from a completed attempt and requires no new provider authorization.
  // Shared locks exclude the start and the worker of a deletion, but not deliveries.
  const account = await lockAccountDeletionAuthority(tx, op.accountId);
  const owners = await tx
    .select({ id: projects.id, deletion: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(inArray(projects.id, [c.authority.anchor.projectId, c.sourceAuthority.anchor.projectId]))
    .orderBy(asc(projects.id))
    .for("share");
  const request = account.deletionStartedAt
    ? op.accountId
    : owners.find(({ deletion }) => deletion)?.id;
  if (!request) {
    const [active] = await tx
      .select({ id: journal.id })
      .from(journal)
      .where(
        and(
          eq(journal.id, op.id),
          eq(journal.claimToken, op.claimToken),
          sql`${journal.claimExpiresAt}>clock_timestamp()`,
        ),
      );
    if (active) return false;
  }
  // The only proof may be in this settlement; wait for writers, unlike a drain scan.
  await lockRecipient(tx, op, false);
  const [live] = await tx
    .select({ row: journal, active: sql<boolean>`${journal.claimExpiresAt}>clock_timestamp()` })
    .from(journal)
    .where(and(eq(journal.id, op.id), eq(journal.claimToken, op.claimToken)))
    .for("update");
  if (!live) return true;
  if (!request && live.active) return false;
  const row = live.row;
  if (
    (row.status !== "sending" && row.status !== "unconfirmed") ||
    !checkpoint(row) ||
    row.accountId !== op.accountId ||
    row.projectId !== op.projectId ||
    row.op !== op.op ||
    row.attempts !== op.attempts ||
    row.identityHoldId !== op.identityHoldId ||
    row.recipientProviderUserId !== op.recipientProviderUserId ||
    row.resendCount !== op.resendCount ||
    !isDeepStrictEqual(op.providerCheckpoint, row.providerCheckpoint) ||
    !isDeepStrictEqual(
      [
        row.destination,
        row.taskId,
        row.channelId,
        row.actor,
        row.payload,
        row.disclosureGrantId,
        row.disclosureGeneration,
      ],
      [
        op.destination,
        op.taskId,
        op.channelId,
        op.actor,
        op.payload,
        op.disclosureGrantId,
        op.disclosureGeneration,
      ],
    )
  )
    return true;
  if ("sent" in outcome && outcome.providerMessageId && outcome.receipt) {
    await finish(tx, row, {
      found: true,
      providerMessageId: outcome.providerMessageId,
      receipt: outcome.receipt,
    });
  } else if ("not_sent" in outcome) {
    if (request) await finish(tx, row, null);
    else
      await tx
        .update(journal)
        .set({
          ...finished,
          status: "pending",
          dueAt: sql`clock_timestamp()`,
          providerCheckpoint: null,
        })
        .where(eq(journal.id, row.id));
  }
  if (request) await wakeDeletion(tx, request);
  return true;
}

export async function checkDeletionReplyFrame(
  tx: Tx,
  anchor: RemoteAnchor,
  op: ProviderOperation | null,
  owner: { id: string; claimToken: string },
  deletion: { requestId: string; token: string },
  budget: number,
) {
  const [snapshot] = await tx.select().from(journal).where(eq(journal.id, owner.id));
  const c = snapshot && coordinates(snapshot);
  const cp = snapshot && checkpoint(snapshot);
  if (
    !snapshot ||
    !c ||
    !cp ||
    !isDeepStrictEqual(c.authority.anchor, anchor) ||
    snapshot.status !== "unconfirmed" ||
    snapshot.reconcileClaimToken !== owner.claimToken ||
    (op &&
      !(
        stagedPrompt(snapshot) &&
        op.type === "getCommentTarget" &&
        op.target.kind === c.targetKind &&
        op.target.number === c.number &&
        op.expectedRepositoryId === c.repoId
      ) &&
      (op.type !== "findCommentByMarker" ||
        op.target.kind !== c.targetKind ||
        op.target.number !== c.number ||
        op.marker !== cp.marker ||
        op.authorId !== cp.authorId ||
        op.expectedRepositoryId !== c.repoId))
  )
    throw new CoverageChangedError();
  const account = await lockRemoteCoverage(tx, anchor.accountId, { deletionOwned: true });
  for (const a of [c.authority.anchor, c.sourceAuthority.anchor].sort((a, b) =>
    a.remoteId.localeCompare(b.remoteId),
  )) {
    await lockRemoteFenceTarget(tx, a);
    await originalReplySelection(tx, a);
  }
  const requestId = deletion.requestId;
  const scope = account.deletionStartedAt
    ? and(eq(requests.kind, "account"), eq(requests.id, anchor.accountId))
    : and(
        eq(requests.kind, "project"),
        eq(requests.projectId, requestId),
        inArray(requests.projectId, [
          c.authority.anchor.projectId,
          c.sourceAuthority.anchor.projectId,
        ]),
        sql`exists(select from projects where id=${requestId} and account_id=${anchor.accountId} and canvas_deletion_started_at is not null)`,
      );
  const [request] = await tx
    .select({ id: requests.id })
    .from(requests)
    .where(
      and(
        scope,
        eq(requests.accountId, anchor.accountId),
        eq(requests.id, requestId),
        eq(requests.claimToken, deletion.token),
        sql`${requests.blockedReason} is null and ${requests.claimUntil}>clock_timestamp()+${budget}*interval '1 millisecond'`,
      ),
    )
    .for("no key update", { noWait: true });
  const [row] = await tx
    .select()
    .from(journal)
    .where(
      and(
        eq(journal.id, owner.id),
        sql`${journal.reconcileClaimExpiresAt}>clock_timestamp()+${budget}*interval '1 millisecond' and to_timestamp(${cp.reconcileAfter}::double precision / 1000)<=clock_timestamp()`,
      ),
    )
    .for("update", { noWait: true });
  if (!request || !isDeepStrictEqual(row, snapshot) || !(await promptProof(tx, snapshot)))
    throw new CoverageChangedError();
}

const capability = "repository-bound-reads-v1";
async function originalGrantsAvailable(tx: Tx, c: NonNullable<ReturnType<typeof coordinates>>) {
  try {
    await originalReplySelection(tx, c.sourceAuthority.anchor);
    await originalReplySelection(tx, c.authority.anchor);
    return true;
  } catch (error) {
    if (!(error instanceof CoverageChangedError)) throw error;
    return false;
  }
}

const readGate = sql`greatest(${journal.claimExpiresAt},${journal.reconcileClaimExpiresAt},${journal.providerDispatchLeaseUntil},${journal.reconcileRetryAfter},${journal.reconcileDueAt})`;
// Keep local cancellation and provider demand in the same bounded queue.
// Only an exact checkpoint is a reason to poll; other evidence still blocks
// the cascade. Claim and socket checks remain authoritative.
const cpJson = journal.providerCheckpoint;
const windowMs = sql`${cpJson}->>'reconcileAfter'`;
const readCheckpoint = sql`(${cpJson}->>'opId'=${journal.id}::text
 and ${cpJson}->>'resendCount'=${journal.resendCount}::text
 and ${cpJson}->>'marker'='<!-- unc:outbox:'||${journal.id}::text||' -->'
 and ${cpJson}->>'commentId' is null and ${cpJson}->>'authorId' is not null
 and ${cpJson}->'coordinates'=${journal.destination}->'coordinates'
 and ${windowMs} ~ '^[0-9]{1,14}$')`;
const preflight = sql`${cpJson}=jsonb_build_object('stage','reply_preflight','opId',${journal.id},
 'resendCount',${journal.resendCount},'claimToken',${journal.claimToken})`;
const replyWork = sql`${outboundLaneSql(true)}
 and ((${journal.status} in ('pending','failed') and (${cpJson} is null or ${preflight} or ${readCheckpoint}))
 or (${journal.status}='sending' and ${preflight})
 or (${journal.status} in ('sending','unconfirmed') and ${readCheckpoint}))`;
const nextWork = sql`greatest(${readGate},case when ${journal.status} in ('sending','unconfirmed')
 and ${windowMs} ~ '^[0-9]{1,14}$' then to_timestamp((${windowMs})::double precision / 1000) end)`;
export async function claimReplies(tx: Tx, { target, requestId }: Claim) {
  const rows = await tx
    .select()
    .from(journal)
    .where(and(owned(target), replyWork, sql`(${nextWork}>clock_timestamp()) is not true`))
    .orderBy(journal.updatedAt, journal.id)
    .limit(32)
    .for("update", { noWait: true });
  const selected: OutboxRow[] = [];
  let asleep: boolean | undefined;
  let waiting = false;
  for (const row of rows) {
    const c = coordinates(row);
    if (!c) continue;
    const cp = checkpoint(row);
    if (
      row.status === "pending" ||
      row.status === "failed" ||
      (row.status === "sending" && isDeepStrictEqual(row.providerCheckpoint, replyPreflight(row)))
    ) {
      if (
        !row.providerCheckpoint ||
        isDeepStrictEqual(row.providerCheckpoint, replyPreflight(row)) ||
        cp
      ) {
        await lockRecipient(tx, row);
        await finish(tx, row, null);
      }
      continue;
    }
    if (!cp || cp.reconcileAfter > Date.now() || !(await promptProof(tx, row))) continue;
    if (asleep === undefined) {
      // A fresh compatible session ranks ahead of sleeping ones. No candidate
      // or a lost grant still takes the normal failure path.
      const reader = repositoryServingRuntimeSql(
        sql`${target.accountId}`,
        null,
        undefined,
        capability,
      );
      const sleeping = await tx.execute(
        sql`select 1 from runtimes where id=${reader} and ${runtimeAsleepSql()}`,
      );
      asleep = sleeping.rows.length > 0;
    }
    if (asleep && (await originalGrantsAvailable(tx, c))) {
      waiting = true;
      continue;
    }
    const [claimed] = await tx
      .update(journal)
      .set({
        status: "unconfirmed",
        dueAt: null,
        reconcileClaimToken: randomUUID(),
        reconcileClaimExpiresAt: sql`clock_timestamp()+interval '4 minutes'`,
        reconcileDueAt: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(journal.id, row.id))
      .returning();
    if (claimed) selected.push(claimed);
    if (selected.length === 4) break;
  }
  // Claiming the parent clears its due time. Keep demand visible to a hosted
  // poll that runs after this worker, without leasing or backing off the child.
  if (waiting) await wakeDeletion(tx, requestId);
  return selected;
}

export async function readReply(db: AppDb, claim: Claim, row: OutboxRow): Promise<Found | null> {
  const c = coordinates(row),
    cp = checkpoint(row);
  if (!c || !cp || !row.reconcileClaimToken) return null;
  const deletion = { requestId: claim.requestId, token: claim.token };
  const owner = { kind: "outbox" as const, id: row.id, claimToken: row.reconcileClaimToken };
  try {
    const dispatchLease = await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, row.accountId, { deletionOwned: true });
      await checkDeletionReplyFrame(
        tx,
        c.authority.anchor,
        null,
        owner,
        deletion,
        SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS,
      );
      return beginProviderDispatchLease(tx, owner, SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS);
    });
    const reader = deletionReplyReader(db, c.authority.anchor, { dispatchLease }, deletion);
    if (stagedPrompt(row)) {
      const current = await reader.getCommentTarget({
        target: { kind: c.targetKind, number: c.number },
      });
      if (current.confidential !== c.confidential) return null;
    }
    const result = await reconcileForgeComment(reader, row, cp);
    return "found" in result ? result : null;
  } catch {
    return null;
  }
}

export async function settleReplies(
  tx: Tx,
  claim: Claim,
  rows: OutboxRow[],
  proofs: (Found | null)[],
) {
  for (const [index, snapshot] of rows.entries()) {
    await lockRecipient(tx, snapshot);
    const [row] = await tx
      .select()
      .from(journal)
      .where(
        and(
          owned(claim.target),
          eq(journal.id, snapshot.id),
          eq(journal.status, "unconfirmed"),
          sql`${journal.reconcileClaimExpiresAt}>clock_timestamp()`,
        ),
      )
      .for("update", { noWait: true });
    if (
      !row ||
      row.reconcileClaimToken !== snapshot.reconcileClaimToken ||
      row.resendCount !== snapshot.resendCount ||
      row.attempts !== snapshot.attempts ||
      row.claimToken !== snapshot.claimToken ||
      row.identityHoldId !== snapshot.identityHoldId ||
      row.recipientProviderUserId !== snapshot.recipientProviderUserId ||
      row.channelId !== snapshot.channelId ||
      row.taskId !== snapshot.taskId ||
      !isDeepStrictEqual(row.payload, snapshot.payload) ||
      !isDeepStrictEqual(row.actor, snapshot.actor) ||
      !isDeepStrictEqual(row.providerCheckpoint, snapshot.providerCheckpoint) ||
      !isDeepStrictEqual(row.destination, snapshot.destination)
    )
      continue;
    const result = proofs[index];
    if (result && (await finish(tx, row, result))) continue;
    await tx
      .update(journal)
      .set({
        reconcileClaimToken: null,
        reconcileClaimExpiresAt: null,
        reconcileDueAt: null,
        reconcileRetryAfter: sql`clock_timestamp()+interval '1 minute'`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(journal.id, row.id));
  }
  // An unleased fifth lookup or 33rd cancellation outranks a parked hook.
  const [wake] = await tx
    .select({ at: sql<string | null>`min(greatest(${nextWork},statement_timestamp()))` })
    .from(journal)
    .where(and(owned(claim.target), replyWork));
  if (wake?.at)
    await tx
      .update(requests)
      .set({ dueAt: sql`least(${requests.dueAt},${wake.at}::timestamptz)` })
      .where(and(eq(requests.id, claim.requestId), eq(requests.claimToken, claim.token)));
}
export async function pendingReplies(tx: Tx, target: HardDeletionTarget) {
  const [row] = await tx
    .select({ id: journal.id })
    .from(journal)
    .where(
      and(
        owned(target),
        sql`(${journal.providerDispatchLeaseUntil}>clock_timestamp() or
          (${journal.status} not in ('sent','superseded') and not (
          ${journal.status} in ('failed','unconfirmed') and ${journal.resolution} is not distinct from 'dismissed'
          and ${journal.resolvedAt} is not null and ${journal.dueAt} is null and ${journal.reconcileDueAt} is null
          and ${journal.claimToken} is null and ${journal.reconcileClaimToken} is null
          and ${journal.destination}#>>'{coordinates,authority,mode}' is distinct from 'remote'
          and ${journal.destination}#>>'{coordinates,stagedUnproven}' is distinct from 'true')))`,
      ),
    )
    .limit(1);
  return !!row;
}

/** The original author and both grants must still be provable before waking a runtime. */
export async function replyDeletionDemand(tx: Tx, runtimeId: string, now: Date, quiet: boolean) {
  // A lease does not name its sender. A newly preferred runtime can take
  // future reads, but cannot take over an already dispatched operation.
  const busyLease = sql<boolean>`greatest(${journal.providerDispatchLeaseUntil},${journal.reconcileClaimExpiresAt})>${now}`;
  const rows = await tx
    .select({ row: journal, busy: busyLease })
    .from(journal)
    .innerJoin(
      requests,
      and(
        eq(requests.accountId, journal.accountId),
        sql`${requests.blockedReason} is null and (
    (${requests.kind}='account' and exists(select from accounts a where a.id=${requests.accountId} and a.deletion_started_at is not null))
    or (${requests.kind}='project' and ${replyEndpoint(sql`${requests.projectId}`)}
     and exists(select from projects p join accounts a on a.id=p.account_id where p.id=${requests.projectId} and p.canvas_deletion_started_at is not null and a.deletion_started_at is null)))`,
      ),
    )
    .where(
      and(
        inArray(journal.status, ["sending", "unconfirmed"]),
        sql`${journal.destination}#>>'{coordinates,authority,mode}'='remote'
    and ((${quiet} and ${busyLease} and exists(select from runtimes sender
          where sender.id=${runtimeId} and ${runtimeInAccountSql("sender", sql`${journal.accountId}`)}
          and ${capability}=any(sender.capabilities)))
      or (${repositoryServingRuntimeSql(sql`${journal.accountId}`, null, now, capability)}=${runtimeId}
      and greatest(${requests.dueAt},${requests.retryNotBefore},${readGate})<=${now}))`,
      ),
    );
  for (const { row, busy } of rows) {
    const cp = checkpoint(row),
      c = coordinates(row);
    if (!cp || !c) continue;
    if (quiet && busy) return true;
    if (cp.reconcileAfter > now.getTime()) continue;
    if (await originalGrantsAvailable(tx, c)) return true;
  }
  return false;
}
