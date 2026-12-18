import { liveRecoveryBinding } from "./forge-due-sql";
import { liveDeadline } from "./github-app/reconcile-pending";
import {
  currentBinding,
  lockCurrentBinding,
  lockIngressBinding,
  type InstallationBinding,
} from "./github-app/installation-binding";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { LegacyWebhookDeliveryScope, WebhookDeliveryScope } from "@/server/db/json-types";
import { MILLISECOND_NOW, webhookDeliveries } from "@/server/db/schema";
import { retryAfterFailure } from "@/server/retry-policy";
import { WEBHOOK_CLAIM_LEASE_MS } from "./webhook-lease";

export { WEBHOOK_CLAIM_LEASE_MS };

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/** Project delivery identities bind one event and body across retries. */
export class WebhookDeliveryConflictError extends Error {
  constructor() {
    super("Webhook delivery id conflicts with a different event or body");
    this.name = "WebhookDeliveryConflictError";
  }
}

export interface WebhookDeliveryKey {
  scope: LegacyWebhookDeliveryScope;
  installationId: string | null;
  projectId: string | null;
  deliveryId: string;
}

export interface IncomingWebhookDelivery extends WebhookDeliveryKey {
  bodySha256: string;
  /** From the forge's unsigned event header. */
  event: string;
  action: string | null;
}

export type WebhookClaim =
  | {
      kind: "claimed";
      receiptId: string;
      claimToken: string;
      /** `new`: first sight. `retry`: a failed or expired claim. */
      reason: "new" | "retry";
      binding?: InstallationBinding | null;
    }
  /** Already done. Project event/body conflicts throw before this outcome. */
  | { kind: "duplicate"; unverifiedBinding?: true }
  | { kind: "in_progress"; unverifiedBinding?: true };

export function allowsScalarDemand(claim: WebhookClaim) {
  return claim.kind === "claimed" || !claim.unverifiedBinding;
}

export interface ClaimWebhookOptions {
  /** Runs last for scalar outcomes with verified installation ownership. */
  inClaim?: (tx: Tx, claim: WebhookClaim) => Promise<void>;
}

/** Scalar workers must not claim or expire receipts owned by remote transport. */
export function legacyWebhookDeliverySql() {
  return sql`${webhookDeliveries.scope} <> 'remote'`;
}

function keyFilter(key: WebhookDeliveryKey) {
  const scoped =
    key.scope === "installation"
      ? sql`${webhookDeliveries.installationId} = ${key.installationId}`
      : key.scope === "project"
        ? sql`${webhookDeliveries.projectId} = ${key.projectId}`
        : sql`TRUE`;
  return and(
    eq(webhookDeliveries.scope, key.scope),
    eq(webhookDeliveries.deliveryId, key.deliveryId),
    scoped,
  );
}

/** Deletion denies admission, not recognition of an already committed delivery. */
export async function completedWebhookReplay(tx: Tx, incoming: IncomingWebhookDelivery) {
  const [stored] = await tx
    .select({ event: webhookDeliveries.event, bodySha256: webhookDeliveries.bodySha256 })
    .from(webhookDeliveries)
    .where(and(keyFilter(incoming), eq(webhookDeliveries.status, "done")));
  if (!stored) return false;
  if (stored.event !== incoming.event || stored.bodySha256 !== incoming.bodySha256)
    throw new WebhookDeliveryConflictError();
  return true;
}

function logMismatch(
  incoming: IncomingWebhookDelivery,
  stored: { event: string; bodySha256: string },
): void {
  console.warn("[webhook] webhook_receipt_mismatch", {
    deliveryId: incoming.deliveryId,
    scope: incoming.scope,
    scopeKey: incoming.installationId ?? incoming.projectId ?? "app",
    storedEvent: stored.event,
    incomingEvent: incoming.event,
    bodyDiffers: stored.bodySha256 !== incoming.bodySha256,
  });
}

/**
 * Phase 1. Deduplicates by scope key + delivery id only: a done receipt
 * suppresses matching later requests with that id, and a live claim answers
 * `in_progress`. Project receipts reject event or body conflicts. Installation
 * receipts log conflicts. Only the original binding can take over a failed
 * or expired installation claim or wake reconciliation through `inClaim`.
 */
export async function claimWebhookDelivery(
  db: AppDb,
  incoming: IncomingWebhookDelivery,
  options: ClaimWebhookOptions = {},
): Promise<WebhookClaim> {
  return db.transaction(async (tx) => {
    const binding = incoming.installationId
      ? ((await lockIngressBinding(tx, incoming.installationId)) ?? null)
      : null;
    const claim = await claimInTransaction(tx, incoming, binding);
    if (allowsScalarDemand(claim)) await options.inClaim?.(tx, claim);
    return claim.kind === "claimed" && incoming.installationId ? { ...claim, binding } : claim;
  });
}

