import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import type { DueWorkJob } from "@/server/scheduler/due-work";
import { currentBinding, lockCurrentBinding } from "./github-app/installation-binding";
import {
  liveRecoveryBinding,
  forgeDueObservationSql,
  forgeDueSuppressedSql,
} from "./forge-due-sql";
import { forgeDueAdmission, gateForgeDueDemand } from "./forge-retry";
import {
  recordExternalFailure,
  externalFailureReport,
  externalRetryDecision,
  clearExternalFailureCause,
  type ExternalFailureReport,
  type ExternalAdmission,
} from "@/server/external-failure";
import { ingestProjectWebhook } from "./webhook-ingest";
import { isJsonObject } from "@/lib/json-value";
import { accounts, accountIntegrations, projects, webhookDeliveries } from "@/server/db/schema";
import { randomUUID } from "node:crypto";
import { dbNow } from "@/server/db/sql-clock";
import { type SQL, getColumns, sql, and, asc, eq, inArray, isNull, lt, lte, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { WebhookDeliveryScope } from "@/server/db/json-types";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { legacyWebhookDeliverySql, retryColumns } from "./webhook-deliveries";
import { createAppHookRedeliverer } from "./github-app/hook-redelivery";
import { GITHUB_APP_ROUTED_EVENTS } from "./github-app/project-fanout";

export const WEBHOOK_RECOVERY_BATCH = 20;
export const WEBHOOK_RECOVERY_CLAIM_MS = 2 * 60_000;

export interface WebhookRecoveryRow {
  id: string;
  scope: WebhookDeliveryScope;
  installationId: string | null;
  projectId: string | null;
  deliveryId: string;
  event: string;
  createdAt: Date;
  retryAttempts: number;
  retryFirstFailedAt: Date | null;
  recoveryClaimToken: string;
}

/** `requested`: the forge accepted a redelivery. `unmatched`: not found in its delivery log. */
export type RedeliveryResult =
  | "requested"
  | "unmatched"
  | "error"
  | {
      result: "requested" | "unmatched" | "error";
      external?: ExternalFailureReport;
      externalSuccesses?: ExternalAdmission[];
    };

export type WebhookRedeliverer = (
  rows: readonly WebhookRecoveryRow[],
  context: { now: Date },
) => Promise<ReadonlyMap<string, RedeliveryResult>>;

const redeliverers = new Map<WebhookDeliveryScope, WebhookRedeliverer>();
const redeliveryEvents = new Map<WebhookDeliveryScope, readonly string[]>();

/** Rows of a scope without a redeliverer are never claimed and stay due. */
export function registerWebhookRedeliverer(
  scope: WebhookDeliveryScope,
  redeliver: WebhookRedeliverer,
  options: { events?: readonly string[] } = {},
): () => void {
  if (redeliverers.has(scope)) throw new Error(`Duplicate webhook redeliverer: ${scope}`);
  redeliverers.set(scope, redeliver);
  if (options.events) redeliveryEvents.set(scope, [...options.events]);
  return () => {
    if (redeliverers.get(scope) === redeliver) {
      redeliverers.delete(scope);
      redeliveryEvents.delete(scope);
    }
  };
}

/**
 * Drops every registered redeliverer. `createWebhookDeliveryRecoveryJob`
 * registers the production ones for the life of the module, so a test process
 * that reuses this module across spec files clears them between files.
 */
export function resetWebhookRedeliverersForTests(): void {
  redeliverers.clear();
  redeliveryEvents.clear();
}

export interface WebhookRecoveryBatch {
  scope: WebhookDeliveryScope;
  rows: WebhookRecoveryRow[];
  now: Date;
}

function webhookRecoveryFreeSql(now: Date | SQL) {
  return or(
    isNull(webhookDeliveries.recoveryClaimUntil),
    lt(webhookDeliveries.recoveryClaimUntil, now),
  );
}

/**
 * Expires abandoned webhook claims into `failed` (`lease_expired`, one recorded
 * failure), then claims due failed rows of registered scopes under a 2 min
 * recovery token. Returns one batch per scope.
 */
function expiredWebhookLeaseCandidatesQuery(
  db: AppDbOrTx,
  now: Date | SQL,
  limit: number,
  lock = true,
) {
  const query = db
    .select({
      id: webhookDeliveries.id,
      scope: webhookDeliveries.scope,
      deliveryId: webhookDeliveries.deliveryId,
      retryAttempts: webhookDeliveries.retryAttempts,
      retryFirstFailedAt: webhookDeliveries.retryFirstFailedAt,
    })
    .from(webhookDeliveries)
    .where(
      and(
        sql`${webhookDeliveries.status} = 'claimed'`,
        legacyWebhookDeliverySql(),
        liveRecoveryBinding(),
        lt(webhookDeliveries.leaseUntil, now),
        webhookRecoveryFreeSql(now),
      ),
    )
    .orderBy(asc(webhookDeliveries.leaseUntil))
    .limit(limit);
  return lock ? query.for("update", { skipLocked: true }) : query;
}

function failedWebhookRecoveryCandidatesQuery(
  db: AppDbOrTx,
  now: Date | SQL,
  limit: number,
  scopes: WebhookDeliveryScope[],
  lock = true,
) {
  const query = db
    .select({
      ...getColumns(webhookDeliveries),
      externalObservation: forgeDueObservationSql(
        "webhook_deliveries",
        sql`${webhookDeliveries.id}`,
        true,
      ),
      externalSuppressed: forgeDueSuppressedSql(
        "webhook_deliveries",
        sql`${webhookDeliveries.id}`,
        now,
        true,
      ),
    })
    .from(webhookDeliveries)
    .where(
      and(
        sql`${webhookDeliveries.status} = 'failed'`,
        legacyWebhookDeliverySql(),
        liveRecoveryBinding(),
        isNull(webhookDeliveries.retryGaveUpAt),
        lte(webhookDeliveries.nextAttemptAt, now),
        or(
          ...scopes.map((scope) => {
            const events = redeliveryEvents.get(scope);
            return and(
              eq(webhookDeliveries.scope, scope),
              events ? inArray(webhookDeliveries.event, [...events]) : undefined,
            );
          }),
        ),
        webhookRecoveryFreeSql(now),
      ),
    )
    .orderBy(asc(webhookDeliveries.nextAttemptAt), asc(webhookDeliveries.id))
    .limit(limit);
  return lock ? query.for("update", { skipLocked: true }) : query;
}

function webhookRecoveryProbeSql(db: AppDbOrTx, now?: Date) {
  const at = now ?? dbNow();
  const scopes = [...redeliverers.keys()];
  const expired = expiredWebhookLeaseCandidatesQuery(db, at, 1, false);
  return sql`SELECT 1 WHERE EXISTS (${expired}) ${scopes.length ? sql`OR EXISTS (${failedWebhookRecoveryCandidatesQuery(db, at, 1, scopes, false)})` : sql``}`;
}

// Ingress locks the owner before the receipt. Recovery already has the receipts,
// so skip busy owners and recheck their proofs in a fresh snapshot after locking.
async function lockRecoveryBindings<T extends Pick<WebhookRecoveryRow, "id" | "scope">>(
  tx: AppDbOrTx,
  candidates: T[],
) {
  const ids = candidates.filter((row) => row.scope === "installation").map((row) => row.id);
  if (!ids.length) return candidates;
  const owners = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        isNull(accounts.deletionStartedAt),
        inArray(
          accounts.id,
          tx
            .select({ id: accountIntegrations.accountId })
            .from(accountIntegrations)
            .innerJoin(
              webhookDeliveries,
              eq(accountIntegrations.externalId, webhookDeliveries.installationId),
            )
            .where(
              and(
                inArray(webhookDeliveries.id, ids),
                eq(accountIntegrations.provider, "github_app"),
              ),
            ),
        ),
      ),
    )
    .orderBy(accounts.id)
    .for("share", { skipLocked: true });
  if (!owners.length) return candidates.filter((c) => c.scope !== "installation");
  const locked = await tx
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.externalId, webhookDeliveries.installationId),
    )
    .innerJoin(accounts, eq(accounts.id, accountIntegrations.accountId))
    .where(
      and(
        inArray(webhookDeliveries.id, ids),
        inArray(
          accounts.id,
          owners.map((o) => o.id),
        ),
        eq(accountIntegrations.provider, "github_app"),
        isNull(accounts.deletionStartedAt),
      ),
    )
    .for("key share", { of: accountIntegrations, skipLocked: true });
  const current = await tx
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(
      and(
        inArray(
          webhookDeliveries.id,
          locked.map((row) => row.id),
        ),
        liveRecoveryBinding(),
      ),
    );
  const live = new Set(current.map((row) => row.id));
  return candidates.filter((row) => row.scope !== "installation" || live.has(row.id));
}

