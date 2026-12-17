import { busy, recoverRow, restarting, recordReplayFailure } from "@/server/git/forge-recovery";
import { asError } from "@/server/tracing";
import { tagTransportId } from "@/server/integrations/forge/tag-identity";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "@/server/integrations/forge/staged-fact-namespace";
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
import { legacyOriginId } from "./legacy-authority";
import {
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

async function lockRemoteOwner(tx: Tx, ref: RemoteRef) {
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
    .for("update", restarting() ? { noWait: true } : undefined);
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
  if (
    remote.state !== "attached" ||
    remote.gitProvider !== target.provider ||
    remote.origin !== target.origin ||
    remote.repoUrl !== target.repoUrl ||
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
  if (source.kind !== "direct") return null;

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

function doneOutcome(row: Receipt): RemoteHookAdmissionOutcome {
  return row.remoteOutcome === "rejected" ||
    row.remoteOutcome === "deletion_cancelled" ||
    row.remoteOutcome === "exhausted"
    ? "rejected"
    : "duplicate";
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

async function finish(
  tx: Tx,
  id: string,
  outcome: RemoteHookTerminalOutcome | null,
  now: Date,
  lastError?: string,
) {
  await tx
    .update(receipts)
    .set({
      status: "done",
      remoteOutcome: outcome,
      ...(lastError ? { lastError } : {}),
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
  signedStages = false,
): Promise<Admission> {
  const { target } = input;
  const liveAccount = await lockLiveRemoteCoverage(tx, target.accountId);
  // Deletion cancels journal ownership explicitly; no new work takes its place.
  if (!liveAccount) return { outcome: "rejected" };
  const locked = await lockRemoteOwner(tx, target);
  if (!locked || locked.projectDeleting) return { outcome: "rejected" };
  const key =
    signedStages || input.forgeRouting?.machine?.staged?.startsWith("tag:")
      ? tagTransportId(input)
      : input.deliveryId;
  const candidates = await tx
    .select()
    .from(receipts)
    .where(or(remoteReceipt(target, key), remoteReceipt(target, input.deliveryId)))
    .for("update", restarting() ? { noWait: true } : undefined);
  const matching = candidates.filter((row) => {
    if (key === input.deliveryId) {
      if (signedStages && row.remoteRetry && row.remoteRetry.deliveryId !== input.deliveryId)
        throw new WebhookDeliveryConflictError();
      return true;
    }
    const saved = remoteHookRetryEnvelopeSchema.parse(row.remoteRetry);
    if (
      saved.source.kind !== "direct" ||
      input.source.kind !== "direct" ||
      saved.deliveryId !== input.deliveryId ||
      !isDeepStrictEqual(saved.target, target)
    )
      throw new WebhookDeliveryConflictError();
    if (
      saved.source.installedGeneration !== input.source.installedGeneration &&
      row.deliveryId === input.deliveryId
    )
      return false;
    if (!isDeepStrictEqual(saved.source, input.source)) throw new WebhookDeliveryConflictError();
    return true;
  });
  if (matching.length > 1) throw new WebhookDeliveryConflictError();
  const [existing] = matching;
  const now = await receiptClock(tx, at);
  const accepted = scheduled ? null : await validateSource(tx, input, locked, !existing);
  if (!scheduled && !accepted) return { outcome: "rejected" };
  if (existing) {
    if (expectedReceiptId && existing.id !== expectedReceiptId) return { outcome: "rejected" };
    checkEnvelope(existing, input.event, input.bodySha256);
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
      remoteRetry: {
        ...input,
        forgeRouting,
        automationWitness: winner && {
          kind: winner.kind,
          integrationId: winner.integrationId,
          installationId: winner.installationId,
          lifecycleRevision: winner.lifecycleRevision,
          accessRevision: winner.accessRevision,
          ...(forgeRouting === undefined ? {} : { slot: winner.slot }),
        },
      },
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!row) throw new Error("Remote receipt was not recorded");
  return { claimed: await claimReceipt(tx, row, now) };
}

async function admitDirect(
  tx: Tx,
  claim: Claim,
  consumer: RemoteHookConsumer,
  at?: Date,
): Promise<RemoteHookAdmissionOutcome> {
  const claimedInput = remoteHookRetryEnvelopeSchema.parse(claim.receipt.remoteRetry);

  if (!(await lockLiveRemoteCoverage(tx, claimedInput.target.accountId))) return "in_progress";
  const owner = await lockRemoteOwner(tx, claimedInput.target);
  if (!owner || owner.projectDeleting) return "in_progress";
  const now = await receiptClock(tx, at);
  const row = await lockClaim(tx, claim, at);
  if (!row) return "in_progress";
  // A destination can retire its routes while this worker waits on coverage.
  const input = remoteHookRetryEnvelopeSchema.parse(row.remoteRetry);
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
  return outcome;
}

async function runDirect(
  db: AppDb,
  claim: Claim,
  consumer: RemoteHookConsumer,
  at?: Date,
): Promise<RemoteHookAdmissionOutcome> {
  const claimedInput = remoteHookRetryEnvelopeSchema.parse(claim.receipt.remoteRetry);
  try {
    return await db.transaction((tx) => admitDirect(tx, claim, consumer, at));
  } catch (error) {
    await db.transaction(async (tx) => {
      if (!(await lockLiveRemoteCoverage(tx, claimedInput.target.accountId))) return;
      const owner = await lockRemoteOwner(tx, claimedInput.target);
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
  const admission = await db.transaction((tx) =>
    claimDirect(tx, input, false, undefined, undefined, consumer.firstBind, consumer.signedStages),
  );
  return "claimed" in admission ? runDirect(db, admission.claimed, consumer) : admission.outcome;
}

export async function recoverRemoteHookDeliveries(
  db: AppDb,
  consumer: RemoteHookConsumer,
  options: { limit?: number; now?: Date } = {},
) {
  const now = await receiptClock(db, options.now);
  const predicate = and(
    ownedReceipt,
    ne(receipts.status, "done"),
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
      try {
        const input = remoteHookRetryEnvelopeSchema.parse(row.remoteRetry);
        if (input.source.kind !== "direct") throw Error("Invalid direct receipt");
        let outcome: Error | "done" | undefined;
        await recoverRow(db, async (tx) => {
          const admission = await claimDirect(tx, input, true, options.now, row.id);
          if (!("claimed" in admission)) return;
          try {
            // Coverage belongs to the exact savepoint handle passed to the consumer.
            await tx.transaction((child) =>
              admitDirect(child, admission.claimed, consumer, options.now),
            );
            outcome = "done";
          } catch (error) {
            if (busy(error)) throw error;
            await fail(tx, admission.claimed, options.now);
            outcome = asError(error);
          }
        });
        if (outcome) retried++;
        if (outcome && outcome !== "done") {
          failed++;
          recordReplayFailure(outcome);
        }
      } catch (error) {
        recordReplayFailure(asError(error));
        // Retry metadata, not request payload or exception text, is the durable diagnostic.
        failed++;
      }
    }
  }
  return { retried, failed };
}

/** @public Retain direct receipts through recovery and terminal retention. */
export async function expireRemoteHookDeliveries(
  db: AppDb,
  options: { limit?: number; now?: Date } = {},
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
          eq(receipts.status, "done"),
          isNull(receipts.claimToken),
          isNull(receipts.recoveryClaimToken),
          sql`${receipts.completedAt} <= ${cutoff}`,
          // A timestamp-free legacy tag has no message identity outside its receipt.
          sql`not exists (
            select from integration_inbox i
            where webhook_deliveries.scope='remote'
              and remote_retry#>>'{target,provider}'='gitlab'
              and remote_retry->>'signedGitlabMessage' is null
              and i.connection_key=${FORGE_STAGED_FACT_CONNECTION_KEY}
              and i.event_type='gitlab.tag.state' and i.payload->>'providerTime' is null
              and i.access_target#>'{frozen,target}'=remote_retry->'target'
              and i.access_target#>>'{frozen,source,installedGeneration}'=remote_retry#>>'{source,installedGeneration}'
              and 'refs/tags/' || (i.payload->>'tag')=remote_retry#>>'{payload,ref}'
              and i.payload->>'headSha'=lower(remote_retry#>>'{payload,checkout_sha}')
          )`,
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
  if (!(await lockRemoteOwner(tx, ref))) return false;
  const [direct] = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.scope, "remote"),
        eq(receipts.remoteId, ref.remoteId),
        eq(receipts.projectId, ref.projectId),
        ne(receipts.status, "done"),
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
        ne(receipts.status, "done"),
        ne(receipts.projectId, projectId),
        sql`${receipts.remoteRetry}#>>'{target,accountId}'=${accountId} and ${routedToProject(sql`${receipts.remoteRetry}`)}`,
      ),
    )
    .orderBy(receipts.id)
    .for("update", { noWait: true });
  for (const row of direct) {
    if (!row.remoteRetry?.forgeRouting) continue;
    const forgeRouting = trim(row.remoteRetry.forgeRouting);
    if (forgeRouting)
      await tx
        .update(receipts)
        .set({ remoteRetry: { ...row.remoteRetry, forgeRouting } })
        .where(eq(receipts.id, row.id));
  }
}

/** Call with account deletion authority already held, before the owning project cascades. */
export async function cancelForDeletion(tx: Tx, ref: RemoteRef) {
  const owner = await lockRemoteOwner(tx, ref);
  if (!owner) return;
  const [account] = await tx
    .select({ deletion: accounts.deletionStartedAt })
    .from(accounts)
    .where(eq(accounts.id, ref.accountId));
  if (!owner.projectDeleting && !account?.deletion)
    throw new Error("Remote delivery cancellation requires deletion authority");
  const now = await receiptClock(tx);
  // Admission and replay both hold the same remote row. Clearing the claim changes
  // its authority before any old owner can run or re-enqueue a failed admission.
  const direct = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.scope, "remote"),
        eq(receipts.projectId, ref.projectId),
        eq(receipts.remoteId, ref.remoteId),
        ne(receipts.status, "done"),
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