export async function claimInTransaction(
  tx: Tx,
  incoming: IncomingWebhookDelivery,
  binding: InstallationBinding | null,
  routed?: ReadonlySet<string>,
): Promise<WebhookClaim> {
  // Scalar installation receipts need only a per-delivery comparison proof,
  // not a GitHub payload or a recoverable account identifier. Null binds an
  // explicitly unbound admission and differs from missing historical evidence.
  const proof =
    incoming.scope === "installation"
      ? "installation:v1:" +
        hashTaskStatePayload([incoming.installationId, incoming.deliveryId, binding])
      : null;
  const claimToken = randomUUID();
  const lease = sql`${MILLISECOND_NOW} + ${`${String(WEBHOOK_CLAIM_LEASE_MS)} milliseconds`}::interval`;
  const id = ulid();
  const inserted = await tx
    .insert(webhookDeliveries)
    .values({
      id,
      scope: incoming.scope,
      installationId: incoming.installationId,
      projectId: incoming.projectId,
      deliveryId: incoming.deliveryId,
      bodySha256: incoming.bodySha256,
      event: incoming.event,
      action: incoming.action,
      retryPayload: proof,
      status: "claimed",
      claimToken,
      leaseUntil: lease,
    })
    .onConflictDoNothing()
    .returning();
  if (inserted.length > 0) return { kind: "claimed", receiptId: id, claimToken, reason: "new" };
  const [row] = await tx
    .select({
      id: webhookDeliveries.id,
      status: webhookDeliveries.status,
      bindingMatches: proof
        ? sql<boolean>`${webhookDeliveries.retryPayload}=to_jsonb(${proof}::text)`
        : sql<boolean>`true`,
      event: webhookDeliveries.event,
      bodySha256: webhookDeliveries.bodySha256,
      leaseLive: sql<boolean>`${webhookDeliveries.leaseUntil} > now()`,
    })
    .from(webhookDeliveries)
    .where(keyFilter(incoming))
    .limit(1)
    .for("update", routed ? { noWait: true } : undefined);
  if (!row) throw Error("Missing conflicting receipt");
  if (row.event !== incoming.event || row.bodySha256 !== incoming.bodySha256) {
    logMismatch(incoming, row);
    if (incoming.scope === "project" || routed?.has(row.event) || routed?.has(incoming.event))
      throw new WebhookDeliveryConflictError();
    if (incoming.scope === "installation")
      return { kind: row.status === "done" ? "duplicate" : "in_progress", unverifiedBinding: true };
  }
  if (!row.bindingMatches || (routed?.has(incoming.event) && row.status !== "done"))
    return { kind: row.status === "done" ? "duplicate" : "in_progress", unverifiedBinding: true };
  if (row.status === "claimed" && row.leaseLive) return { kind: "in_progress" };
  if (row.status === "done") return { kind: "duplicate" };
  await tx
    .update(webhookDeliveries)
    .set({
      status: "claimed",
      claimToken,
      leaseUntil: lease,
      bodySha256: incoming.bodySha256,
      event: incoming.event,
      action: incoming.action,
      completedAt: null,
      // The webhook wins over a recovery claim; the job's later write matches nothing.
      recoveryClaimToken: null,
      recoveryClaimUntil: null,
      updatedAt: MILLISECOND_NOW,
    })
    .where(eq(webhookDeliveries.id, row.id));
  return { kind: "claimed", receiptId: row.id, claimToken, reason: "retry" };
}

interface RecoveryClaim {
  id: string;
  scope: WebhookDeliveryScope;
  installationId: string | null;
  recoveryClaimToken: string;
}

/** Hold the original binding and failed claim through dispatch or settlement. */
export async function lockRecoveryReceipt(tx: Tx, row: RecoveryClaim) {
  if (row.scope === "installation") {
    if (!row.installationId) return;
    const binding = await currentBinding(tx, row.installationId);
    if (!binding || !(await lockCurrentBinding(tx, row.installationId, binding, "receipt"))) return;
  }
  const [current] = await tx
    .select()
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.id, row.id),
        eq(webhookDeliveries.scope, row.scope),
        row.installationId ? eq(webhookDeliveries.installationId, row.installationId) : undefined,
        eq(webhookDeliveries.status, "failed"),
        eq(webhookDeliveries.recoveryClaimToken, row.recoveryClaimToken),
        liveRecoveryBinding(),
      ),
    )
    .for("update");
  if (
    row.scope === "installation" &&
    (!current?.recoveryClaimUntil || !(await liveDeadline(tx, current.recoveryClaimUntil)))
  )
    return;
  return current;
}