export async function claimWebhookRecoveries(
  db: AppDb,
  options: { limit?: number; now?: Date } = {},
): Promise<WebhookRecoveryBatch[]> {
  if (
    idleClaimProbe(db) &&
    !(await db.execute(webhookRecoveryProbeSql(db, options.now))).rows.length
  )
    return [];

  return db.transaction(async (tx) => {
    const now = await dueWorkTime(tx, options.now);
    const limit = options.limit ?? WEBHOOK_RECOVERY_BATCH;
    const expired = await expiredWebhookLeaseCandidatesQuery(tx, now, limit);
    for (const row of await lockRecoveryBindings(tx, expired)) {
      await tx
        .update(webhookDeliveries)
        .set({
          status: "failed",
          lastError: "lease_expired",
          claimToken: null,
          leaseUntil: null,
          ...retryColumns(row, "lease_expired", now),
          updatedAt: now,
        })
        .where(eq(webhookDeliveries.id, row.id));
    }
    const scopes = [...redeliverers.keys()];
    if (scopes.length === 0) return [];
    const due = await failedWebhookRecoveryCandidatesQuery(tx, now, limit, scopes);
    const batches = new Map<WebhookDeliveryScope, WebhookRecoveryRow[]>();
    const until = new Date(now.getTime() + WEBHOOK_RECOVERY_CLAIM_MS);
    for (const row of await lockRecoveryBindings(tx, due)) {
      if (row.scope === "installation") {
        if (row.externalObservation)
          await gateForgeDueDemand(tx, "webhook_deliveries", row.id, undefined, true, now);
        if (row.externalSuppressed) continue;
      }
      // Receipt and lease failures retain their own deadline without charging provider causes.
      if (
        row.retryFirstFailedAt &&
        now.getTime() >= row.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS
      ) {
        await tx
          .update(webhookDeliveries)
          .set({
            ...retryColumns(row, "retry_exhausted_24h", now),
            recoveryClaimToken: null,
            recoveryClaimUntil: null,
            updatedAt: now,
          })
          .where(eq(webhookDeliveries.id, row.id));
        continue;
      }
      const token = randomUUID();
      await tx
        .update(webhookDeliveries)
        .set({ recoveryClaimToken: token, recoveryClaimUntil: until })
        .where(eq(webhookDeliveries.id, row.id));
      const list = batches.get(row.scope) ?? [];
      list.push({
        id: row.id,
        scope: row.scope,
        installationId: row.installationId,
        projectId: row.projectId,
        deliveryId: row.deliveryId,
        event: row.event,
        createdAt: row.createdAt,
        retryAttempts: row.retryAttempts,
        retryFirstFailedAt: row.retryFirstFailedAt,
        recoveryClaimToken: token,
      });
      batches.set(row.scope, list);
    }
    return [...batches].map(([scope, rows]) => ({ scope, rows, now }));
  });
}

