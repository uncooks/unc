import { stagedPrompt } from "./forge-lane";
import {
  promptLinkingUnavailable,
  promptRetracted,
  sweepInactivePrompts,
  reservePrompt,
  disposeFailedPrompt,
  supersedePrompt,
} from "../forge/prompt";
import { isDeepStrictEqual } from "node:util";
import { lockReplyOwner, recordReplyReceipt } from "../forge/reply-fence";
import { withDbRetry } from "@/server/db/retry";
import { replyOwnersOpen, stagedOperation, outboundLaneSql } from "./forge-lane";
import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { recordSlackDmChooserWitness } from "../slack/dm-chooser-witness";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { outboxEnqueueObservationSql, outboxExternalSuppressedSql } from "./external-predicates";
import {
  startExternalOutboxAttempt,
  carryExternalOutboxAttempt,
  externalOutboxAttemptNow,
  settleExternalOutboxClaim,
} from "./external-failure";
import {
  externalOutboxRetryError,
  externalOutboxRetryOperation,
  outboxOperationFirstFailedAt,
} from "./external-retry";
import {
  recordExternalFailure,
  externalRetryDecision,
  clearExternalFailureCause,
  externalFailureFromError,
  ExternalCauseBlockedError,
} from "@/server/external-failure";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { recordProviderHealth } from "./provider-health";
import { recordBootstrapResultFailures, recordDeliveryFailure } from "./delivery-failure-record";
/* eslint-disable @typescript-eslint/no-restricted-types -- untrusted provider results and caught failures are narrowed before persistence. */
import {
  forgeOutboxRowSql,
  isRepositoryRuntimeWaitable,
  REPOSITORY_RUNTIME_WAIT_MS,
  repositoryReachAccounts,
  repositoryRuntimeNotHeldSql,
} from "@/server/runtime/repository-reach";
import {
  beginProviderDispatchLease,
  assertProviderDispatchLease,
  assertNormalProviderDispatch,
  providerDispatchSignal,
  type ProviderDispatchLease,
} from "@/server/db/provider-dispatch-lease";
import { SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS } from "../slack/client-policy";
import type { ProviderAttemptOptions } from "../provider-registry";
import {
  assertAccountDeletionAuthorityHeld,
  assertAccountNotDeleting,
  AccountDeletionStartedError,
  lockAccountDeletionAuthority,
} from "@/server/db/account-deletion-authority";
import {
  lockNormalWorkProjects,
  ProjectDeletionStartedError,
} from "@/server/db/normal-work-authority";
import {
  prelockOutboundNotice,
  prelockOutboundNoticeRoot,
  prepareOutboundNoticeEvidence,
  prepareOutboundNotice,
  recordOutboundNoticeOutcome,
  authorizeOutboundNoticeHistoricalOutcome,
  OutboundNoticeDiscoveryChanged,
  type NoticePresentation,
} from "./notice-kinds";
import { materializeChannelRebind, pendingChannelRebinds } from "./channel-rebind";
import { materializeChannelStatusRefresh, pendingChannelStatusRefreshes } from "./status-refresh";
import { markChannelAddressedAnswered } from "./status-snapshot";
import { prelockDisclosureCleanup, prepareDisclosureCleanup } from "./disclosure-roots";
import { assertDisclosureSend, recordDisclosureOutcome } from "./disclosure-grants";
import { automaticResultDestinationAllowed, closeTaskChannel } from "./channels";
import { readResultAudienceContext } from "./result-audience";
import { randomUUID } from "node:crypto";
import {
  getColumns,
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  accounts,
  integrationOutbox,
  integrationInboxDeliveries,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { registerDueWorkJob, type DueWorkJob } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { Tx } from "@/server/task-state/tx";
import {
  assertSendAuthorityProof,
  readSendAuthorityProof,
  getAuthorityKind,
  getIntegrationProvider,
  type ChannelOutboundSpec,
  type DispatchOutcome,
  type OutboundDestinationInput,
  type OutboxRow,
  type ReconcileOutcome,
  type SendAuthorityProof,
} from "../routing/registry";
import { prepareOutboxRootClaim, settleOutboxRoot } from "./roots";
import { writeProviderCheckpoint } from "./checkpoints";
import { OutboxError, outboxWorkerBoundary } from "./errors";
import { assertJsonbSafe } from "../routing/jsonb-safe";
import type { JsonValue } from "@/lib/json-value";
import { retireOutboxOperation } from "./retired-operations";
import { acceptLateReply } from "../forge/deletion-replies";

const LEASE_MS = 60_000;
const IO_TIMEOUT_MS = 45_000;
/** Post-I/O bookkeeping budget; with IO_TIMEOUT_MS it stays inside the claim lease. */
export const BEFORE_SETTLE_TIMEOUT_MS = 2_000;
const MAX_ATTEMPTS = 8;
const fixedErrorCodes = new Set([
  "destination_revoked",
  "destination_disabled",
  "destination_deleted",
  "destination_project_mismatch",
  "destination_unauthorized",
  "ssrf_refused",
  "redirect_refused",
  "channel_closed",
  "disclosure_revoked",
  "channel_op_unsupported",
  "dependency_failed",
  "root_dismissed",
  "retry_exhausted",
  "root_connection_unknown",
  "provider_rejected",
  "rate_limited",
  "prepare_timeout",
  "origin_channel_only",
]);
export function normalizeOutboxErrorCode(
  op: OutboxRow,
  code: string,
  fallback: "provider_rejected" | "destination_unauthorized" | "ambiguous",
): string {
  return fixedErrorCodes.has(code) ||
    (outboundSpec(op)?.errorCodes?.includes(code) && /^[a-z][a-z0-9_]{0,63}$/.test(code))
    ? code
    : fallback;
}
class OutboxPreparationRetry extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterMs?: number,
    /** No serving runtime socket: a wait for one charges no attempt. */
    readonly runtimeRequired = false,
    readonly providerContacted = false,
    readonly external?: import("@/server/external-failure").ExternalFailureReport,
  ) {
    super(code);
  }
}
class OutboxPreparationRefusal extends Error {
  constructor(
    readonly code: string,
    readonly providerContacted = false,
    readonly external?: import("@/server/external-failure").ExternalFailureReport,
  ) {
    super(code);
  }
}

function isTerminalLaneOp(row: OutboxRow): boolean {
  return row.laneRole === "terminal";
}
const retryMs = (attempt: number) => Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
export function outboundSpec(op: OutboxRow): ChannelOutboundSpec | undefined {
  const provider = getIntegrationProvider(op.destination.provider);
  return op.subjectKind === "connection_user" || op.subjectKind === "connection_identity"
    ? provider.connectionUser
    : op.subjectKind === "task_user"
      ? provider.taskUser
      : provider.channelKinds?.[op.destination.kind]?.outbound;
}
/** Snapshot read takes no locks. The authority hook must fence and recheck these exact coordinates. */
export async function readOutboundDestination(
  tx: AppDb | Tx,
  op: OutboxRow,
  intent: "send" | "reconcile" = "send",
): Promise<OutboundDestinationInput> {
  if (op.subjectKind === "connection_user" || op.subjectKind === "connection_identity") {
    if (
      op.projectId !== null ||
      !op.recipientProviderUserId ||
      op.taskId ||
      op.deliveryId ||
      op.channelId ||
      !(
        (op.op === "identity_prompt" && op.identityHoldId && !op.userNoticeId) ||
        (op.op === "user_notice" && op.userNoticeId && !op.identityHoldId)
      )
    )
      throw new OutboxError("invalid_payload");
    return {
      purpose: intent,
      subject: "connection_user",
      accountId: op.accountId,
      projectId: null,
      outboxRow: op,
      connection: op.destination.connection,
      recipientProviderUserId: op.recipientProviderUserId,
      originChannel: op.originChannel,
      authorization: op.identityHoldId
        ? { identity_hold: op.identityHoldId }
        : { notice: op.userNoticeId ?? "" },
    };
  }
  if (!op.projectId) throw new OutboxError("destination_unauthorized");
  if (op.subjectKind === "provider_projection") {
    if (
      !op.taskId ||
      op.channelId ||
      op.deliveryId ||
      op.identityHoldId ||
      op.userNoticeId ||
      op.principalUserId ||
      op.recipientProviderUserId ||
      op.disclosureGrantId
    )
      throw new OutboxError("invalid_payload");
    return {
      purpose: intent,
      subject: "provider_projection",
      accountId: op.accountId,
      projectId: op.projectId,
      outboxRow: op,
      destination: op.destination,
      accessRevision: op.accessRevision,
      bindingRevision: op.bindingRevision,
    };
  }

  if (op.subjectKind === "task_user") {
    if (
      !op.taskId ||
      !op.principalUserId ||
      !op.recipientProviderUserId ||
      op.channelId ||
      op.deliveryId ||
      op.identityHoldId ||
      op.userNoticeId ||
      op.op !== "open_private_channel"
    )
      throw new OutboxError("invalid_payload");
    return {
      purpose: intent,
      subject: "task_user",
      accountId: op.accountId,
      projectId: op.projectId,
      taskId: op.taskId,
      connection: op.destination.connection,
      principalUserId: op.principalUserId,
      recipientProviderUserId: op.recipientProviderUserId,
      outboxRow: op,
    };
  }
  if (op.channelId) {
    const [channelRow] = await tx
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, op.channelId));
    if (!channelRow || channelRow.taskId !== op.taskId) throw new OutboxError("channel_not_found");
    return {
      purpose: intent,
      subject: "task_channel",
      accountId: op.accountId,
      projectId: op.projectId,
      outboxRow: op,
      channelRow,
    };
  }
  if (!op.deliveryId) throw new OutboxError("invalid_payload");
  return {
    purpose: intent,
    subject: "pre_task",
    accountId: op.accountId,
    projectId: op.projectId,
    outboxRow: op,
    deliveryId: op.deliveryId,
    destination: op.destination,
    accessRevision: op.accessRevision,
    bindingRevision: op.bindingRevision,
  };
}
/** In-memory only: the worker cannot reuse evidence across an op generation or destination. */
export interface PreparedSendEvidence {
  identity: string;
  preparedAt: number;
  evidence: JsonValue;
}
export const SEND_PREPARATION_TTL_MS = 60_000;
function sendPreparationIdentity(input: OutboundDestinationInput): string {
  const op = input.outboxRow;
  return JSON.stringify([
    op.id,
    op.claimToken,
    op.reconcileClaimToken,
    op.resendCount,
    op.rootGeneration,
    op.destination,
    op.accountId,
    op.projectId,
    op.accessRevision,
    op.bindingRevision,
    op.op,
    op.payload,
    op.actor,
    op.identityHoldId,
    op.recipientProviderUserId,
    op.originChannel,
    input.subject,
    input.purpose ?? "send",
    input.subject === "task_channel"
      ? [
          input.channelRow.id,
          input.channelRow.coordinates,
          input.channelRow.accessRevision,
          input.channelRow.bindingRevision,
          input.channelRow.rootGeneration,
          input.channelRow.status,
        ]
      : null,
  ]);
}