/** Locks the receipt when this token still holds the claim. */
export async function lockWebhookClaim(
  tx: Tx,
  receiptId: string,
  claimToken: string,
  live = false,
): Promise<boolean> {
  const row = await lockClaimRow(tx, receiptId, claimToken);
  if (live && row)
    return (
      (await tx.execute(sql`select 1 where clock_timestamp()<${row.until}::timestamptz`)).rows
        .length > 0
    );
  return row !== undefined;
}

async function lockClaimRow(tx: Tx, receiptId: string, claimToken: string) {
  const [row] = await tx
    .select({ id: webhookDeliveries.id, until: webhookDeliveries.leaseUntil })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.id, receiptId),
        eq(webhookDeliveries.claimToken, claimToken),
        eq(webhookDeliveries.status, "claimed"),
        legacyWebhookDeliverySql(),
      ),
    )
    .limit(1)
    .for("update");
  return row;
}

/** Settlement clears the persisted deadline. */
export async function lockedWebhookDeadline(tx: Tx, id: string, token: string) {
  return (await lockClaimRow(tx, id, token))?.until ?? null;
}

/** Phase 2, inside the effect's transaction. */
export async function finishWebhookDelivery(
  tx: Tx,
  receiptId: string,
  claimToken: string,
): Promise<boolean> {
  const updated = await tx
    .update(webhookDeliveries)
    .set({
      status: "done",
      retryPayload: sql`case when ${webhookDeliveries.scope} = 'installation'
        and (${webhookDeliveries.retryPayload} #>> '{}') ~ '^installation:v1:[0-9a-f]{64}$'
        then ${webhookDeliveries.retryPayload} end`,
      retryEvent: null,
      retryRoute: null,
      retryProvider: null,
      retryRepoSnapshot: null,
      retryFence: null,
      completedAt: MILLISECOND_NOW,
      claimToken: null,
      leaseUntil: null,
      lastError: null,
      retryAttempts: 0,
      retryFirstFailedAt: null,
      nextAttemptAt: null,
      retryGaveUpAt: null,
      recoveryClaimToken: null,
      recoveryClaimUntil: null,
      updatedAt: MILLISECOND_NOW,
    })
    .where(
      and(
        eq(webhookDeliveries.id, receiptId),
        eq(webhookDeliveries.claimToken, claimToken),
        eq(webhookDeliveries.status, "claimed"),
        legacyWebhookDeliverySql(),
      ),
    )
    .returning({ id: webhookDeliveries.id });
  return updated.length > 0;
}

/** Marks the claimed receipt failed and schedules recovery with the shared retry policy. */
export async function failWebhookDelivery(
  tx: Tx,
  receiptId: string,
  claimToken: string,
  options: { code: string; now?: Date },
): Promise<boolean> {
  const [row] = await tx
    .select({
      retryAttempts: webhookDeliveries.retryAttempts,
      retryFirstFailedAt: webhookDeliveries.retryFirstFailedAt,
      deliveryId: webhookDeliveries.deliveryId,
    })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.id, receiptId),
        eq(webhookDeliveries.claimToken, claimToken),
        eq(webhookDeliveries.status, "claimed"),
        legacyWebhookDeliverySql(),
      ),
    )
    .limit(1)
    .for("update");
  if (!row) return false;
  await tx
    .update(webhookDeliveries)
    .set({
      status: "failed",
      lastError: options.code,
      claimToken: null,
      leaseUntil: null,
      ...retryColumns(row, options.code, options.now ?? new Date()),
      updatedAt: MILLISECOND_NOW,
    })
    .where(eq(webhookDeliveries.id, receiptId));
  return true;
}

/** The next retry columns after one more failure; logs the 24 h give-up. */
export function retryColumns(
  row: { retryAttempts: number; retryFirstFailedAt: Date | null; deliveryId: string },
  code: string,
  now: Date,
) {
  const decision = retryAfterFailure(
    { attempts: row.retryAttempts, firstFailedAt: row.retryFirstFailedAt },
    now,
  );
  if (decision.gaveUpAt) {
    console.warn("[webhook] retry_exhausted_24h", { deliveryId: row.deliveryId, code });
  }
  return {
    retryAttempts: decision.attempts,
    retryFirstFailedAt: decision.firstFailedAt,
    nextAttemptAt: decision.notBefore,
    retryGaveUpAt: decision.gaveUpAt,
  };
}

export async function failWebhookDeliveryStandalone(
  db: AppDb,
  receiptId: string,
  claimToken: string,
  code: string,
): Promise<boolean> {
  return db.transaction((tx) => failWebhookDelivery(tx, receiptId, claimToken, { code }));
}