/**
 * Asks the scope's redeliverer for every row, then schedules each row's next
 * attempt. Each write is fenced by the row's recovery token and `failed`
 * status, so a webhook takeover in between wins.
 */
export async function runWebhookRecoveryBatch(
  db: AppDb,
  batch: WebhookRecoveryBatch,
): Promise<{ requested: number; unmatched: number; errors: number }> {
  const redeliver = redeliverers.get(batch.scope);
  let results: ReadonlyMap<string, RedeliveryResult> = new Map();
  if (redeliver) {
    try {
      results = await redeliver(batch.rows, { now: batch.now });
    } catch (error) {
      if (batch.scope === "installation") {
        const failures = new Map<string, RedeliveryResult>();
        for (const row of batch.rows) {
          const gate = await forgeDueAdmission(db, "webhook_deliveries", row.id, batch.now);
          failures.set(row.id, {
            result: "error",
            ...(gate && error instanceof Error
              ? { external: externalFailureReport(gate, error) }
              : {}),
          });
        }
        results = failures;
      }
      console.warn("[webhook] redelivery failed", {
        scope: batch.scope,
        error: error instanceof Error ? error.name : "error",
      });
    }
  }
  const counts = { requested: 0, unmatched: 0, errors: 0 };
  for (const row of batch.rows) {
    const report = results.get(row.id) ?? "error";
    const result = typeof report === "string" ? report : report.result;
    if (result === "requested") counts.requested += 1;
    else if (result === "unmatched") counts.unmatched += 1;
    else counts.errors += 1;
    const settledAt = batch.now;
    await db.transaction(async (tx) => {
      if (row.scope === "installation") {
        if (!row.installationId) return;
        const binding = await currentBinding(tx, row.installationId);
        if (!binding || !(await lockCurrentBinding(tx, row.installationId, binding, "receipt")))
          return;
      }
      const [current] = await tx
        .select()
        .from(webhookDeliveries)
        .where(
          and(
            eq(webhookDeliveries.id, row.id),
            eq(webhookDeliveries.status, "failed"),
            eq(webhookDeliveries.recoveryClaimToken, row.recoveryClaimToken),
            liveRecoveryBinding(),
          ),
        )
        .for("update");
      if (!current) return;
      if (
        row.scope === "installation" &&
        !(
          await tx.execute(
            sql`select 1 where clock_timestamp()<${current.recoveryClaimUntil}::timestamptz`,
          )
        ).rows.length
      )
        return;
      const external = typeof report === "string" ? undefined : report.external;
      const cause = external
        ? await recordExternalFailure(tx, external, {
            now: settledAt,
            // The row clock may hold a runtime wait; only the admission clock attributes the cause.
            firstFailedAt: external.admission.firstFailedAt,
            owner: { workKind: "webhook_deliveries", workId: row.id, projectId: row.projectId },
          })
        : null;
      if (typeof report !== "string")
        for (const success of report.externalSuccesses ?? [])
          if (success.observedFailure) await clearExternalFailureCause(tx, success, settledAt);
      const decision = external
        ? externalRetryDecision(
            { attempts: current.retryAttempts, firstFailedAt: current.retryFirstFailedAt },
            external,
            cause,
            settledAt,
          )
        : null;
      await tx
        .update(webhookDeliveries)
        .set({
          ...(decision
            ? {
                retryAttempts: decision.attempts,
                retryFirstFailedAt: decision.firstFailedAt,
                nextAttemptAt: decision.notBefore,
                retryGaveUpAt: decision.gaveUpAt,
              }
            : retryColumns(
                current,
                result === "requested" ? "redelivery_requested" : `redelivery_${result}`,
                settledAt,
              )),
          ...(result === "requested"
            ? { redeliveryRequestedAt: settledAt }
            : { lastError: cause?.blockedAt ? "external_cause_blocked" : `redelivery_${result}` }),
          recoveryClaimToken: null,
          recoveryClaimUntil: null,
          updatedAt: settledAt,
        })
        .where(
          and(
            eq(webhookDeliveries.id, row.id),
            eq(webhookDeliveries.recoveryClaimToken, row.recoveryClaimToken),
          ),
        );
    });
  }
  console.info("[webhook] recovery batch", { scope: batch.scope, ...counts });
  return counts;
}