/** Reads and provider preflight finish before any authority/task/channel locks are acquired. */
export async function prepareOutboxSendEvidence(
  db: AppDb,
  op: OutboxRow,
): Promise<PreparedSendEvidence | undefined> {
  const spec = outboundSpec(op);
  if (!spec?.prepareSend) return undefined;
  const snapshot = await readOutboundDestination(db, op);
  const identity = sendPreparationIdentity(snapshot);
  const preparedAt = Date.now();
  const prepare = spec.prepareSend.bind(spec);
  const dispatchLease = await db.transaction(async (tx) => {
    await prepareOutboxAccountAuthority(tx, op);
    if (op.projectId) await lockNormalWorkProjects(tx, [op.projectId]);
    const claimToken =
      op.claimToken ?? (op.status === "unconfirmed" ? op.reconcileClaimToken : null);
    if (!claimToken) throw new OutboxError("lease_lost");
    return beginProviderDispatchLease(
      tx,
      { kind: "outbox", id: op.id, claimToken },
      SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS,
    );
  });
  const physical = { contacted: false };
  const result = await withIoDeadline(
    (signal) =>
      prepare(db, snapshot, {
        signal,
        dispatchLease,
        onProviderContact: () => {
          physical.contacted = true;
        },
      }),
    await providerDispatchSignal(db, dispatchLease),
  );
  if (!result)
    throw new OutboxPreparationRetry("prepare_timeout", undefined, false, physical.contacted);
  if ("refused" in result)
    throw new OutboxPreparationRefusal(
      normalizeOutboxErrorCode(op, result.refused, "destination_unauthorized"),
      result.providerContacted ?? physical.contacted,
      result.external,
    );
  if ("retryable" in result)
    throw new OutboxPreparationRetry(
      normalizeOutboxErrorCode(op, result.code, "provider_rejected"),
      result.retryAfterMs,
      result.runtimeRequired === true,
      (result.providerContacted ?? physical.contacted) && result.runtimeRequired !== true,
      result.external,
    );
  assertJsonbSafe(result.evidence);
  return { identity, preparedAt, evidence: result.evidence };
}

/** Run before every provider/task/channel owner in a dispatch or repair root. */
export async function prepareOutboxAccountAuthority(
  tx: Tx,
  op: OutboxRow,
  noticeEvidence?: object,
): Promise<void> {
  if (await prelockOutboundNoticeRoot(tx, op, noticeEvidence)) {
    await assertAccountDeletionAuthorityHeld(tx, op.accountId);
  } else {
    await lockAccountDeletionAuthority(tx, op.accountId, stagedOperation(op) ? "update" : "share");
  }
}

export async function acquireOutboxSendAuthority(
  tx: Tx,
  input: OutboundDestinationInput,
  prepared?: PreparedSendEvidence,
): Promise<SendAuthorityProof> {
  const account = await assertAccountDeletionAuthorityHeld(tx, input.accountId);
  const historical =
    input.purpose === "reconcile" ||
    (input.outboxRow.op === "delete" &&
      (await authorizeOutboundNoticeHistoricalOutcome(tx, input.outboxRow, "delete")));
  if (!historical) {
    try {
      assertAccountNotDeleting(account);
    } catch (error) {
      if (error instanceof AccountDeletionStartedError)
        throw new OutboxPreparationRefusal("destination_deleted");
      throw error;
    }
  }
  const spec = outboundSpec(input.outboxRow);
  const authority = spec ? getAuthorityKind(spec.sendAuthorityKind) : undefined;
  if (!authority?.acquireSendAuthority) throw new OutboxError("destination_unauthorized");
  if (
    spec?.prepareSend &&
    input.purpose !== "reconcile" &&
    (!prepared ||
      prepared.identity !== sendPreparationIdentity(input) ||
      Date.now() - prepared.preparedAt < 0 ||
      Date.now() - prepared.preparedAt > SEND_PREPARATION_TTL_MS)
  )
    throw new OutboxPreparationRefusal("destination_unauthorized");
  const proof = await authority.acquireSendAuthority(tx, input, prepared?.evidence);
  if ("refused" in proof)
    throw new OutboxPreparationRefusal(
      normalizeOutboxErrorCode(input.outboxRow, proof.refused, "destination_unauthorized"),
    );
  // Acquiring the provider fence can wait; expired evidence must not authorize a send.
  if (
    spec?.prepareSend &&
    input.purpose !== "reconcile" &&
    prepared &&
    (Date.now() - prepared.preparedAt < 0 ||
      Date.now() - prepared.preparedAt > SEND_PREPARATION_TTL_MS)
  )
    throw new OutboxPreparationRefusal("destination_unauthorized");
  assertSendAuthorityProof(tx, input, proof);
  if (!historical) {
    const [task] = input.outboxRow.taskId
      ? await tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, input.outboxRow.taskId))
          .limit(1)
      : [];
    try {
      await lockNormalWorkProjects(tx, [
        ...new Set([
          ...(input.projectId ? [input.projectId] : []),
          ...(task ? [task.projectId] : []),
        ]),
      ]);
    } catch (error) {
      if (
        error instanceof ProjectDeletionStartedError ||
        error instanceof AccountDeletionStartedError
      )
        throw new OutboxPreparationRefusal("destination_deleted");
      throw error;
    }
  }
  return proof;
}

/** Called only after the existing task/routing/disclosure/channel ownership prefix. */
export async function finalizeOutboxSendAuthority(
  tx: Tx,
  input: OutboundDestinationInput,
  proof: SendAuthorityProof,
): Promise<SendAuthorityProof> {
  if (input.subject !== "task_channel") return proof;
  const authority = getAuthorityKind(outboundSpec(input.outboxRow)?.sendAuthorityKind ?? "");
  const original = readSendAuthorityProof(tx, proof);
  assertSendAuthorityProof(
    tx,
    {
      ...input,
      channelRow:
        original.subject === "task_channel"
          ? {
              ...input.channelRow,
              accessRevision: original.channelRow.accessRevision,
              bindingRevision: original.channelRow.bindingRevision,
            }
          : input.channelRow,
    },
    proof,
  );
  const finalized = authority.finalizeSendAuthority
    ? await authority.finalizeSendAuthority(tx, input, proof)
    : proof;
  if ("refused" in finalized)
    throw new OutboxPreparationRefusal(
      normalizeOutboxErrorCode(input.outboxRow, finalized.refused, "destination_unauthorized"),
    );
  const current = readSendAuthorityProof(tx, finalized);
  assertSendAuthorityProof(
    tx,
    {
      ...input,
      channelRow:
        current.subject === "task_channel"
          ? {
              ...input.channelRow,
              accessRevision: current.channelRow.accessRevision,
              bindingRevision: current.channelRow.bindingRevision,
            }
          : input.channelRow,
    },
    finalized,
  );
  return finalized;
}

/** Caller holds the channel; wake transitions without stealing another worker's claim or retry gate. */
export async function wakePendingLane(tx: Tx, channelId: string): Promise<void> {
  await tx
    .update(integrationOutbox)
    .set({ dueAt: sql`greatest(${dbNow()},${integrationOutbox.retryAfter})`, updatedAt: dbNow() })
    .where(
      and(
        eq(integrationOutbox.channelId, channelId),
        inArray(integrationOutbox.laneRole, ["transition", "terminal"]),
        eq(integrationOutbox.status, "pending"),
      ),
    );
  wakeDueWorkJobs(["integration-outbox-dispatch"]);
}

/**
 * Caller holds the task and channel locks before taking any outbox locks.
 * A keepalive repaints from the confirmed presentation. Anything else is a
 * repair: an outcome may still land inside the window, so the repaint
 * discards the confirmed presentation once the row's dueAt has passed.
 */
async function armConvergence(tx: Tx, op: OutboxRow, at: Date, keepalive: boolean): Promise<void> {
  if (!op.taskId || !op.channelId || !op.laneRole) return;
  const spec = outboundSpec(op);
  if (!spec?.inPlaceStatus) return;
  const [channel] = await tx.select().from(taskChannels).where(eq(taskChannels.id, op.channelId));
  if (!channel || channel.status === "closed") return;
  const due = new Date(
    at.getTime() + Math.max(IO_TIMEOUT_MS, spec.inPlaceStatus.maxProcessingMs) + 1000,
  );
  const [pending] = await tx
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.channelId, op.channelId),
        eq(integrationOutbox.laneRole, "converge"),
        eq(integrationOutbox.status, "pending"),
      ),
    )
    .for("update");
  if (pending) {
    await tx
      .update(integrationOutbox)
      .set({
        dueAt: new Date(Math.max(due.getTime(), pending.dueAt?.getTime() ?? 0)),
        ...(keepalive ? {} : { payload: { converge: true as const } }),
        updatedAt: dbNow(),
      })
      .where(eq(integrationOutbox.id, pending.id));
    return;
  }
  await tx.insert(integrationOutbox).values({
    accountId: op.accountId,
    projectId: op.projectId,
    taskId: op.taskId,
    channelId: op.channelId,
    destination: op.destination,
    accessRevision: op.accessRevision,
    bindingRevision: op.bindingRevision,
    op: "status",
    payload: keepalive ? { converge: true, trustPresentation: true } : { converge: true },
    actor: { kind: "system" },
    idempotencyKey: `converge:${op.channelId}:${randomUUID()}`,
    laneRole: "converge",
    dueAt: due,
  });
}

/** Providers can defer reads until an admitted write's uncertainty window closes. */
function firstReconcileAt(op: OutboxRow, now: Date): Date {
  const notBefore = outboundSpec(op)?.reconcile?.notBefore?.(op)?.getTime();
  return notBefore !== undefined && Number.isFinite(notBefore) && notBefore > now.getTime()
    ? new Date(notBefore)
    : now;
}

// A staged worker must replace this exact claim witness with the marker
// checkpoint before the socket can admit a post. Absence alone proves nothing.
export function replyPreflight(row: OutboxRow) {
  return {
    stage: "reply_preflight",
    opId: row.id,
    resendCount: row.resendCount,
    claimToken: row.claimToken,
  };
}

/** Dispatch recovery never reposts an expired sending lease. Reconcile has independent lease state. */
function expiredOutboxDispatchQuery(db: AppDb, now: Date, limit: number, staged = false) {
  return db
    .select()
    .from(integrationOutbox)
    .where(
      and(
        outboundLaneSql(staged),
        staged ? replyOwnersOpen : undefined,
        lte(integrationOutbox.claimExpiresAt, now),
        sql`${integrationOutbox.status} IN ('pending', 'sending')`,
      ),
    )
    .orderBy(asc(integrationOutbox.claimExpiresAt), asc(integrationOutbox.id))
    .limit(limit);
}

/**
 * Rows recorded after an attempt reference its account, so their foreign keys lock it.
 * Take that key before the task, as senders do: a forge send holds the account exclusively
 * while it waits for the task. This is lock order only and never refuses a settlement.
 */
async function lockSettlementAccount(tx: Tx, accountId: string): Promise<void> {
  await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for("key share");
}

