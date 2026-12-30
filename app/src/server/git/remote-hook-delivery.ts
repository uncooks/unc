import { withDbRetry } from "@/server/db/retry";
import {
  busy,
  lockForgeIdentity,
  recoverRow,
  restarting,
  recordReplayFailure,
} from "@/server/git/forge-recovery";
import { asError } from "@/server/tracing";
import { directTransportId } from "@/server/integrations/forge/tag-identity";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import {
  accounts,
  projectGitRemotes,
  projects,
  webhookDeliveries as receipts,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { RETRY_GIVE_UP_MS, retryAfterFailure } from "@/server/retry-policy";
import { CoverageChangedError } from "./coverage-changed-error";
import { hookEndpoint, legacyOriginId } from "./legacy-authority";
import {
  assertAccessRevisions,
  lockLiveRemoteCoverage,
  requireRemoteSelection,
  type RemoteAnchor,
  type RemoteRef,
} from "./remote-connection";
import {
  remoteHookRetryEnvelopeSchema,
  type RemoteHookAdmissionOutcome,
  type RemoteHookConsumer,
  type RemoteHookDeliveryApi,
  type RemoteHookRetryEnvelope,
  type RemoteHookTerminalOutcome,
} from "./remote-hook-contracts";
import { WEBHOOK_CLAIM_LEASE_MS, WebhookDeliveryConflictError } from "./webhook-deliveries";

type Receipt = typeof receipts.$inferSelect;
interface Claim {
  receipt: Receipt;
  token: string;
}
/** Coverage locks do not wait, so both the claim and the admission restart whole when one is busy. */
const RETRY_BUSY_LOCKS = { extraRetryableCodes: new Set(["55P03"]) };

type Admission = { claimed: Claim } | { outcome: RemoteHookAdmissionOutcome };

const owner = (ref: RemoteRef) =>
  and(
    eq(projectGitRemotes.id, ref.remoteId),
    eq(projectGitRemotes.projectId, ref.projectId),
    eq(projectGitRemotes.accountId, ref.accountId),
  );
const remoteReceipt = (ref: RemoteRef, deliveryId: string) =>
  and(
    eq(receipts.scope, "remote"),
    eq(receipts.remoteId, ref.remoteId),
    eq(receipts.projectId, ref.projectId),
    eq(receipts.deliveryId, deliveryId),
  );
const ownedReceipt = eq(receipts.scope, "remote");
const tokenFence = (claim: Claim) =>
  and(
    eq(receipts.id, claim.receipt.id),
    eq(receipts.status, "claimed"),
    eq(receipts.claimToken, claim.token),
  );

async function receiptClock(db: AppDb | Tx, at?: Date) {
  if (at) return at;
  const result = await db.execute<{ at: string }>(
    sql`SELECT date_trunc('milliseconds', clock_timestamp()) AS at`,
  );
  const row = result.rows[0];
  if (!row) throw new Error("Remote receipt clock is unavailable");
  return new Date(row.at);
}

/**
 * Deliveries share the remote: each one only needs its hook, target and state to hold still.
 * Settings and deletion use "no key update", which excludes deliveries, not foreign-key checks.
 */
async function lockRemoteOwner(tx: Tx, ref: RemoteRef, mode: "share" | "no key update") {
  const [project] = await tx
    .select({ deletion: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(and(eq(projects.id, ref.projectId), eq(projects.accountId, ref.accountId)))
    .for("share", restarting() ? { noWait: true } : undefined);
  if (!project) return null;
  const [remote] = await tx
    .select()
    .from(projectGitRemotes)
    .where(owner(ref))
    .for(mode, restarting() ? { noWait: true } : undefined);
  return remote ? { remote, projectDeleting: project.deletion !== null } : null;
}

function wireId(value: JsonValue | undefined) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value)
      ? value
      : null;
}

function payloadRepoId(input: RemoteHookRetryEnvelope) {
  const { payload, target } = input;
  const repository = payload.repository ?? null;
  const project = payload.project ?? null;
  if (target.provider === "github") return isJsonObject(repository) ? wireId(repository.id) : null;
  return (isJsonObject(project) ? wireId(project.id) : null) ?? wireId(payload.project_id);
}

/** No default lookup and no scalar authority. Retain the locks through the consumer commit. */
async function validateSource(
  tx: Tx,
  input: RemoteHookRetryEnvelope,
  liveOwner: Awaited<ReturnType<typeof lockRemoteOwner>>,
  selectAutomation = true,
) {
  const { source, target } = input;
  if (!liveOwner || liveOwner.projectDeleting) return null;
  const { remote } = liveOwner;
  if (source.kind !== "direct") return null;
  const endpoint = hookEndpoint(remote);
  if (
    remote.state !== "attached" ||
    remote.gitProvider !== target.provider ||
    endpoint.origin !== target.origin ||
    endpoint.repoUrl !== target.repoUrl ||
    remote.forgeRepoId !== target.forgeRepoId ||
    payloadRepoId(input) !== target.forgeRepoId
  )
    return null;
  let automation: RemoteAnchor | null = null;
  if (selectAutomation) {
    try {
      automation = (await requireRemoteSelection(tx, target)).anchor;
    } catch (error) {
      if (!(error instanceof CoverageChangedError)) throw error;
    }
  }
  if (
    !remote.webhookSecret ||
    remote.webhookId !== source.hookId ||
    remote.webhookInstalledGeneration !== source.installedGeneration ||
    remote.webhookCallbackUrl !== source.callback.url ||
    (source.callback.route === "legacy" && legacyOriginId(target) !== target.remoteId)
  )
    return null;
  return { input, automation };
}

function checkEnvelope(row: Receipt, event: string, hash: string) {
  if (row.event !== event || row.bodySha256 !== hash) throw new WebhookDeliveryConflictError();
}

export function readEnvelope(row: Receipt) {
  return remoteHookRetryEnvelopeSchema.parse({
    version: 1,
    deliveryId: row.deliveryId,
    event: row.event,
    action: row.action,
    bodySha256: row.bodySha256,
    payload: row.retryPayload,
    ...row.retryRepoSnapshot,
    ...row.retryFence,
  });
}

function doneOutcome(row: Receipt): RemoteHookAdmissionOutcome {
  return row.lastError !== null ? "rejected" : "duplicate";
}

function claimAvailable(row: Receipt, now: Date, scheduled: boolean) {
  return (
    !(row.claimToken && row.leaseUntil && row.leaseUntil > now) &&
    !(row.recoveryClaimToken && row.recoveryClaimUntil && row.recoveryClaimUntil > now) &&
    (!scheduled || !row.nextAttemptAt || row.nextAttemptAt <= now)
  );
}

function exhausted(row: Receipt, now: Date) {
  return now.getTime() >= (row.retryFirstFailedAt ?? row.createdAt).getTime() + RETRY_GIVE_UP_MS;
}

/** One token fences both signed HTTP deliveries and database replay. */
async function claimReceipt(tx: Tx, row: Receipt, now: Date): Promise<Claim> {
  const token = randomUUID();
  await tx
    .update(receipts)
    .set({
      status: "claimed",
      claimToken: token,
      leaseUntil: new Date(now.getTime() + WEBHOOK_CLAIM_LEASE_MS),
      completedAt: null,
      nextAttemptAt: null,
      recoveryClaimToken: null,
      recoveryClaimUntil: null,
      updatedAt: now,
    })
    .where(eq(receipts.id, row.id));
  return { receipt: row, token };
}

async function lockClaim(tx: Tx, claim: Claim, at?: Date) {
  // At real runtime use the database clock after crossing the lock wait.
  const [row] = await tx
    .select()
    .from(receipts)
    .where(tokenFence(claim))
    .for("update", restarting() ? { noWait: true } : undefined);
  return row?.leaseUntil && row.leaseUntil > (await receiptClock(tx, at)) ? row : null;
}

async function finish(tx: Tx, id: string, outcome: RemoteHookTerminalOutcome | null, now: Date) {
  await tx
    .update(receipts)
    .set({
      status: "done",
      lastError: outcome === "duplicate" || outcome === "admitted" ? null : outcome,
      completedAt: now,
      updatedAt: now,
      claimToken: null,
      leaseUntil: null,
      recoveryClaimToken: null,
      recoveryClaimUntil: null,
      nextAttemptAt: null,
      retryGaveUpAt: outcome === "exhausted" ? now : null,
    })
    .where(eq(receipts.id, id));
}

async function fail(tx: Tx, claim: Claim, at?: Date) {
  const row = await lockClaim(tx, claim, at);
  if (!row) return;
  const now = await receiptClock(tx, at);
  const retry = retryAfterFailure(
    { attempts: row.retryAttempts, firstFailedAt: row.retryFirstFailedAt ?? row.createdAt },
    now,
  );
  await tx
    .update(receipts)
    .set({
      status: "failed",
      claimToken: null,
      leaseUntil: null,
      lastError: "remote_ingest_failed",
      retryFirstFailedAt: retry.firstFailedAt,
      retryAttempts: retry.attempts,
      // At the deadline the replay path terminalizes the direct delivery.
      nextAttemptAt: retry.notBefore ?? now,
      updatedAt: now,
    })
    .where(eq(receipts.id, row.id));
}

async function claimDirect(
  tx: Tx,
  input: RemoteHookRetryEnvelope,
  scheduled: boolean,
  at?: Date,
  expectedReceiptId?: string,
  firstBind?: RemoteHookConsumer["firstBind"],
): Promise<Admission> {
  const { target } = input;
  const liveAccount = await lockLiveRemoteCoverage(tx, target.accountId, target.projectId);
  // Deletion cancels journal ownership explicitly; no new work takes its place.
  if (!liveAccount) return { outcome: "rejected" };
  const locked = await lockRemoteOwner(tx, target, "share");
  if (!locked || locked.projectDeleting) return { outcome: "rejected" };
  const key = directTransportId(input);
  // Copies of one delivery take turns here, so only the first one binds and inserts.
  await lockForgeIdentity(tx, `remote-delivery:${target.remoteId}:${key}`);
  const [existing] = await tx
    .select()
    .from(receipts)
    .where(remoteReceipt(target, key))
    .for("update", restarting() ? { noWait: true } : undefined);
  if (existing) {
    const saved = readEnvelope(existing);
    if (saved.deliveryId !== input.deliveryId) throw new WebhookDeliveryConflictError();
    if (
      input.signedGitlabMessage &&
      (!saved.signedGitlabMessage ||
        !isDeepStrictEqual(saved.target, target) ||
        !isDeepStrictEqual(saved.source, input.source))
    )
      throw new WebhookDeliveryConflictError();
  }
  const now = await receiptClock(tx, at);
  const accepted = scheduled ? null : await validateSource(tx, input, locked, !existing);
  if (!scheduled && !accepted) return { outcome: "rejected" };
  if (existing) {
    if (expectedReceiptId && existing.id !== expectedReceiptId) return { outcome: "rejected" };
    checkEnvelope(existing, input.event, input.bodySha256);
    if (existing.status === "failed" && existing.retryGaveUpAt) return { outcome: "rejected" };
    if (existing.status === "done") return { outcome: doneOutcome(existing) };
    if (!claimAvailable(existing, now, scheduled)) return { outcome: "in_progress" };
    return { claimed: await claimReceipt(tx, existing, now) };
  }
  if (!accepted) return { outcome: "rejected" };
  const winner = accepted.automation;
  const forgeRouting = await firstBind?.(tx, {
    input: { ...input, forgeRouting: undefined, automationWitness: undefined },
    automation: winner,
  });
  // A project-scoped historical receipt is not evidence that this remote admitted it.
  const [row] = await tx
    .insert(receipts)
    .values({
      id: ulid(),
      scope: "remote",
      projectId: target.projectId,
      remoteId: target.remoteId,
      deliveryId: key,
      event: input.event,
      action: input.action,
      bodySha256: input.bodySha256,
      status: "failed",
      retryPayload: input.payload,
      retryProvider: target.provider,
      retryRepoSnapshot: sql`${JSON.stringify({
        target,
        receivedAt: input.receivedAt,
        signedGitlabMessage: input.signedGitlabMessage,
        ...(input.signedGitlabMessage ? { deliveryId: input.deliveryId } : {}),
        forgeRouting,
      })}::jsonb`,
      retryFence: sql`${JSON.stringify({
        source: input.source,
        automationWitness: winner && {
          kind: winner.kind,
          integrationId: winner.integrationId,
          installationId: winner.installationId,
          lifecycleRevision: winner.lifecycleRevision,
          accessRevision: winner.accessRevision,
          ...(forgeRouting === undefined ? {} : { slot: winner.slot }),
        },
      })}::jsonb`,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!row) throw new Error("Remote receipt was not recorded");
  const claimed = await claimReceipt(tx, row, now);
  if (winner) await assertAccessRevisions(tx, [winner]);
  return { claimed };
}

async function admitDirect(
  tx: Tx,
  claim: Claim,
  consumer: RemoteHookConsumer,
  at?: Date,
): Promise<RemoteHookAdmissionOutcome> {
  const claimedInput = readEnvelope(claim.receipt);

  if (
    !(await lockLiveRemoteCoverage(
      tx,
      claimedInput.target.accountId,
      claimedInput.target.projectId,
    ))
  )
    return "in_progress";
  const owner = await lockRemoteOwner(tx, claimedInput.target, "share");
  if (!owner || owner.projectDeleting) return "in_progress";
  const now = await receiptClock(tx, at);
  const row = await lockClaim(tx, claim, at);
  if (!row) return "in_progress";
  // A destination can retire its routes while this worker waits on coverage.
  const input = readEnvelope(row);
  if (exhausted(row, now)) {
    await finish(tx, row.id, "exhausted", now);
    return "rejected";
  }
  const witness = input.automationWitness;
  const accepted = await validateSource(tx, input, owner, witness != null);
  const current = accepted?.automation;
  // Old unbound evidence cannot discover authority on retry. An explicitly
  // empty witness still admits machine facts without automation.
  const matching =
    witness === null ||
    (witness !== undefined &&
      current?.kind === witness.kind &&
      current.integrationId === witness.integrationId &&
      current.installationId === witness.installationId &&
      (input.forgeRouting === undefined || isDeepStrictEqual(current.slot, witness.slot)));
  const outcome =
    accepted && (matching || input.forgeRouting !== undefined)
      ? await consumer(tx, {
          input,
          automation: matching && witness !== null ? accepted.automation : null,
        })
      : "rejected";
  await finish(tx, row.id, outcome, await receiptClock(tx, at));
  if (current && matching && outcome === "admitted") await assertAccessRevisions(tx, [current]);
  return outcome;
}

async function runDirect(
  db: AppDb,
  claim: Claim,
  consumer: RemoteHookConsumer,
  at?: Date,
): Promise<RemoteHookAdmissionOutcome> {
  const claimedInput = readEnvelope(claim.receipt);
  try {
    // Each attempt rechecks the claim and current authority in a fresh transaction.
    return await withDbRetry(
      () => db.transaction((tx) => admitDirect(tx, claim, consumer, at)),
      RETRY_BUSY_LOCKS,
    );
  } catch (error) {
    await db.transaction(async (tx) => {
      if (
        !(await lockLiveRemoteCoverage(
          tx,
          claimedInput.target.accountId,
          claimedInput.target.projectId,
        ))
      )
        return;
      const owner = await lockRemoteOwner(tx, claimedInput.target, "share");
      if (owner?.remote.state === "attached" && !owner.projectDeleting) await fail(tx, claim, at);
    });
    throw error;
  }
}

async function ingest(
  db: AppDb,
  value: RemoteHookRetryEnvelope,
  consumer: RemoteHookConsumer,
): Promise<RemoteHookAdmissionOutcome> {
  const input = remoteHookRetryEnvelopeSchema.parse(value);
  if (input.source.kind !== "direct")
    throw new Error("Installation delivery requires atomic inbox admission");
  const admission = await withDbRetry(
    () =>
      db.transaction((tx) =>
        claimDirect(tx, input, false, undefined, undefined, consumer.firstBind),
      ),
    RETRY_BUSY_LOCKS,
  );
  return "claimed" in admission ? runDirect(db, admission.claimed, consumer) : admission.outcome;
}

async function replayDirect(db: AppDb, consumer: RemoteHookConsumer, row: Receipt, now?: Date) {
  try {
    const input = readEnvelope(row);
    if (input.source.kind !== "direct") throw Error("Invalid direct receipt");
    let outcome: Error | "done" | undefined;
    await recoverRow(db, async (tx) => {
      const admission = await claimDirect(tx, input, true, now, row.id);
      if (!("claimed" in admission)) return;
      try {
        // Coverage belongs to the exact savepoint handle passed to the consumer.
        await tx.transaction((child) => admitDirect(child, admission.claimed, consumer, now));
        outcome = "done";
      } catch (error) {
        if (busy(error)) throw error;
        await fail(tx, admission.claimed, now);
        outcome = asError(error);
      }
    });
    if (!outcome) return;
    if (outcome !== "done") {
      recordReplayFailure(outcome);
      return "failed";
    }
    return "done";
  } catch (error) {
    recordReplayFailure(asError(error));
    // Persist only retry metadata for replay diagnostics.
    return "invalid";
  }
}

export async function retryDirectById(db: AppDb, consumer: RemoteHookConsumer, id: string) {
  const [row] = await db
    .select()
    .from(receipts)
    .where(and(ownedReceipt, eq(receipts.id, id)));
  if (!row || row.status === "done") return;
  return replayDirect(db, consumer, row);
}

export async function recoverRemoteHookDeliveries(
  db: AppDb,
  consumer: RemoteHookConsumer,
  options: { limit?: number; now?: Date } = {},
) {
  const now = await receiptClock(db, options.now);
  const predicate = and(
    ownedReceipt,
    sql`(${receipts.status}='claimed' or (${receipts.status}='failed' and ${receipts.retryGaveUpAt} is null))`,
    or(isNull(receipts.nextAttemptAt), sql`${receipts.nextAttemptAt} <= ${now}`),
    or(isNull(receipts.leaseUntil), sql`${receipts.leaseUntil} <= ${now}`),
    or(isNull(receipts.recoveryClaimUntil), sql`${receipts.recoveryClaimUntil} <= ${now}`),
  );
  const position = { at: sql<string>`${receipts.updatedAt}::text`, id: receipts.id };
  const [last] = await db
    .select(position)
    .from(receipts)
    .where(predicate)
    .orderBy(desc(receipts.updatedAt), desc(receipts.id))
    .limit(1);
  let retried = 0,
    failed = 0;
  let cursor: typeof last | undefined;
  const limit = options.limit ?? 20;
  const key = sql`(${receipts.updatedAt},${receipts.id})`;
  while (last && retried < limit) {
    const due = await db
      .select({ row: receipts, ...position })
      .from(receipts)
      .where(
        and(
          predicate,
          sql`${key} <= (${last.at},${last.id})`,
          cursor ? sql`${key} > (${cursor.at},${cursor.id})` : undefined,
        ),
      )
      .orderBy(asc(receipts.updatedAt), asc(receipts.id))
      .limit(20);
    if (!due.length) break;
    for (const { row, at, id } of due) {
      cursor = { at, id };
      if (retried >= limit) break;
      const result = await replayDirect(db, consumer, row, options.now);
      if (result === "failed" || result === "done") retried++;
      if (result === "failed" || result === "invalid") failed++;
    }
  }
  return { retried, failed };
}

/** @public Retain direct receipts through recovery and terminal retention. */
export async function expireRemoteHookDeliveries(
  db: AppDb,
  options: { limit?: number; now?: Date; id?: string } = {},
) {
  return db.transaction(async (tx) => {
    const now = await receiptClock(tx, options.now);
    const cutoff = new Date(now.getTime() - 23 * 60 * 60 * 1000);
    const rows = await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(
        and(
          ownedReceipt,
          options.id !== undefined ? eq(receipts.id, options.id) : undefined,
          eq(receipts.status, "done"),
          isNull(receipts.claimToken),
          isNull(receipts.recoveryClaimToken),
          sql`${receipts.completedAt} <= ${cutoff}`,
        ),
      )
      .orderBy(asc(receipts.completedAt), asc(receipts.id))
      .limit(options.limit ?? 100)
      .for("update", { skipLocked: true });
    for (const row of rows) await tx.delete(receipts).where(eq(receipts.id, row.id));
    return rows.length;
  });
}

/** The settings/deletion caller retains its remote owner lock through its state transition. */
export async function hasPending(tx: Tx, ref: RemoteRef) {
  if (!(await lockRemoteOwner(tx, ref, "no key update"))) return false;
  const [direct] = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.scope, "remote"),
        eq(receipts.remoteId, ref.remoteId),
        eq(receipts.projectId, ref.projectId),
        sql`(${receipts.status}='claimed' or (${receipts.status}='failed' and ${receipts.retryGaveUpAt} is null))`,
      ),
    )
    .limit(1);
  return !!direct;
}