/** Due-work job: poll 30 s, one batch at a time. */
export function createWebhookDeliveryRecoveryJob(db: AppDb): DueWorkJob<WebhookRecoveryBatch> {
  if (!redeliverers.has("project")) redeliverers.set("project", createProjectWebhookReplayer(db));
  if (!redeliverers.has("installation")) {
    registerWebhookRedeliverer("installation", createAppHookRedeliverer({ db }), {
      events: [...GITHUB_APP_ROUTED_EVENTS],
    });
  }
  return {
    planCases: () => [
      {
        key: "webhook-delivery-recovery:candidate",
        selectiveOn: ["lease_until", "next_attempt_at"],
        build: (db) => webhookRecoveryProbeSql(db, new Date()),
      },
      {
        key: "webhook-delivery-recovery:expired",
        selectiveOn: ["lease_until"],
        build: (db) => expiredWebhookLeaseCandidatesQuery(db, new Date(), 4).getSQL(),
      },
      {
        key: "webhook-delivery-recovery:project",
        selectiveOn: ["next_attempt_at"],
        build: (db) =>
          failedWebhookRecoveryCandidatesQuery(db, new Date(), 4, ["project"]).getSQL(),
      },
      {
        key: "webhook-delivery-recovery:installation",
        selectiveOn: ["next_attempt_at"],
        build: (db) =>
          failedWebhookRecoveryCandidatesQuery(db, new Date(), 4, ["installation"]).getSQL(),
      },
      {
        key: "webhook-delivery-recovery:registered",
        selectiveOn: ["next_attempt_at"],
        build: (db) =>
          failedWebhookRecoveryCandidatesQuery(db, new Date(), 4, [
            ...redeliverers.keys(),
          ]).getSQL(),
      },
    ],
    name: "webhook-delivery-recovery",
    pollMs: 30_000,
    concurrency: 1,
    claim: (connection: AppDb, options: { limit: number; now?: Date }) =>
      claimWebhookRecoveries(connection, {
        limit: Math.max(options.limit, WEBHOOK_RECOVERY_BATCH),
        now: options.now,
      }),
    run: async (batch: WebhookRecoveryBatch) => {
      await runWebhookRecoveryBatch(db, batch);
      return { next: null };
    },
    complete: async () => {
      /* Each row's settlement checks its recovery token. */
    },
  };
}