async function recoverExpired(
  db: AppDb,
  now: Date,
  limit: number,
  staged: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const candidates = await expiredOutboxDispatchQuery(db, now, limit, staged);
  for (const candidate of candidates) {
    if (signal?.aborted) return;
    await db.transaction(async (tx) => {
      await lockSettlementAccount(tx, candidate.accountId);
      // Recovery records an existing send outcome under the subject's settlement locks.
      if (candidate.taskId && candidate.channelId) {
        await tx.select().from(tasks).where(eq(tasks.id, candidate.taskId)).for(TASK_ROW_LOCK);
        await tx
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.id, candidate.channelId))
          .for("update");
      } else if (candidate.deliveryId)
        await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, candidate.deliveryId))
          .for("update");
      const [row] = await tx
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, candidate.id))
        .for("update", { skipLocked: true });
      if (
        !row ||
        stagedOperation(row) !== staged ||
        row.resendCount !== candidate.resendCount ||
        row.claimToken !== candidate.claimToken ||
        row.claimExpiresAt?.getTime() !== candidate.claimExpiresAt?.getTime() ||
        !row.claimExpiresAt ||
        row.claimExpiresAt > now ||
        (row.status !== "pending" && row.status !== "sending")
      )
        return;
      const ambiguous =
        row.status === "sending" &&
        !(staged && isDeepStrictEqual(row.providerCheckpoint, replyPreflight(row)));
      await tx
        .update(integrationOutbox)
        .set({
          status: ambiguous ? "unconfirmed" : "pending",
          claimToken: ambiguous && staged ? row.claimToken : null,
          claimExpiresAt: ambiguous && staged ? row.claimExpiresAt : null,
          // A claimed row keeps a not-before that moved while it was claimed.
          dueAt: ambiguous ? null : row.dueAt && row.dueAt > now ? row.dueAt : now,
          lastErrorCode: ambiguous ? "lease_expired" : row.lastErrorCode,
          reconcileDueAt:
            ambiguous && outboundSpec(row)?.reconcile
              ? firstReconcileAt(row, now)
              : row.reconcileDueAt,
          updatedAt: dbNow(),
        })
        .where(eq(integrationOutbox.id, row.id));
      if (ambiguous) {
        if (row.channelId && row.laneRole) await wakePendingLane(tx, row.channelId);
        await armConvergence(tx, row, now, false);
      }
    });
  }
}

function outboxClaimSuppressedSql(now: Date | SQL): SQL<boolean> {
  return sql<boolean>`(${outboxExternalSuppressedSql(now)} OR
    (CASE WHEN integration_outbox.status = 'unconfirmed' THEN integration_outbox.reconcile_first_failed_at
      ELSE integration_outbox.retry_first_failed_at END) + interval '24 hours' <= ${now}) IS TRUE`;
}
function outboxDispatchCandidatesQuery(
  db: AppDbOrTx,
  now: Date,
  limit: number,
  lock = true,
  staged = false,
) {
  const query = db
    .select({
      ...getColumns(integrationOutbox),
      externalObservation: outboxEnqueueObservationSql(),
      externalSuppressed: outboxClaimSuppressedSql(now),
    })
    .from(integrationOutbox)
    .where(
      and(
        outboundLaneSql(staged),
        staged ? replyOwnersOpen : undefined,
        isNotNull(integrationOutbox.dueAt),
        isNull(integrationOutbox.claimToken),
        sql`${integrationOutbox.status} = 'pending'`,
        sql`greatest(${integrationOutbox.dueAt}, ${integrationOutbox.retryAfter}) <= ${now}::timestamptz`,
        or(outboxClaimSuppressedSql(now), forgeOutboxNotHeldSql(now)),
      ),
    )
    .orderBy(
      asc(outboxClaimSuppressedSql(now)),
      asc(integrationOutbox.dueAt),
      asc(integrationOutbox.lifecycleSeq),
      asc(integrationOutbox.id),
    )
    .limit(limit);
  return lock ? query.for("update", { skipLocked: true }) : query;
}

async function claimDispatch(
  db: AppDb,
  staged: boolean,
  options: { limit: number; now?: Date; signal?: AbortSignal },
): Promise<OutboxRow[]> {
  return outboxWorkerBoundary(async () => {
    const now = await dueWorkTime(db, options.now);
    if (options.signal?.aborted) return [];
    await recoverExpired(db, now, options.limit, staged, options.signal);
    if (options.signal?.aborted) return [];
    if (staged) await sweepInactivePrompts(db, options.limit, options.signal);
    if (options.signal?.aborted) return [];
    if (
      idleClaimProbe(db) &&
      !(await outboxDispatchCandidatesQuery(db, now, 1, false, staged)).length
    )
      return [];
    if (options.signal?.aborted) return [];
    return db.transaction(async (tx) => {
      const rows = await outboxDispatchCandidatesQuery(tx, now, options.limit, true, staged);
      const result: OutboxRow[] = [];
      for (const row of rows) {
        if (row.externalSuppressed) {
          await settleExternalOutboxClaim(tx, row, now);
          await disposeFailedPrompt(tx, row);
          continue;
        }
        const [claimed] = await tx
          .update(integrationOutbox)
          .set({
            claimToken: randomUUID(),
            claimExpiresAt: new Date(now.getTime() + LEASE_MS),
            dueAt: null,
            updatedAt: dbNow(),
          })
          .where(and(eq(integrationOutbox.id, row.id), sql`NOT ${outboxClaimSuppressedSql(now)}`))
          .returning();
        if (claimed) result.push(startExternalOutboxAttempt(claimed, "send", now));
      }
      return result;
    });
  });
}
/** Forge sends and reads wait unclaimed while the account's serving runtimes are all asleep. */
function forgeOutboxNotHeldSql(now: Date | SQL): SQL {
  return sql`(NOT ${forgeOutboxRowSql()} OR ${repositoryRuntimeNotHeldSql(
    repositoryReachAccounts.integrationOutbox,
    now,
  )})`;
}
function dispatchFence(op: OutboxRow) {
  return and(
    outboundLaneSql(stagedOperation(op)),
    eq(integrationOutbox.resendCount, op.resendCount),
    eq(integrationOutbox.id, op.id),
    eq(integrationOutbox.claimToken, op.claimToken ?? ""),
    sql`${integrationOutbox.claimExpiresAt} > ${dbNow()}`,
  );
}
function reconcileFence(op: OutboxRow) {
  return and(
    outboundLaneSql(stagedOperation(op)),
    eq(integrationOutbox.resendCount, op.resendCount),
    eq(integrationOutbox.id, op.id),
    eq(integrationOutbox.reconcileClaimToken, op.reconcileClaimToken ?? ""),
    sql`${integrationOutbox.reconcileClaimExpiresAt} > ${dbNow()}`,
  );
}
async function defer(tx: Tx, op: OutboxRow, delaySeconds = 1): Promise<void> {
  await tx
    .update(integrationOutbox)
    .set({
      dueAt: sql`${dbNow()} + ${delaySeconds} * interval '1 second'`,
      claimToken: null,
      claimExpiresAt: null,
      updatedAt: dbNow(),
    })
    .where(dispatchFence(op));
}
interface Prepared {
  dispatchLease: ProviderDispatchLease;
  notice?: NoticePresentation;
  op: OutboxRow;
  destination: OutboundDestinationInput;
  spec: ChannelOutboundSpec;
  latest?: { payload: OutboxRow["payload"]; seq: number };
}
async function prepareDispatch(
  db: AppDb,
  claimed: OutboxRow,
  evidence?: PreparedSendEvidence,
  noticeEvidence?: object,
): Promise<Prepared | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        if (await retireOutboxOperation(tx, claimed, dispatchFence(claimed))) return null;
        let destination = await readOutboundDestination(tx, claimed);
        const spec = outboundSpec(claimed);
        if (!spec) throw new OutboxError("unsupported_op");
        await prepareOutboxAccountAuthority(tx, claimed, noticeEvidence);
        await prelockOutboundNotice(tx, claimed, noticeEvidence);
        let proof = await acquireOutboxSendAuthority(tx, destination, evidence);
        let rootClaimId = claimed.rootClaimId;
        if (destination.subject === "task_channel") {
          const [task] = await tx
            .select()
            .from(tasks)
            .where(eq(tasks.id, destination.channelRow.taskId))
            .for(TASK_ROW_LOCK);
          if (!task) throw new OutboxError("channel_not_found");
          await assertDisclosureSend(tx, claimed);
          // Explicit disclosure must pass its exact grant check before bypassing origin-only routing.
          // Recheck durable automatic delivery routing under the task writer lock.
          if (
            !claimed.disclosureGrantId &&
            !automaticResultDestinationAllowed(
              await readResultAudienceContext(tx, task, [destination.channelRow]),
              destination.channelRow,
              claimed,
            )
          )
            throw new OutboxPreparationRefusal("origin_channel_only");
          await prelockDisclosureCleanup(tx, claimed);
          if (claimed.op === "create_root" && !rootClaimId) {
            // Task ownership serializes channel closure and generation changes before key installation.
            const [rootChannel] = await tx
              .select()
              .from(taskChannels)
              .where(eq(taskChannels.id, destination.channelRow.id));
            const [owned] = await tx
              .select({ id: integrationOutbox.id })
              .from(integrationOutbox)
              .where(and(dispatchFence(claimed), eq(integrationOutbox.status, "pending")));
            if (
              owned &&
              rootChannel &&
              rootChannel.status !== "closed" &&
              rootChannel.rootGeneration === claimed.rootGeneration
            )
              rootClaimId = await prepareOutboxRootClaim(tx, proof, claimed, task);
          }
          const [channelRow] = await tx
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.id, destination.channelRow.id))
            .for("update");
          if (!channelRow) throw new OutboxError("channel_not_found");
          destination = { ...destination, channelRow };
          proof = await finalizeOutboxSendAuthority(tx, destination, proof);
          destination = readSendAuthorityProof(tx, proof);
          assertSendAuthorityProof(tx, destination, proof);
        } else if (destination.subject === "task_user") {
          await tx.select().from(tasks).where(eq(tasks.id, destination.taskId)).for(TASK_ROW_LOCK);
        } else if (destination.subject === "pre_task") {
          const [delivery] = await tx
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, destination.deliveryId))
            .for("update");
          if (
            !delivery ||
            delivery.accountId !== claimed.accountId ||
            (delivery.destinationProjectId && delivery.destinationProjectId !== claimed.projectId)
          )
            throw new OutboxError("destination_unauthorized");
        }
        let [op] = await tx
          .select()
          .from(integrationOutbox)
          .where(dispatchFence(claimed))
          .for("update");
        if (op?.status !== "pending") {
          // A lost claim must roll back a newly installed marker, not leave an orphan owner.
          if (rootClaimId !== claimed.rootClaimId) throw new OutboxError("outbox_failed");
          return null;
        }
        if (op.laneRole === "converge") {
          // A repair coalesced into an already claimed row moves its not-before; keep it.
          const [early] = await tx
            .update(integrationOutbox)
            .set({ claimToken: null, claimExpiresAt: null, updatedAt: dbNow() })
            .where(and(dispatchFence(op), sql`${integrationOutbox.dueAt} > ${dbNow()}`))
            .returning({ id: integrationOutbox.id });
          if (early) return null;
        }
        if (
          destination.subject === "task_channel" &&
          destination.channelRow.status === "closed" &&
          !(claimed.disclosureGrantId && claimed.op === "delete") &&
          !(
            claimed.op === "delete" &&
            (await authorizeOutboundNoticeHistoricalOutcome(tx, op, "delete"))
          ) &&
          !(claimed.op === "closure_notice" && claimed.laneRole === "terminal")
        ) {
          await tx
            .update(integrationOutbox)
            .set({
              status: "failed",
              lastErrorCode: "channel_closed",
              claimToken: null,
              claimExpiresAt: null,
              updatedAt: dbNow(),
            })
            .where(dispatchFence(op));
          return null;
        }
        op = await prepareDisclosureCleanup(tx, op);
        const access = await spec.recheckDestination(tx, destination, proof);
        if ("refused" in access)
          throw new OutboxPreparationRefusal(
            normalizeOutboxErrorCode(op, access.refused, "destination_unauthorized"),
          );
        if (op.dependsOnOpId) {
          const [dependency] = await tx
            .select()
            .from(integrationOutbox)
            .where(eq(integrationOutbox.id, op.dependsOnOpId));
          if (
            !dependency ||
            dependency.status === "failed" ||
            dependency.resolution === "dismissed"
          ) {
            await tx
              .update(integrationOutbox)
              .set({
                status: "failed",
                lastErrorCode:
                  dependency?.resolution === "dismissed" ? "root_dismissed" : "root_failed",
                claimToken: null,
                claimExpiresAt: null,
                updatedAt: dbNow(),
              })
              .where(dispatchFence(op));
            await recordBootstrapResultFailures(tx, op);
            return null;
          }
          if (dependency.status !== "sent") {
            await defer(tx, op);
            return null;
          }
        }
        let latest: Prepared["latest"];
        if (op.laneRole && op.channelId) {
          const lane = await tx
            .select()
            .from(integrationOutbox)
            .where(
              and(
                eq(integrationOutbox.channelId, op.channelId),
                inArray(integrationOutbox.status, ["pending", "sending", "sent", "unconfirmed"]),
              ),
            )
            .orderBy(asc(integrationOutbox.lifecycleSeq));
          const deliveredHighWater = Math.max(
            0,
            ...lane
              .filter((row) => ["sending", "sent", "unconfirmed"].includes(row.status))
              .map((row) => row.lifecycleSeq ?? 0),
          );
          if (
            op.op === "status" &&
            op.laneRole === "transition" &&
            op.lifecycleSeq !== null &&
            op.lifecycleSeq < deliveredHighWater
          ) {
            await tx
              .update(integrationOutbox)
              .set({
                status: "superseded",
                dueAt: null,
                claimToken: null,
                claimExpiresAt: null,
                updatedAt: dbNow(),
              })
              .where(dispatchFence(op));
            return null;
          }
          if (lane.some((row) => row.id !== op.id && row.laneRole && row.status === "sending")) {
            await defer(tx, op);
            return null;
          }
          const pending = lane.filter(
            (row) =>
              (row.laneRole === "transition" || row.laneRole === "terminal") &&
              row.status === "pending",
          );
          if (op.laneRole === "converge") {
            if (pending.length) {
              await defer(tx, op);
              return null;
            }
            // Result cards share the terminal lane but do not describe the in-place status.
            const state = lane
              .filter(
                (row) =>
                  (row.laneRole === "transition" || row.laneRole === "terminal") &&
                  row.op === "status" &&
                  row.lifecycleSeq !== null,
              )
              .sort((a, b) => (b.lifecycleSeq ?? 0) - (a.lifecycleSeq ?? 0))[0];
            if (!state || !spec.inPlaceStatus || "compacted" in state.payload) {
              await tx
                .update(integrationOutbox)
                .set({
                  status: "superseded",
                  claimToken: null,
                  claimExpiresAt: null,
                  updatedAt: dbNow(),
                })
                .where(dispatchFence(op));
              return null;
            }
            latest = { payload: state.payload, seq: state.lifecycleSeq ?? 0 };
            if (!("converge" in op.payload && op.payload.trustPresentation)) {
              // Consumed once, under the channel lock: retries keep their partial progress.
              await tx
                .update(taskChannels)
                .set({ statusPresentation: null })
                .where(eq(taskChannels.id, op.channelId));
              const [consumed] = await tx
                .update(integrationOutbox)
                .set({ payload: { converge: true, trustPresentation: true }, updatedAt: dbNow() })
                .where(dispatchFence(op))
                .returning({ id: integrationOutbox.id });
              if (!consumed) throw new OutboxError("lease_lost");
            }
          } else {
            const results = pending
              .filter(isTerminalLaneOp)
              .sort((a, b) => (a.lifecycleSeq ?? 0) - (b.lifecycleSeq ?? 0));
            const statuses = pending
              .filter((row) => row.op === "status" && !isTerminalLaneOp(row))
              .sort((a, b) => (b.lifecycleSeq ?? 0) - (a.lifecycleSeq ?? 0));
            const selected = results[0] ?? statuses[0];
            const superseded = statuses.filter(
              (row) =>
                row.id !== selected?.id &&
                (!results.length || (row.lifecycleSeq ?? 0) < (results[0]?.lifecycleSeq ?? 0)),
            );
            for (const row of superseded)
              await tx
                .update(integrationOutbox)
                .set({
                  status: "superseded",
                  dueAt: null,
                  claimToken: null,
                  claimExpiresAt: null,
                  updatedAt: dbNow(),
                })
                .where(
                  and(eq(integrationOutbox.id, row.id), eq(integrationOutbox.status, "pending")),
                );
            if (selected?.id !== op.id) {
              if (!superseded.some((row) => row.id === op.id)) await defer(tx, op);
              return null;
            }
          }
        }
        if (stagedPrompt(op)) {
          const result = await reservePrompt(tx, op);
          if (result !== "owned") {
            if (result === "duplicate") await supersedePrompt(tx, op);
            else await defer(tx, op);
            return null;
          }
        }
        const notice = await prepareOutboundNotice(tx, op, noticeEvidence);
        if (!op.claimToken) throw new OutboxError("lease_lost");
        const dispatchLease = await beginProviderDispatchLease(
          tx,
          { kind: "outbox", id: op.id, claimToken: op.claimToken },
          SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS,
        );
        const [sending] = await tx
          .update(integrationOutbox)
          .set({
            status: "sending",
            ...(stagedOperation(op) ? { providerCheckpoint: replyPreflight(op) } : {}),
            resolution: null,
            rootClaimId,
            attempts: op.attempts + 1,
            updatedAt: dbNow(),
          })
          .where(dispatchFence(op))
          .returning();
        if (sending) carryExternalOutboxAttempt(claimed, sending);
        return sending
          ? {
              dispatchLease,
              op:
                notice && "text" in sending.payload
                  ? {
                      ...sending,
                      payload: {
                        ...sending.payload,
                        text: notice.text,
                        ...(notice.result && "result" in sending.payload
                          ? { result: notice.result }
                          : {}),
                      },
                    }
                  : sending,
              destination: { ...destination, outboxRow: sending },
              spec,
              latest,
              notice,
            }
          : null;
      });
    } catch (error) {
      if (!(error instanceof OutboundNoticeDiscoveryChanged) || attempt >= 2) throw error;
    }
  }
}