/** Destination cancellation owns routes, not the source envelope or its fact stage.
 * Both replay paths read the locked snapshot before admitting any occurrence. */
export async function cancelDestinationRoutes(tx: Tx, accountId: string, projectId: string) {
  const routedToProject = (envelope: ReturnType<typeof sql>) => sql`exists (
    select from jsonb_array_elements(${envelope}#>'{forgeRouting,occurrences}') occurrence
    where coalesce(occurrence#>>'{routing,owner,projectId}', occurrence#>>'{routing,createProjectId}')=${projectId})`;
  const trim = (snapshot: NonNullable<RemoteHookRetryEnvelope["forgeRouting"]>) => {
    const occurrences = snapshot.occurrences.filter(
      ({ routing }) => (routing.owner?.projectId ?? routing.createProjectId) !== projectId,
    );
    return occurrences.length === snapshot.occurrences.length ? null : { ...snapshot, occurrences };
  };
  const direct = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.scope, "remote"),
        sql`(${receipts.status}='claimed' or (${receipts.status}='failed' and ${receipts.retryGaveUpAt} is null))`,
        ne(receipts.projectId, projectId),
        sql`${receipts.retryRepoSnapshot}#>>'{target,accountId}'=${accountId} and ${routedToProject(sql`${receipts.retryRepoSnapshot}`)}`,
      ),
    )
    .orderBy(receipts.id)
    .for("update", { noWait: true });
  for (const row of direct) {
    const input = readEnvelope(row);
    if (!input.forgeRouting) continue;
    const forgeRouting = trim(input.forgeRouting);
    if (forgeRouting)
      await tx
        .update(receipts)
        .set({
          retryRepoSnapshot: sql`jsonb_set(${receipts.retryRepoSnapshot},'{forgeRouting}',${JSON.stringify(forgeRouting)}::jsonb)`,
        })
        .where(eq(receipts.id, row.id));
  }
}

