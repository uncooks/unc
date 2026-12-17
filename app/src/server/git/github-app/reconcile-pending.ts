import { forgeDueObservationSql } from "../forge-due-sql";
import { gateForgeDueDemand } from "@/server/git/forge-retry";
import { eq, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { githubAppInstallationReconciles as reconciles, MILLISECOND_NOW } from "@/server/db/schema";
import { mergeDueDemandSql } from "@/server/scheduler/due-work";
import { WEBHOOK_CLAIM_LEASE_MS } from "../webhook-claim-lease";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/**
 * A bump whose own delivery reconciles inline becomes due for the job after
 * this delay, so the job does not race the request. It equals the receipt
 * lease, which outlasts the 90 s sync budget.
 */
export const INLINE_RECONCILE_GRACE_MS = WEBHOOK_CLAIM_LEASE_MS;

export interface ReconcileState {
  generation: number;
  reconciledGeneration: number;
  reconcileSeq: number;
}

const now = MILLISECOND_NOW;

/**
 * Marks the installation pending: runs in the receipt claim transaction of
 * every signed delivery that names it, whatever the event header says.
 * Demand merges behind an active retry gate and stays off after a give-up.
 */
export async function bumpInstallationReconcile(
  tx: Tx,
  installationId: string,
  options: { inlineReconcile: boolean },
): Promise<void> {
  const demand = options.inlineReconcile
    ? sql`${now} + ${`${String(INLINE_RECONCILE_GRACE_MS)} milliseconds`}::interval`
    : now;
  const observation = await tx.execute<{ external: boolean }>(sql`
    INSERT INTO ${reconciles} (installation_id, generation, due_at, updated_at)
    VALUES (${installationId}, 1, ${demand}, ${now})
    ON CONFLICT (installation_id) DO UPDATE SET
      generation = ${reconciles.generation} + 1,
      due_at = ${mergeDueDemandSql(reconciles.dueAt, demand, reconciles.retryNotBefore, reconciles.retryGaveUpAt)},
      updated_at = ${now}
    RETURNING ${forgeDueObservationSql("github_app_installation_reconciles", reconciles.installationId, true)} AS external`);
  if (observation.rows[0]?.external)
    await gateForgeDueDemand(tx, "github_app_installation_reconciles", installationId);
}

/** Locks the reconcile row in a sync's write transaction; null when none exists yet. */
export async function lockInstallationReconcile(
  tx: Tx,
  installationId: string,
): Promise<ReconcileState | null> {
  const [row] = await tx
    .select({
      generation: reconciles.generation,
      reconciledGeneration: reconciles.reconciledGeneration,
      reconcileSeq: reconciles.reconcileSeq,
    })
    .from(reconciles)
    .where(eq(reconciles.installationId, installationId))
    .limit(1)
    .for("update");
  return row ?? null;
}

/**
 * Decide the transaction boundary without taking remote locks. Guard the lock
 * inside the lateral query: a join filter alone can run after FOR UPDATE.
 */
export async function lockReconcileUnlessCandidates(
  tx: Tx,
  installationId: string,
  candidates: SQL,
): Promise<ReconcileState | null | "settle"> {
  const {
    rows: [row],
  } = await tx.execute<{
    settle: boolean;
    generation: string | null;
    reconciled_generation: string;
    reconcile_seq: string;
  }>(sql`
    WITH probe AS MATERIALIZED (SELECT ${candidates} AS settle)
    SELECT probe.settle, r.generation, r.reconciled_generation, r.reconcile_seq
    FROM probe LEFT JOIN LATERAL (
      SELECT generation, reconciled_generation, reconcile_seq
      FROM ${reconciles}
      WHERE NOT probe.settle AND installation_id = ${installationId}
      FOR UPDATE
    ) r ON true
  `);
  if (!row) throw new Error("Missing observation probe");
  if (row.settle) return "settle";
  return row.generation === null
    ? null
    : {
        generation: Number(row.generation),
        reconciledGeneration: Number(row.reconciled_generation),
        reconcileSeq: Number(row.reconcile_seq),
      };
}

/**
 * A successful reconcile that started at `startGeneration`. Pending clears only
 * when no bump landed after the snapshot; otherwise the row stays due now. A
 * success ends any retry episode.
 */
export async function recordInstallationReconciled(
  tx: Tx,
  installationId: string,
  startGeneration: number,
): Promise<void> {
  const reached = sql`greatest(${reconciles.reconciledGeneration}, ${startGeneration})`;
  await tx
    .insert(reconciles)
    .values({
      installationId,
      generation: startGeneration,
      reconciledGeneration: startGeneration,
      reconcileSeq: 1,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: reconciles.installationId,
      set: {
        reconciledGeneration: reached,
        reconcileSeq: sql`${reconciles.reconcileSeq} + 1`,
        dueAt: sql`CASE WHEN ${reconciles.generation} > ${reached}
          THEN least(${reconciles.dueAt}, ${now}) ELSE NULL::timestamptz END`,
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        retryGaveUpAt: null,
        retryLastError: null,
        updatedAt: now,
      },
    });
}

/** After a failed reconcile: pending stays or becomes set, due now behind any retry gate. */
export async function keepInstallationReconcilePending(
  tx: Tx,
  installationId: string,
): Promise<void> {
  const observation = await tx.execute<{ external: boolean }>(sql`
    INSERT INTO ${reconciles} (installation_id, generation, due_at, updated_at)
    VALUES (${installationId}, 1, ${now}, ${now})
    ON CONFLICT (installation_id) DO UPDATE SET
      generation = greatest(${reconciles.generation}, ${reconciles.reconciledGeneration} + 1),
      due_at = ${mergeDueDemandSql(reconciles.dueAt, now, reconciles.retryNotBefore, reconciles.retryGaveUpAt)},
      updated_at = ${now}
    RETURNING ${forgeDueObservationSql("github_app_installation_reconciles", reconciles.installationId, true)} AS external`);
  if (observation.rows[0]?.external)
    await gateForgeDueDemand(tx, "github_app_installation_reconciles", installationId);
}

/** Caller holds the exact binding row or the installation absence lock. */
export async function retireInstallationDemand(tx: Tx, installationId: string) {
  await tx
    .update(reconciles)
    .set({
      reconciledGeneration: reconciles.generation,
      claimToken: null,
      claimUntil: null,
      dueAt: null,
      retryAttempts: 0,
      retryFirstFailedAt: null,
      retryNotBefore: null,
      retryGaveUpAt: null,
      retryLastError: null,
      updatedAt: now,
    })
    .where(eq(reconciles.installationId, installationId));
}

/** The account cascade removes integration ownership, not the installation-keyed work. */
export async function retireAccountInstallationDemand(tx: Tx, accountId: string) {
  const rows = await tx.execute<{ id: string }>(sql`select external_id id from account_integrations
    where account_id=${accountId} and provider='github_app' and external_id is not null
    order by external_id for update nowait`);
  for (const row of rows.rows) await retireInstallationDemand(tx, row.id);
}

/** Check the database clock after waiting for the owner, not the poll clock. */
export async function lockLiveInstallationClaim(
  tx: Tx,
  id: string,
  token: string,
  pending = false,
) {
  const [owner] = await tx
    .select({
      until: reconciles.claimUntil,
      token: reconciles.claimToken,
      generation: reconciles.generation,
      covered: reconciles.reconciledGeneration,
    })
    .from(reconciles)
    .where(eq(reconciles.installationId, id))
    .for("update");
  if (!owner?.until || owner.token !== token || (pending && owner.generation <= owner.covered))
    return null;
  return (await liveDeadline(tx, owner.until)) ? owner.until : null;
}

export async function liveDeadline(tx: Tx, deadline: Date) {
  const { rows } = await tx.execute(sql`select 1 where clock_timestamp()<${deadline}::timestamptz`);
  return rows.length > 0;
}