/** Handler follow-up after settlement: outside the provider deadline, never affecting the outcome. */
async function runAfterSettle(
  opId: string,
  afterSettle: (() => Promise<void>) | undefined,
): Promise<void> {
  if (!afterSettle) return;
  try {
    await afterSettle();
  } catch (error) {
    console.warn("[outbox] afterSettle failed", {
      opId,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

async function runBeforeSettle(
  opId: string,
  work: readonly (() => Promise<void>)[],
): Promise<void> {
  for (const run of work) {
    const done = (async () => {
      try {
        await run();
      } catch (error) {
        console.warn("[outbox] beforeSettle failed", {
          opId,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, BEFORE_SETTLE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

async function withIoDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  leaseSignal?: AbortSignal,
): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(leaseSignal ? AbortSignal.any([controller.signal, leaseSignal]) : controller.signal),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(undefined);
        }, IO_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}
/** The request is initiated synchronously while authority is held; its body is awaited after commit. */
function outboxPhysicalDispatch(
  db: AppDb,
  op: OutboxRow,
  dispatchLease: ProviderDispatchLease,
  purpose: "send" | "reconcile",
  evidence?: PreparedSendEvidence,
  noticeEvidence?: object,
): NonNullable<ProviderAttemptOptions["dispatch"]> {
  return async <T>(send: () => Promise<T>): Promise<T> => {
    const started = await db.transaction(async (tx) => {
      let input = await readOutboundDestination(tx, op, purpose);
      await prepareOutboxAccountAuthority(tx, op, noticeEvidence);
      await prelockOutboundNotice(tx, op, noticeEvidence);
      let proof = await acquireOutboxSendAuthority(tx, input, evidence);
      const taskId = input.subject === "task_channel" ? input.channelRow.taskId : op.taskId;
      if (taskId)
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .for(TASK_ROW_LOCK);
      if (input.subject === "task_channel") {
        const [channelRow] = await tx
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.id, input.channelRow.id))
          .for("update");
        if (!channelRow) throw new OutboxError("channel_not_found");
        input = { ...input, channelRow };
        proof = await finalizeOutboxSendAuthority(tx, input, proof);
        input = readSendAuthorityProof(tx, proof);
      } else if (input.subject === "pre_task") {
        await tx
          .select({ id: integrationInboxDeliveries.id })
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, input.deliveryId))
          .for("update");
      }
      const lease = await assertProviderDispatchLease(tx, dispatchLease, {
        accountId: op.accountId,
        ...(op.projectId ? { projectId: op.projectId } : {}),
      });
      const spec = outboundSpec(op);
      if (!spec) throw new OutboxError("unsupported_op");
      const check = await spec.recheckDestination(tx, input, proof);
      if ("refused" in check) throw new OutboxPreparationRefusal(check.refused);
      if (!lease.original)
        await assertNormalProviderDispatch(tx, op.accountId, op.projectId ?? undefined);
      const response = send();
      // A failed post-send commit must not leave a rejected network promise unobserved.
      void response.catch(() => undefined);
      return { response };
    });
    return started.response;
  };
}

async function settleDispatch(db: AppDb, op: OutboxRow, outcome: DispatchOutcome): Promise<void> {
  const evidence = stagedOperation(op) && ("sent" in outcome || "not_sent" in outcome);
  // Retry only the database settlement. Never repeat the physical POST.
  const settle = () => settleDispatchTransaction(db, op, outcome, evidence);
  if (evidence) await withDbRetry(settle, { extraRetryableCodes: new Set(["55P03"]) });
  else await settle();
}

async function settleDispatchTransaction(
  db: AppDb,
  op: OutboxRow,
  outcome: DispatchOutcome,
  evidence: boolean,
) {
  await db.transaction(async (tx) => {
    // A late reply takes the account exclusively; a shared key first would be an upgrade.
    if (evidence) {
      if (await acceptLateReply(tx, op, outcome)) return;
    }
    await lockSettlementAccount(tx, op.accountId);
    const retracted = "not_sent" in outcome && (await promptRetracted(tx, op));
    const checking = stagedOperation(op) && "sent" in outcome;
    const allowed = !checking || stagedPrompt(op) || (await lockReplyOwner(tx, op, "receipt"));
    const destination = await readOutboundDestination(tx, op);
    if (op.op === "create_root" && "sent" in outcome) await settleOutboxRoot(tx, null, op, outcome);
    else if (destination.subject === "task_channel") {
      await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, destination.channelRow.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, destination.channelRow.id))
        .for("update");
    } else if (destination.subject === "task_user") {
      await tx.select().from(tasks).where(eq(tasks.id, destination.taskId)).for(TASK_ROW_LOCK);
    } else if (destination.subject === "pre_task")
      await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, destination.deliveryId))
        .for("update");
    const [live] = await tx.select().from(integrationOutbox).where(dispatchFence(op)).for("update");
    if (live?.status !== "sending") return;
    if (
      checking &&
      "sent" in outcome &&
      (!allowed || !(await recordReplyReceipt(tx, op, live, outcome.receipt)))
    )
      outcome = { ambiguous: true };
    if (
      stagedOperation(live) &&
      "ambiguous" in outcome &&
      isDeepStrictEqual(live.providerCheckpoint, replyPreflight(live))
    )
      outcome = { not_sent: true, retryable: true };
    const now = await dueWorkTime(tx);
    if (stagedPrompt(live) && !("ambiguous" in outcome) && !("sent" in outcome)) {
      await tx
        .update(integrationOutbox)
        .set({
          providerCheckpoint: null,
          providerDispatchLeaseUntil: null,
          providerDispatchStartedAt: null,
        })
        .where(dispatchFence(op));
    }
    if (retracted) {
      await supersedePrompt(tx, live);
      return;
    }
    if (outcome.admissionSuperseded) {
      await tx
        .update(integrationOutbox)
        .set({
          status: "pending",
          attempts: Math.max(0, live.attempts - 1),
          claimToken: null,
          claimExpiresAt: null,
          dueAt: new Date(now.getTime() + 1000),
          retryAfter: new Date(now.getTime() + 1000),
          updatedAt: now,
        })
        .where(dispatchFence(op));
      return;
    }
    if (outcome.providerContacted && !("not_sent" in outcome && outcome.runtimeRequired)) {
      if ("sent" in outcome) await recordProviderHealth(tx, live, "success");
      else if ("not_sent" in outcome || "rate_limited" in outcome || "rejected" in outcome) {
        await recordProviderHealth(tx, live, "failure");
        if ("rejected" in outcome || live.attempts >= MAX_ATTEMPTS)
          await recordDeliveryFailure(
            tx,
            live,
            "rejected" in outcome
              ? normalizeOutboxErrorCode(live, outcome.code, "provider_rejected")
              : "retry_exhausted",
          );
      }
    }
    if (outcome.externalSuccess && "sent" in outcome)
      await clearExternalFailureCause(tx, outcome.externalSuccess, now);
    let externalDecision: ReturnType<typeof externalRetryDecision> | null = null;
    let externalOperationFirstFailedAt: Date | undefined;
    if (outcome.external && !("ambiguous" in outcome)) {
      const cause = await recordExternalFailure(tx, outcome.external, {
        now,
        firstFailedAt: outboxOperationFirstFailedAt(
          live,
          outcome.external.admission.key.workKind,
          "send",
        ),
        owner: {
          workKind: "integration_outbox",
          workId: live.id,
          taskId: live.taskId,
          projectId: live.projectId,
        },
      });
      externalOperationFirstFailedAt =
        cause?.firstFailedAt ?? outcome.external.admission.firstFailedAt ?? now;
      const decision = (externalDecision = externalRetryDecision(
        { attempts: live.attempts, firstFailedAt: live.retryFirstFailedAt },
        outcome.external,
        cause,
        now,
        "rate_limited" in outcome ? outcome.retryAfterMs : undefined,
      ));
      if (!decision.gaveUpAt && decision.attempts === live.attempts) {
        await tx
          .update(integrationOutbox)
          .set({
            status: "pending",
            attempts: Math.max(0, live.attempts - 1),
            dueAt: decision.notBefore,
            retryAfter: decision.notBefore,
            retryFirstFailedAt: decision.firstFailedAt,
            claimToken: null,
            claimExpiresAt: null,
            lastErrorCode: externalOutboxRetryOperation(live.lastErrorCode)
              ? live.lastErrorCode
              : "runtime_required",
            updatedAt: now,
          })
          .where(dispatchFence(op));
        return;
      }
      if (decision.gaveUpAt) {
        await tx
          .update(integrationOutbox)
          .set({
            status: "failed",
            dueAt: null,
            retryAfter: null,
            retryFirstFailedAt: decision.firstFailedAt,
            claimToken: null,
            claimExpiresAt: null,
            lastErrorCode:
              "rejected" in outcome
                ? normalizeOutboxErrorCode(live, outcome.code, "provider_rejected")
                : cause?.blockedAt
                  ? "external_cause_blocked"
                  : outcome.external.failure.errorClass,
            updatedAt: now,
          })
          .where(dispatchFence(op));
        await disposeFailedPrompt(tx, live);
        await recordBootstrapResultFailures(tx, live);
        return;
      }
    }
    const firstFailure = externalDecision?.firstFailedAt ?? live.retryFirstFailedAt ?? now;
    if (
      !("sent" in outcome) &&
      !("ambiguous" in outcome) &&
      !("not_sent" in outcome && outcome.runtimeRequired)
    )
      await tx
        .update(integrationOutbox)
        .set({ retryFirstFailedAt: firstFailure })
        .where(dispatchFence(op));
    const spec = outboundSpec(live);
    const common = { claimToken: null, claimExpiresAt: null, updatedAt: dbNow() };
    if ("sent" in outcome) {
      if (
        live.channelId &&
        live.actor?.kind === "agent" &&
        ["post", "create_root"].includes(live.op)
      )
        await markChannelAddressedAnswered(
          tx,
          live.channelId,
          "addressedMessageIds" in live.payload ? (live.payload.addressedMessageIds ?? []) : [],
          "composerRevision" in live.payload ? live.payload.composerRevision : undefined,
        );
      if (outcome.receipt) assertJsonbSafe(outcome.receipt as unknown as JsonValue);
      if (outcome.providerMessageId) assertJsonbSafe(outcome.providerMessageId);
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          status: "sent",
          ...(stagedPrompt(live)
            ? { providerDispatchLeaseUntil: null, providerDispatchStartedAt: null }
            : {}),
          providerMessageId: outcome.providerMessageId ?? null,
          receipt: outcome.receipt ?? null,
          sentAt: now,
          retryFirstFailedAt: null,
          lastErrorCode: null,
          dueAt: null,
          retryAfter: null,
        })
        .where(dispatchFence(op));
      await recordOutboundNoticeOutcome(tx, live, {
        settlement: "dispatch",
        providerMessageId: outcome.providerMessageId ?? null,
        receipt: outcome.receipt ?? null,
      });
      if (outcome.providerMessageId) {
        await recordSlackDmChooserWitness(tx, live, outcome.providerMessageId);
        await recordDisclosureOutcome(tx, live, outcome.providerMessageId, outcome.receipt ?? null);
      }
    } else if (
      "not_sent" in outcome &&
      outcome.runtimeRequired &&
      (await isRepositoryRuntimeWaitable(tx, live.accountId))
    ) {
      // The send never left: refund its attempt and wait briefly for a serving runtime.
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          status: "pending",
          attempts: Math.max(0, live.attempts - 1),
          dueAt: new Date(now.getTime() + REPOSITORY_RUNTIME_WAIT_MS),
          retryAfter: null,
          lastErrorCode: externalOutboxRetryOperation(live.lastErrorCode)
            ? live.lastErrorCode
            : "runtime_required",
        })
        .where(dispatchFence(op));
    } else if ("not_sent" in outcome || "rate_limited" in outcome) {
      const exhausted =
        live.attempts >= MAX_ATTEMPTS || now.getTime() >= firstFailure.getTime() + RETRY_GIVE_UP_MS;
      const delay =
        "rate_limited" in outcome &&
        outcome.retryAfterMs !== undefined &&
        Number.isFinite(outcome.retryAfterMs)
          ? Math.max(1000, Math.min(outcome.retryAfterMs, 86400000))
          : retryMs(live.attempts);
      const due = new Date(
        Math.min(now.getTime() + delay, firstFailure.getTime() + RETRY_GIVE_UP_MS),
      );
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          status: exhausted ? "failed" : "pending",
          dueAt: exhausted ? null : due,
          retryAfter: exhausted ? null : due,
          lastErrorCode: exhausted
            ? "retry_exhausted"
            : outcome.external?.failure.disposition === "transient"
              ? externalOutboxRetryError(
                  outcome.external.admission.key.workKind,
                  externalOperationFirstFailedAt,
                )
              : "rate_limited" in outcome
                ? "rate_limited"
                : "not_sent",
        })
        .where(dispatchFence(op));
    } else if ("rejected" in outcome) {
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          status: "failed",
          lastErrorCode: normalizeOutboxErrorCode(live, outcome.code, "provider_rejected"),
          dueAt: null,
        })
        .where(dispatchFence(op));
    } else {
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          status: "unconfirmed",
          lastErrorCode: normalizeOutboxErrorCode(live, outcome.code ?? "ambiguous", "ambiguous"),
          dueAt: null,
          reconcileDueAt: spec?.reconcile ? firstReconcileAt(live, now) : null,
        })
        .where(dispatchFence(op));
      // Channel lock precedes outbox locks and is already held by this transaction.
      await armConvergence(tx, live, now, false);
    }
    if (live.op === "status" && "sent" in outcome && live.channelId) {
      const [channel] = await tx
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, live.channelId));
      const composer = channel?.statusSnapshot?.composer;
      if (channel?.status !== "closed" && composer && new Date(composer.expiresAt) > now)
        await armConvergence(tx, live, now, true);
    }
    if (live.channelId && live.laneRole) await wakePendingLane(tx, live.channelId);
    await disposeFailedPrompt(tx, live);
    await recordBootstrapResultFailures(tx, live);
  });
}
async function preparationFailed(db: AppDb, op: OutboxRow, error: unknown): Promise<void> {
  const external =
    (error instanceof OutboxPreparationRetry || error instanceof OutboxPreparationRefusal
      ? error.external
      : undefined) ??
    externalFailureFromError(error instanceof Error ? error : new Error("prepare failed"));
  const deletedChannelId = await db.transaction(async (tx) => {
    await lockSettlementAccount(tx, op.accountId);
    if (external && ["access", "transient"].includes(external.failure.disposition) && op.taskId)
      await tx.select().from(tasks).where(eq(tasks.id, op.taskId)).for(TASK_ROW_LOCK);
    if (op.channelId)
      await tx.select().from(taskChannels).where(eq(taskChannels.id, op.channelId)).for("update");
    if (op.subjectKind === "pre_task" && op.deliveryId)
      await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, op.deliveryId))
        .for("update");
    const [live] = await tx.select().from(integrationOutbox).where(dispatchFence(op)).for("update");
    if (live?.status !== "pending") return;
    if (error instanceof ExternalAdmissionSupersededError) {
      const now = await dueWorkTime(tx);
      await tx
        .update(integrationOutbox)
        .set({
          dueAt: new Date(now.getTime() + 1000),
          retryAfter: new Date(now.getTime() + 1000),
          claimToken: null,
          claimExpiresAt: null,
          updatedAt: now,
        })
        .where(dispatchFence(op));
      return;
    }
    if (
      error instanceof OutboxPreparationRetry &&
      error.runtimeRequired &&
      (await isRepositoryRuntimeWaitable(tx, live.accountId))
    ) {
      // Preparation never reached the provider: wait briefly for a serving runtime, uncharged.
      const now = await dueWorkTime(tx);
      await tx
        .update(integrationOutbox)
        .set({
          status: "pending",
          dueAt: new Date(now.getTime() + REPOSITORY_RUNTIME_WAIT_MS),
          retryAfter: null,
          claimToken: null,
          claimExpiresAt: null,
          lastErrorCode: externalOutboxRetryOperation(live.lastErrorCode)
            ? live.lastErrorCode
            : "runtime_required",
          updatedAt: dbNow(),
        })
        .where(dispatchFence(op));
      return;
    }
    const at = await dueWorkTime(tx);
    const cause = external
      ? await recordExternalFailure(tx, external, {
          now: at,
          firstFailedAt: outboxOperationFirstFailedAt(
            live,
            external.admission.key.workKind,
            "send",
          ),
          owner: {
            workKind: "integration_outbox",
            workId: live.id,
            taskId: live.taskId,
            projectId: live.projectId,
          },
        })
      : null;
    const decision = external
      ? externalRetryDecision(
          { attempts: live.attempts, firstFailedAt: live.retryFirstFailedAt },
          external,
          cause,
          at,
        )
      : null;
    const firstFailure = decision?.firstFailedAt ?? live.retryFirstFailedAt ?? at;
    const attempts = decision?.attempts ?? live.attempts + 1;
    const permanent =
      (error instanceof OutboxError && error.code !== "outbox_failed") ||
      error instanceof OutboxPreparationRefusal;
    const failed =
      permanent ||
      attempts >= MAX_ATTEMPTS ||
      !!decision?.gaveUpAt ||
      at.getTime() >= firstFailure.getTime() + RETRY_GIVE_UP_MS;
    const code =
      permanent && (error instanceof OutboxError || error instanceof OutboxPreparationRefusal)
        ? error.code
        : attempts >= MAX_ATTEMPTS
          ? "retry_exhausted"
          : error instanceof OutboxPreparationRetry
            ? error.code
            : "prepare_failed";
    const providerContacted =
      (error instanceof OutboxPreparationRetry || error instanceof OutboxPreparationRefusal) &&
      error.providerContacted;
    if (providerContacted) {
      await recordProviderHealth(tx, live, "failure");
      if (failed) await recordDeliveryFailure(tx, live, code);
    }
    const now = await dueWorkTime(tx);
    const delay =
      error instanceof OutboxPreparationRetry && Number.isFinite(error.retryAfterMs)
        ? Math.max(1000, Math.min(error.retryAfterMs ?? 1000, 86400000))
        : retryMs(attempts);
    const due =
      decision?.notBefore ??
      new Date(Math.min(now.getTime() + delay, firstFailure.getTime() + RETRY_GIVE_UP_MS));
    await tx
      .update(integrationOutbox)
      .set({
        status: failed ? "failed" : "pending",
        retryFirstFailedAt: decision ? decision.firstFailedAt : firstFailure,
        attempts,
        dueAt: failed ? null : due,
        retryAfter: failed ? null : due,
        claimToken: null,
        claimExpiresAt: null,
        lastErrorCode: permanent
          ? code
          : cause?.blockedAt
            ? "external_cause_blocked"
            : !failed && external?.failure.disposition === "transient"
              ? externalOutboxRetryError(
                  external.admission.key.workKind,
                  cause?.firstFailedAt ?? external.admission.firstFailedAt ?? at,
                )
              : code,
        updatedAt: dbNow(),
      })
      .where(dispatchFence(op));
    await disposeFailedPrompt(tx, live);
    await recordBootstrapResultFailures(tx, live);
    return providerContacted &&
      code === "destination_deleted" &&
      ["github", "gitlab"].includes(live.destination.provider)
      ? live.channelId
      : null;
  });
  // Accepted failure evidence precedes closure, which takes the task/channel
  // prefix independently of the outbox settlement's leaf locks.
  if (deletedChannelId)
    await db.transaction((tx) => closeTaskChannel(tx, deletedChannelId, "destination_deleted"));
}
/** No network reads or runtime selection may precede this persisted-budget check. */
async function admitOutboxAttempt(
  db: AppDb,
  row: OutboxRow,
  intent: "send" | "reconcile",
): Promise<boolean> {
  const now = externalOutboxAttemptNow(row);
  let firstFailedAt = intent === "send" ? row.retryFirstFailedAt : row.reconcileFirstFailedAt;
  const admission = await outboundSpec(row)?.externalAdmission?.(db, row, {
    intent,
    firstFailedAt,
    now,
  });
  if (admission?.blocked) throw new ExternalCauseBlockedError(admission);
  if (admission?.firstFailedAt && (!firstFailedAt || admission.firstFailedAt < firstFailedAt)) {
    firstFailedAt = admission.firstFailedAt;
    await db
      .update(integrationOutbox)
      .set(
        intent === "send"
          ? {
              retryFirstFailedAt: firstFailedAt,
              lastErrorCode: externalOutboxRetryError(
                admission.key.workKind,
                admission.firstFailedAt,
              ),
            }
          : {
              reconcileFirstFailedAt: firstFailedAt,
              reconcileLastErrorCode: externalOutboxRetryError(
                admission.key.workKind,
                admission.firstFailedAt,
              ),
            },
      )
      .where(eq(integrationOutbox.id, row.id));
    if (intent === "send") {
      row.retryFirstFailedAt = firstFailedAt;
      row.lastErrorCode = externalOutboxRetryError(admission.key.workKind, admission.firstFailedAt);
    } else {
      row.reconcileFirstFailedAt = firstFailedAt;
      row.reconcileLastErrorCode = externalOutboxRetryError(
        admission.key.workKind,
        admission.firstFailedAt,
      );
    }
  }
  if (!firstFailedAt || now.getTime() < firstFailedAt.getTime() + RETRY_GIVE_UP_MS) return true;
  await db
    .update(integrationOutbox)
    .set(
      intent === "send"
        ? {
            status: "failed",
            dueAt: null,
            retryAfter: null,
            claimToken: null,
            claimExpiresAt: null,
            lastErrorCode: "retry_exhausted",
            updatedAt: now,
          }
        : {
            reconcileDueAt: null,
            reconcileRetryAfter: null,
            reconcileClaimToken: null,
            reconcileClaimExpiresAt: null,
            reconcileLastErrorCode: "retry_exhausted",
            updatedAt: now,
          },
    )
    .where(intent === "send" ? dispatchFence(row) : reconcileFence(row));
  return false;
}
export function createIntegrationOutboxDispatchJob(db: AppDb): DueWorkJob<OutboxRow> {
  return dispatchJob(db, false);
}
/** @public Explicit boot seam. No automatic registration. */
export function createStagedForgeOutboxDispatchJob(db: AppDb) {
  return dispatchJob(db, true);
}
async function releaseUnstartedOutboxDispatch(tx: Tx, op: OutboxRow): Promise<void> {
  if (!op.claimToken) return;
  await tx
    .update(integrationOutbox)
    .set({
      claimToken: null,
      claimExpiresAt: null,
      dueAt: sql`greatest(coalesce(${integrationOutbox.dueAt}, ${dbNow()}), ${dbNow()})`,
    })
    .where(
      and(
        eq(integrationOutbox.id, op.id),
        eq(integrationOutbox.claimToken, op.claimToken),
        eq(integrationOutbox.status, "pending"),
      ),
    );
}