/** Replays the verified input under its original repository and coverage authority. */
export function createProjectWebhookReplayer(db: AppDb): WebhookRedeliverer {
  return async (rows) => {
    const results = new Map<string, RedeliveryResult>();

    for (const recovery of rows) {
      const [row] = await db
        .select()
        .from(webhookDeliveries)
        .where(
          and(
            eq(webhookDeliveries.id, recovery.id),
            eq(webhookDeliveries.status, "failed"),
            eq(webhookDeliveries.recoveryClaimToken, recovery.recoveryClaimToken),
          ),
        )
        .limit(1);
      if (
        !row?.projectId ||
        !row.retryRepoSnapshot ||
        !row.retryProvider ||
        !row.retryRoute ||
        !row.retryEvent ||
        !isJsonObject(row.retryPayload)
      ) {
        results.set(recovery.id, "unmatched");
        continue;
      }
      const [project] = await db
        .select({ accountId: projects.accountId })
        .from(projects)
        .where(eq(projects.id, row.projectId))
        .limit(1);
      if (!project) {
        results.set(recovery.id, "unmatched");
        continue;
      }
      try {
        await ingestProjectWebhook(db, {
          project: {
            ...row.retryRepoSnapshot,
            id: row.projectId,
            accountId: project.accountId,
            gitProvider: row.retryProvider,
          },
          route: row.retryRoute,
          fence: row.retryFence,
          event: row.retryEvent,
          payload: row.retryPayload,
          deliveryId: row.deliveryId,
          payloadHash: row.bodySha256,
        });
        results.set(recovery.id, "requested");
      } catch {
        results.set(recovery.id, "error");
      }
    }
    return results;
  };
}