/** Call with account deletion authority already held, before the owning project cascades. */
export async function cancelForDeletion(tx: Tx, ref: RemoteRef) {
  const owner = await lockRemoteOwner(tx, ref, "no key update");
  if (!owner) return;
  const [account] = await tx
    .select({ deletion: accounts.deletionStartedAt })
    .from(accounts)
    .where(eq(accounts.id, ref.accountId));
  if (!owner.projectDeleting && !account?.deletion)
    throw new Error("Remote delivery cancellation requires deletion authority");
  const now = await receiptClock(tx);
  // Admission and replay share the remote row that this transaction holds exclusively.
  // Clearing the claim changes its authority before any old owner can run or re-enqueue
  // a failed admission.
  const direct = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.scope, "remote"),
        eq(receipts.projectId, ref.projectId),
        eq(receipts.remoteId, ref.remoteId),
        sql`(${receipts.status}='claimed' or (${receipts.status}='failed' and ${receipts.retryGaveUpAt} is null))`,
      ),
    )
    .for("update");
  for (const { id } of direct) await finish(tx, id, "deletion_cancelled", now);
}

/** @public Post-cutover transport. Consumers must use the supplied transaction and exact remote. */
export const remoteHookDelivery = {
  ingest,
  hasPending,
  cancelForDeletion,
} satisfies RemoteHookDeliveryApi & {
  hasPending: typeof hasPending;
  cancelForDeletion: typeof cancelForDeletion;
};