function dispatchJob(db: AppDb, staged: boolean): DueWorkJob<OutboxRow> {
  const name = staged ? "staged-forge-outbox-dispatch" : "integration-outbox-dispatch";
  return {
    planCases: () => [
      {
        key: `${name}:claim`,
        selectiveOn: ["due_at", "retry_after"],
        build: (db) => outboxDispatchCandidatesQuery(db, new Date(), 4, true, staged).getSQL(),
      },
      {
        key: `${name}:candidate`,
        selectiveOn: ["due_at", "retry_after"],
        build: (db) => outboxDispatchCandidatesQuery(db, new Date(), 1, false, staged).getSQL(),
      },
      {
        key: `${name}:expired`,
        selectiveOn: ["claim_expires_at"],
        build: (db) => expiredOutboxDispatchQuery(db, new Date(), 4, staged).getSQL(),
      },
    ],
    name,
    pollMs: 1000,
    concurrency: 32,
    claim: (connection, options, signal) =>
      claimDispatch(connection, staged, { ...options, signal }),
    release: (op) => [(tx) => releaseUnstartedOutboxDispatch(tx, op)],
    run: (claimed) =>
      outboxWorkerBoundary(async () => {
        if (stagedOperation(claimed) !== staged) return { next: null };
        if (await retireOutboxOperation(db, claimed, dispatchFence(claimed))) return { next: null };
        if (claimed.op === "closure_notice" && !outboundSpec(claimed)?.handlers.closure_notice) {
          await db.transaction(async (tx) => {
            if (claimed.taskId)
              await tx.select().from(tasks).where(eq(tasks.id, claimed.taskId)).for(TASK_ROW_LOCK);
            if (claimed.channelId)
              await tx
                .select()
                .from(taskChannels)
                .where(eq(taskChannels.id, claimed.channelId))
                .for("update");
            const [live] = await tx
              .select()
              .from(integrationOutbox)
              .where(and(dispatchFence(claimed), eq(integrationOutbox.status, "pending")))
              .for("update");
            if (!live) return;
            if (live.dependsOnOpId) {
              const [root] = await tx
                .select()
                .from(integrationOutbox)
                .where(eq(integrationOutbox.id, live.dependsOnOpId));
              if (
                root &&
                !["sent", "failed"].includes(root.status) &&
                root.resolution !== "dismissed"
              ) {
                await defer(tx, live);
                return;
              }
            }
            await tx
              .update(integrationOutbox)
              .set({
                status: "sent",
                sentAt: dbNow(),
                updatedAt: dbNow(),
                claimToken: null,
                claimExpiresAt: null,
                dueAt: null,
                receipt: { providerReceipt: { notApplicable: true } },
              })
              .where(dispatchFence(live));
          });
          return { next: null };
        }
        let prepared: Prepared | null;
        let evidence: PreparedSendEvidence | undefined;
        let noticeEvidence: object | undefined;
        try {
          if (await promptLinkingUnavailable(db, claimed)) {
            await db.transaction((tx) => defer(tx, claimed, 60));
            return { next: null };
          }
          if (!(await admitOutboxAttempt(db, claimed, "send"))) return { next: null };
          evidence = await prepareOutboxSendEvidence(db, claimed);
          noticeEvidence = await prepareOutboundNoticeEvidence(db, claimed);
          prepared = await prepareDispatch(db, claimed, evidence, noticeEvidence);
        } catch (error) {
          await preparationFailed(db, claimed, error);
          return { next: null };
        }
        if (!prepared) return { next: null };
        let outcome: DispatchOutcome;
        const physical = { started: false, refused: false };
        const bookkeeping: (() => Promise<void>)[] = [];
        let ioEnded = false;
        // Work registered after the provider deadline belongs to an abandoned attempt.
        const beforeSettle = (work: () => Promise<void>) => {
          if (!ioEnded) bookkeeping.push(work);
        };
        try {
          const leaseSignal = await providerDispatchSignal(db, prepared.dispatchLease);
          const physicalDispatch = outboxPhysicalDispatch(
            db,
            prepared.op,
            prepared.dispatchLease,
            "send",
            evidence,
            noticeEvidence,
          );
          const dispatch: NonNullable<ProviderAttemptOptions["dispatch"]> = async (send) => {
            try {
              return await physicalDispatch(() => {
                physical.started = true;
                return send();
              });
            } catch (error) {
              if (!physical.started) physical.refused = true;
              throw error;
            }
          };
          const result = await withIoDeadline(
            (signal) =>
              prepared.latest && prepared.spec.inPlaceStatus
                ? prepared.spec.inPlaceStatus.applyLatest(
                    prepared.latest.payload,
                    prepared.latest.seq,
                    prepared.destination,
                    {
                      db,
                      signal,
                      dispatch,
                      dispatchLease: prepared.dispatchLease,
                      notice: prepared.notice,
                      checkpoint: async (value) => {
                        await writeProviderCheckpoint(db, prepared.op, value);
                        if (stagedOperation(prepared.op)) prepared.op.providerCheckpoint = value;
                      },
                      beforeSettle,
                    },
                  )
                : (prepared.spec.handlers[prepared.op.op]?.dispatch(
                    prepared.op,
                    prepared.destination,
                    {
                      db,
                      signal,
                      dispatch,
                      dispatchLease: prepared.dispatchLease,
                      notice: prepared.notice,
                      checkpoint: async (value) => {
                        await writeProviderCheckpoint(db, prepared.op, value);
                        if (stagedOperation(prepared.op)) prepared.op.providerCheckpoint = value;
                      },
                      beforeSettle,
                    },
                  ) ??
                  Promise.resolve<DispatchOutcome>({ rejected: true, code: "unsupported_op" })),
            leaseSignal,
          );
          outcome = result ?? { ambiguous: true };
        } catch (error) {
          const external = error instanceof Error ? externalFailureFromError(error) : undefined;
          outcome =
            error instanceof ExternalAdmissionSupersededError
              ? { not_sent: true, retryable: true, admissionSuperseded: true }
              : external && ["access", "unit", "wait"].includes(external.failure.disposition)
                ? {
                    not_sent: true,
                    retryable: true,
                    external,
                    ...(external.failure.disposition === "wait"
                      ? { runtimeRequired: true as const }
                      : {}),
                  }
                : { ambiguous: true, external };
        }
        ioEnded = true;
        await runBeforeSettle(prepared.op.id, bookkeeping);
        // Provider adapters may classify a gate's error; the physical witness takes precedence.
        if (physical.refused && !physical.started)
          outcome = {
            not_sent: true,
            retryable: true,
            external: outcome.external,
            ...(outcome.admissionSuperseded ? { admissionSuperseded: true as const } : {}),
          };
        await settleDispatch(db, prepared.op, {
          ...outcome,
          providerContacted: physical.started || outcome.providerContacted === true,
        });
        await runAfterSettle(prepared.op.id, outcome.afterSettle);
        return { next: null };
      }),
    complete: async () => {
      /* Settlement occurs in run under its original token. */
    },
  };
}

function outboxReconcileCandidatesQuery(
  db: AppDbOrTx,
  now: Date | SQL,
  limit: number,
  opId?: string,
  lock = true,
  staged = false,
) {
  const query = db
    .select({
      ...getColumns(integrationOutbox),
      externalObservation: outboxEnqueueObservationSql("current"),
      externalSuppressed: outboxClaimSuppressedSql(now),
    })
    .from(integrationOutbox)
    .where(
      and(
        outboundLaneSql(staged),
        staged ? replyOwnersOpen : undefined,
        opId ? eq(integrationOutbox.id, opId) : undefined,
        sql`${integrationOutbox.status} = 'unconfirmed'`,
        sql`${integrationOutbox.resolution} IS DISTINCT FROM 'dismissed'`,
        or(
          and(
            isNotNull(integrationOutbox.reconcileDueAt),
            isNull(integrationOutbox.reconcileClaimToken),
            sql`greatest(${integrationOutbox.reconcileDueAt}, ${integrationOutbox.reconcileRetryAfter}) <= ${now}::timestamptz`,
          ),
          lte(integrationOutbox.reconcileClaimExpiresAt, now),
        ),
        or(outboxClaimSuppressedSql(now), forgeOutboxNotHeldSql(now)),
      ),
    )
    .orderBy(
      asc(outboxClaimSuppressedSql(now)),
      asc(integrationOutbox.reconcileDueAt),
      asc(integrationOutbox.id),
    )
    .limit(limit);
  return lock ? query.for("update", { skipLocked: true }) : query;
}

async function claimReconcile(
  db: AppDb,
  staged: boolean,
  options: { limit: number; now?: Date; opId?: string; signal?: AbortSignal },
): Promise<OutboxRow[]> {
  return outboxWorkerBoundary(async () => {
    if (
      idleClaimProbe(db) &&
      !(
        await outboxReconcileCandidatesQuery(
          db,
          options.now ?? dbNow(),
          1,
          options.opId,
          false,
          staged,
        )
      ).length
    )
      return [];
    if (options.signal?.aborted) return [];
    return db.transaction(async (tx) => {
      const now = await dueWorkTime(tx, options.now);
      const rows = await outboxReconcileCandidatesQuery(
        tx,
        now,
        options.limit,
        options.opId,
        true,
        staged,
      );
      const result: OutboxRow[] = [];
      for (const row of rows) {
        if (row.externalSuppressed) {
          await settleExternalOutboxClaim(tx, row, now);
          continue;
        }
        const [claimed] = await tx
          .update(integrationOutbox)
          .set({
            reconcileClaimToken: randomUUID(),
            reconcileClaimExpiresAt: new Date(now.getTime() + LEASE_MS),
            reconcileDueAt: null,
            reconcileAttempts: row.reconcileAttempts + 1,
            updatedAt: dbNow(),
          })
          .where(and(eq(integrationOutbox.id, row.id), sql`NOT ${outboxClaimSuppressedSql(now)}`))
          .returning();
        if (claimed) result.push(startExternalOutboxAttempt(claimed, "reconcile", now));
      }
      return result;
    });
  });
}
async function prepareReconcile(
  db: AppDb,
  op: OutboxRow,
): Promise<{ destination: OutboundDestinationInput; dispatchLease: ProviderDispatchLease } | null> {
  return db.transaction(async (tx) => {
    if (await retireOutboxOperation(tx, op, reconcileFence(op))) return null;
    let input = await readOutboundDestination(tx, op, "reconcile");
    // Read reconciliation retains its original durable proof without current notice eligibility.
    await prepareOutboxAccountAuthority(tx, op);
    await prelockOutboundNotice(tx, op);
    let proof = await acquireOutboxSendAuthority(tx, input);
    if (input.subject === "task_channel") {
      await tx.select().from(tasks).where(eq(tasks.id, input.channelRow.taskId)).for(TASK_ROW_LOCK);
      const [channelRow] = await tx
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, input.channelRow.id))
        .for("update");
      if (!channelRow) return null;
      input = { ...input, channelRow };
      proof = await finalizeOutboxSendAuthority(tx, input, proof);
      input = readSendAuthorityProof(tx, proof);
      assertSendAuthorityProof(tx, input, proof);
    } else if (input.subject === "task_user") {
      await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for(TASK_ROW_LOCK);
    } else if (input.subject === "pre_task")
      await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, input.deliveryId))
        .for("update");
    const [live] = await tx
      .select()
      .from(integrationOutbox)
      .where(reconcileFence(op))
      .for("update");
    if (live?.status !== "unconfirmed" || live.resolution === "dismissed") return null;
    const spec = outboundSpec(op);
    if (!spec) return null;
    const check = await spec.recheckDestination(tx, input, proof);
    if ("refused" in check)
      throw new OutboxPreparationRefusal(
        normalizeOutboxErrorCode(op, check.refused, "destination_unauthorized"),
      );
    if (!live.reconcileClaimToken) throw new OutboxError("lease_lost");
    const dispatchLease = await beginProviderDispatchLease(
      tx,
      { kind: "outbox", id: live.id, claimToken: live.reconcileClaimToken },
      SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS,
    );
    return { destination: input, dispatchLease };
  });
}
async function settleReconcile(
  db: AppDb,
  op: OutboxRow,
  outcome: ReconcileOutcome,
  failed = false,
  failureCode?: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockSettlementAccount(tx, op.accountId);
    const checking = stagedOperation(op) && "found" in outcome;
    const allowed = !checking || stagedPrompt(op) || (await lockReplyOwner(tx, op, "receipt"));
    const destination = await readOutboundDestination(tx, op);
    if ("found" in outcome && op.op === "create_root")
      await settleOutboxRoot(tx, null, op, {
        sent: true,
        providerMessageId: outcome.providerMessageId,
        receipt: outcome.receipt,
      });
    else if (destination.subject === "task_channel") {
      await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, destination.channelRow.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, destination.channelRow.id))
        .for("update");
    } else if (destination.subject === "task_user") {
      await tx.select().from(tasks).where(eq(tasks.id, destination.taskId)).for(TASK_ROW_LOCK);
    } else if (destination.subject === "pre_task")
      await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, destination.deliveryId))
        .for("update");
    const [live] = await tx
      .select()
      .from(integrationOutbox)
      .where(reconcileFence(op))
      .for("update");
    if (live?.status !== "unconfirmed") return;
    if (
      checking &&
      "found" in outcome &&
      (!allowed || !(await recordReplyReceipt(tx, op, live, outcome.receipt)))
    )
      outcome = { unknown: true };
    if (stagedOperation(live) && "rejected" in outcome) {
      failed = true;
      failureCode = outcome.code;
      outcome = { unknown: true };
    }
    const now = await dueWorkTime(tx);
    if (outcome.admissionSuperseded) {
      await tx
        .update(integrationOutbox)
        .set({
          reconcileAttempts: Math.max(0, live.reconcileAttempts - 1),
          reconcileClaimToken: null,
          reconcileClaimExpiresAt: null,
          reconcileDueAt: new Date(now.getTime() + 1000),
          reconcileRetryAfter: new Date(now.getTime() + 1000),
          updatedAt: now,
        })
        .where(reconcileFence(op));
      return;
    }
    failed = failed || "not_sent" in outcome || "rate_limited" in outcome || !!outcome.external;
    if (outcome.providerContacted) {
      if ("found" in outcome) await recordProviderHealth(tx, live, "success");
      else if ("rejected" in outcome || failed) {
        await recordProviderHealth(tx, live, "failure");
        if ("rejected" in outcome)
          await recordDeliveryFailure(
            tx,
            live,
            normalizeOutboxErrorCode(live, outcome.code, "provider_rejected"),
          );
      }
    }
    if (outcome.externalSuccess && "found" in outcome)
      await clearExternalFailureCause(tx, outcome.externalSuccess, now);
    let externalDecision: ReturnType<typeof externalRetryDecision> | null = null;
    let externalOperationFirstFailedAt: Date | undefined;
    if (outcome.external) {
      const cause = await recordExternalFailure(tx, outcome.external, {
        now,
        firstFailedAt: outboxOperationFirstFailedAt(
          live,
          outcome.external.admission.key.workKind,
          "reconcile",
        ),
        owner: {
          workKind: "integration_outbox",
          workId: live.id,
          taskId: live.taskId,
          projectId: live.projectId,
        },
      });
      externalOperationFirstFailedAt =
        cause?.firstFailedAt ?? outcome.external.admission.firstFailedAt ?? now;
      const decision = (externalDecision = externalRetryDecision(
        { attempts: live.reconcileAttempts, firstFailedAt: live.reconcileFirstFailedAt },
        outcome.external,
        cause,
        now,
        "rate_limited" in outcome ? outcome.retryAfterMs : undefined,
      ));
      if (!decision.gaveUpAt && decision.attempts === live.reconcileAttempts) {
        await tx
          .update(integrationOutbox)
          .set({
            reconcileAttempts: Math.max(0, live.reconcileAttempts - 1),
            reconcileDueAt: decision.notBefore,
            reconcileRetryAfter: decision.notBefore,
            reconcileFirstFailedAt: decision.firstFailedAt,
            reconcileClaimToken: null,
            reconcileClaimExpiresAt: null,
            reconcileLastErrorCode: externalOutboxRetryOperation(live.reconcileLastErrorCode)
              ? live.reconcileLastErrorCode
              : "runtime_required",
            updatedAt: now,
          })
          .where(reconcileFence(op));
        return;
      }
      if (decision.gaveUpAt) {
        await tx
          .update(integrationOutbox)
          .set({
            reconcileDueAt: null,
            reconcileRetryAfter: null,
            reconcileClaimToken: null,
            reconcileClaimExpiresAt: null,
            reconcileFirstFailedAt: decision.firstFailedAt,
            reconcileLastErrorCode:
              "rejected" in outcome
                ? normalizeOutboxErrorCode(live, outcome.code, "provider_rejected")
                : cause?.blockedAt
                  ? "external_cause_blocked"
                  : outcome.external.failure.errorClass,
            updatedAt: now,
          })
          .where(reconcileFence(op));
        return;
      }
    }
    const firstFailure = externalDecision?.firstFailedAt ?? live.reconcileFirstFailedAt ?? now;
    const common = { reconcileClaimToken: null, reconcileClaimExpiresAt: null, updatedAt: dbNow() };
    if ("found" in outcome) {
      assertJsonbSafe(outcome.receipt as unknown as JsonValue);
      assertJsonbSafe(outcome.providerMessageId);
      if (
        live.channelId &&
        live.actor?.kind === "agent" &&
        ["post", "create_root"].includes(live.op)
      )
        await markChannelAddressedAnswered(
          tx,
          live.channelId,
          "addressedMessageIds" in live.payload ? (live.payload.addressedMessageIds ?? []) : [],
          "composerRevision" in live.payload ? live.payload.composerRevision : undefined,
        );
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          status: "sent",
          ...(stagedPrompt(live)
            ? { providerDispatchLeaseUntil: null, providerDispatchStartedAt: null }
            : {}),
          providerMessageId: outcome.providerMessageId,
          receipt: outcome.receipt,
          sentAt: now,
          reconcileLastErrorCode: null,
          reconcileFirstFailedAt: null,
          reconcileDueAt: null,
          reconcileRetryAfter: null,
        })
        .where(reconcileFence(op));
      await recordOutboundNoticeOutcome(tx, live, {
        settlement: "reconcile",
        providerMessageId: outcome.providerMessageId,
        receipt: outcome.receipt,
      });
      await recordSlackDmChooserWitness(tx, live, outcome.providerMessageId);
      await recordDisclosureOutcome(tx, live, outcome.providerMessageId, outcome.receipt);
    } else if ("rejected" in outcome) {
      const code = normalizeOutboxErrorCode(live, outcome.code, "provider_rejected");
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          status: "failed",
          lastErrorCode: code,
          reconcileLastErrorCode: code,
          reconcileDueAt: null,
          reconcileRetryAfter: null,
        })
        .where(reconcileFence(op));
      await recordBootstrapResultFailures(tx, live);
    } else if ("deferred" in outcome) {
      // Deferrals (eligibility checks, an absent runtime) read nothing and consume no attempt budget.
      const retry = new Date(
        Math.max(
          now.getTime() + 1000,
          Number.isFinite(outcome.retryAt)
            ? Math.min(outcome.retryAt, now.getTime() + 86_400_000)
            : 0,
        ),
      );
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          reconcileAttempts: Math.max(0, live.reconcileAttempts - 1),
          reconcileDueAt: retry,
          reconcileRetryAfter: retry,
          reconcileLastErrorCode: null,
        })
        .where(reconcileFence(op));
    } else {
      const retry =
        failed &&
        !failureCode &&
        live.reconcileAttempts < MAX_ATTEMPTS &&
        now.getTime() < firstFailure.getTime() + RETRY_GIVE_UP_MS
          ? (externalDecision?.notBefore ??
            new Date(
              Math.min(
                now.getTime() + retryMs(live.reconcileAttempts),
                firstFailure.getTime() + RETRY_GIVE_UP_MS,
              ),
            ))
          : null;
      await tx
        .update(integrationOutbox)
        .set({
          ...common,
          reconcileDueAt: retry,
          reconcileRetryAfter: retry,
          reconcileFirstFailedAt: firstFailure,
          reconcileLastErrorCode:
            outcome.external?.failure.disposition === "transient" && retry
              ? externalOutboxRetryError(
                  outcome.external.admission.key.workKind,
                  externalOperationFirstFailedAt,
                )
              : failed
                ? (failureCode ?? "reconcile_failed")
                : "not_found" in outcome
                  ? "not_found"
                  : "unknown",
        })
        .where(reconcileFence(op));
    }
    if (live.channelId && live.laneRole) await wakePendingLane(tx, live.channelId);
  });
}
export function createIntegrationOutboxReconcileJob(db: AppDb, opId?: string) {
  return reconcileJob(db, false, opId);
}
/** @public Marker reconciliation on the original operation only. */
export function createStagedForgeOutboxReconcileJob(db: AppDb, opId?: string) {
  return reconcileJob(db, true, opId);
}
async function releaseUnstartedOutboxReconcile(tx: Tx, op: OutboxRow): Promise<void> {
  if (!op.reconcileClaimToken) return;
  await tx
    .update(integrationOutbox)
    .set({
      reconcileClaimToken: null,
      reconcileClaimExpiresAt: null,
      reconcileDueAt: dbNow(),
      reconcileAttempts: sql`greatest(0, ${integrationOutbox.reconcileAttempts} - 1)`,
    })
    .where(
      and(
        eq(integrationOutbox.id, op.id),
        eq(integrationOutbox.reconcileClaimToken, op.reconcileClaimToken),
        eq(integrationOutbox.status, "unconfirmed"),
      ),
    );
}

function reconcileJob(db: AppDb, staged: boolean, opId?: string): DueWorkJob<OutboxRow> {
  const name = staged ? "staged-forge-outbox-reconcile" : "integration-outbox-reconcile";
  return {
    planCases: () => [
      {
        key: `${name}:claim`,
        selectiveOn: [
          "integration_outbox.reconcile_due_at",
          "integration_outbox.reconcile_retry_after",
          "integration_outbox.reconcile_claim_expires_at",
        ],
        build: (db) =>
          outboxReconcileCandidatesQuery(db, new Date(), 4, undefined, true, staged).getSQL(),
      },
      {
        key: `${name}:candidate`,
        selectiveOn: [
          "integration_outbox.reconcile_due_at",
          "integration_outbox.reconcile_retry_after",
          "integration_outbox.reconcile_claim_expires_at",
        ],
        build: (db) =>
          outboxReconcileCandidatesQuery(db, new Date(), 1, undefined, false, staged).getSQL(),
      },
      {
        key: `${name}:operation`,
        selectiveOn: ["integration_outbox.id", "external_failure_causes.work_kind"],
        build: (db) =>
          outboxReconcileCandidatesQuery(
            db,
            new Date(),
            4,
            "00000000-0000-4000-8000-000000000001",
            true,
            staged,
          ).getSQL(),
      },
    ],
    name,
    pollMs: 1000,
    concurrency: 16,
    claim: (connection, options, signal) =>
      claimReconcile(connection, staged, { ...options, opId, signal }),
    release: (op) => [(tx) => releaseUnstartedOutboxReconcile(tx, op)],
    run: (op) =>
      outboxWorkerBoundary(async () => {
        if (stagedOperation(op) !== staged) return { next: null };
        let result: ReconcileOutcome = { unknown: true };
        let failed = false;
        let failureCode: string | undefined;
        let external: import("@/server/external-failure").ExternalFailureReport | undefined;
        const physical = { contacted: false };
        try {
          if (!(await admitOutboxAttempt(db, op, "reconcile"))) return { next: null };
          const prepared = await prepareReconcile(db, op);
          const handler = outboundSpec(op)?.reconcile;
          if (prepared && handler)
            result = (await withIoDeadline(
              (signal) =>
                handler.reconcile(op, prepared.destination, {
                  db,
                  signal,
                  providerCheckpoint: op.providerCheckpoint,
                  dispatchLease: prepared.dispatchLease,
                  dispatch: async (send) =>
                    outboxPhysicalDispatch(
                      db,
                      op,
                      prepared.dispatchLease,
                      "reconcile",
                    )(() => {
                      physical.contacted = true;
                      return send();
                    }),
                }),
              await providerDispatchSignal(db, prepared.dispatchLease),
            )) ?? { unknown: true };
        } catch (error) {
          failed = true;
          if (error instanceof ExternalAdmissionSupersededError)
            result = { not_sent: true, retryable: true, admissionSuperseded: true };
          external = externalFailureFromError(
            error instanceof Error ? error : new Error("reconcile failed"),
          );
          if (error instanceof OutboxPreparationRefusal) failureCode = error.code;
        }
        await settleReconcile(
          db,
          op,
          {
            ...result,
            external: external ?? result.external,
            providerContacted: physical.contacted || result.providerContacted === true,
          },
          failed,
          failureCode,
        );
        await runAfterSettle(op.id, result.afterSettle);
        return { next: null };
      }),
    complete: async () => {
      /* Settlement occurs in run under its original token. */
    },
  };
}
export function createChannelStatusRefreshJob(db: AppDb): DueWorkJob<{ taskId: string }> {
  return {
    name: "integration-channel-status-refresh",
    planCases: () => [
      {
        key: "integration-channel-status-refresh:claim",
        build: (connection) => pendingChannelStatusRefreshes(connection, 1).getSQL(),
        selectiveOn: ["updated_at", "task_id"],
        orderedWorklistIndex: "integration_status_refreshes_worklist_idx",
      },
    ],
    pollMs: 1000,
    concurrency: 1,
    claim: async (connection, { limit }) => pendingChannelStatusRefreshes(connection, limit),
    run: async ({ taskId }) => {
      await materializeChannelStatusRefresh(db, taskId);
      return { next: null };
    },
    complete: async () => {
      /* Materialization consumes the durable demand in its task-first tx. */
    },
  };
}

export function createChannelRebindJob(db: AppDb): DueWorkJob<{ bindingId: string }> {
  return {
    name: "integration-channel-rebind",
    planCases: () => [
      {
        key: "integration-channel-rebind:claim",
        build: (connection) => pendingChannelRebinds(connection, 1).getSQL(),
        selectiveOn: ["updated_at", "binding_id"],
        orderedWorklistIndex: "integration_channel_rebinds_worklist_idx",
      },
    ],
    pollMs: 1000,
    concurrency: 1,
    claim: async (connection, { limit }) => pendingChannelRebinds(connection, limit),
    run: ({ bindingId }) =>
      outboxWorkerBoundary(async () => {
        await materializeChannelRebind(db, bindingId);
        return { next: null };
      }),
    complete: async () => {
      /* Each completed sweep conditionally consumes its own demand. */
    },
  };
}

export function registerIntegrationOutboxJobs(db: AppDb): () => void {
  const stops = [
    registerDueWorkJob(createIntegrationOutboxDispatchJob(db)),
    registerDueWorkJob(createChannelStatusRefreshJob(db)),
    registerDueWorkJob(createChannelRebindJob(db)),
    registerDueWorkJob(createIntegrationOutboxReconcileJob(db)),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
