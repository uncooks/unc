import { resealRuntimeNotHeldSql } from "@/server/runtime/repository-reach";
import { and, asc, count, eq, gt, sql } from "drizzle-orm";
import { decodeBase64Url, sealedEnvelopeSchema, type SealedEnvelope } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import { accountKeys, secrets } from "@/server/db/schema";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import { authorityForRuntime, readyRuntimeSessions } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  REWRAP_BATCH_CT_BUDGET,
  rewrapAccountSecretsResultSchema,
} from "@/server/runtime/protocol";
import {
  claimDueRows,
  defineDueClaim,
  completeDueRow,
  releaseDueRow,
  renewDueRowLease,
  type DueWorkJob,
  type DueWorkOutcome,
} from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { accountScopedConnectedRuntimes } from "./runtime-pinning";

export const accountKeyResealColumns = {
  table: accountKeys,
  idColumn: accountKeys.id,
  dueColumn: accountKeys.resealDueAt,
  claimTokenColumn: accountKeys.resealClaimToken,
  claimUntilColumn: accountKeys.resealClaimUntil,
  rowLock: "update" as const,
  retryAttemptsColumn: accountKeys.resealRetryAttempts,
  retryNotBeforeColumn: accountKeys.resealRetryNotBefore,
  retryLastErrorColumn: accountKeys.resealLastError,
  retryBaseMs: 5000,
  retryCapMs: 300_000,
};
type ResealClaim = typeof accountKeys.$inferSelect;
interface Snapshot {
  id: string;
  ciphertext: string;
  envelope: SealedEnvelope;
}

function packBatches(items: Snapshot[]): Snapshot[][] {
  const batches: Snapshot[][] = [];
  let batch: Snapshot[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = decodeBase64Url(item.envelope.ct).length;
    if (batch.length && (batch.length === 64 || bytes + size > REWRAP_BATCH_CT_BUDGET)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function selectRuntime(db: AppDb, accountId: string) {
  for (const runtime of await accountScopedConnectedRuntimes(db, accountId)) {
    const ready = readyRuntimeSessions().find(
      (session) =>
        session.runtimeId === runtime.id &&
        session.connectionId === runtime.activeConnectionId &&
        session.activeConnectionSeq === runtime.activeConnectionSeq,
    );
    const authority = ready ? authorityForRuntime(runtime.id) : null;
    if (authority) return { runtimeId: runtime.id, authority };
  }
  return null;
}

async function runReseal(db: AppDb, claim: ResealClaim): Promise<DueWorkOutcome> {
  const token = claim.resealClaimToken;
  if (!token) return { next: null };
  const [owner] = await db.select().from(accountKeys).where(eq(accountKeys.id, claim.id));
  if (owner?.status !== "retiring" || owner.retireRequestedAt || owner.resealClaimToken !== token)
    return { next: null };
  const rows = await db
    .select()
    .from(secrets)
    .where(and(eq(secrets.accountId, claim.accountId), eq(secrets.kid, claim.id)))
    .orderBy(asc(secrets.id));
  if (!rows.length) return { next: null };
  const [target] = await db
    .select()
    .from(accountKeys)
    .where(and(eq(accountKeys.accountId, claim.accountId), eq(accountKeys.status, "active")));
  if (!target) return { retryable: "target_unavailable" };

  const items: Snapshot[] = [];
  let failures = 0;
  for (const row of rows) {
    const [enc, ct, extra] = row.ciphertext.split(".");
    const parsed = sealedEnvelopeSchema.safeParse({
      v: 2,
      kid: row.kid,
      enc,
      ct,
      bind: { purpose: row.bindPurpose, target: row.bindTarget, label: row.bindLabel },
    });
    if (!parsed.success || extra !== undefined) {
      failures++;
      continue;
    }
    items.push({ id: row.id, ciphertext: row.ciphertext, envelope: parsed.data });
  }
  const selected = items.length ? await selectRuntime(db, claim.accountId) : null;
  if (items.length && !selected) return { retryable: "no_runtime_available" };
  for (const batch of packBatches(items)) {
    if (!selected || !(await renewDueRowLease(db, accountKeyResealColumns, claim.id, token)))
      return { next: null };
    let result;
    try {
      const ack = await sendRuntimeCommand(
        selected.runtimeId,
        {
          type: "RewrapAccountSecrets",
          accountId: claim.accountId,
          targetKid: target.id,
          secrets: batch.map(({ id, envelope }) => ({ id, envelope })),
        },
        45_000,
        selected.authority,
      );
      result = rewrapAccountSecretsResultSchema.parse(ack.result);
    } catch {
      return { retryable: "rewrap_command_failed" };
    }
    const snapshots = new Map(batch.map((item) => [item.id, item]));
    const seen = new Set<string>();
    for (const item of [...result.secrets, ...result.failures]) {
      if (seen.has(item.id) || !snapshots.has(item.id)) return { retryable: "invalid_rewrap_ack" };
      seen.add(item.id);
    }
    for (const item of result.secrets) {
      const source = snapshots.get(item.id);
      if (
        !source ||
        item.envelope.kid !== target.id ||
        item.envelope.bind.purpose !== source.envelope.bind.purpose ||
        item.envelope.bind.target !== source.envelope.bind.target ||
        item.envelope.bind.label !== source.envelope.bind.label
      )
        return { retryable: "invalid_rewrap_ack" };
    }
    const settled = await db.transaction(async (tx) => {
      await lockAccountKeyGenerations(tx, claim.accountId, "update");
      const keys = await tx
        .select()
        .from(accountKeys)
        .where(eq(accountKeys.accountId, claim.accountId));
      const key = keys.find((row) => row.id === claim.id);
      const now = await dueWorkTime(tx);
      if (
        key?.status !== "retiring" ||
        key.retireRequestedAt ||
        key.resealClaimToken !== token ||
        !key.resealClaimUntil ||
        key.resealClaimUntil <= now
      )
        return "obsolete" as const;
      if (!keys.some((row) => row.id === target.id && row.status === "active"))
        return "target_changed" as const;
      for (const item of result.secrets) {
        const source = snapshots.get(item.id);
        if (!source) continue;
        await tx
          .update(secrets)
          .set({ kid: target.id, ciphertext: `${item.envelope.enc}.${item.envelope.ct}` })
          .where(
            and(
              eq(secrets.id, item.id),
              eq(secrets.accountId, claim.accountId),
              eq(secrets.kid, claim.id),
              eq(secrets.ciphertext, source.ciphertext),
            ),
          );
      }
      return "settled" as const;
    });
    if (settled === "obsolete") return { next: null };
    if (settled === "target_changed") return { retryable: "target_unavailable" };
    failures += result.failures.length;
  }
  const [remaining] = await db
    .select({ count: count() })
    .from(secrets)
    .where(and(eq(secrets.accountId, claim.accountId), eq(secrets.kid, claim.id)));
  return remaining?.count
    ? { retryable: `old_secrets_remaining:${String(remaining.count)} failures:${String(failures)}` }
    : { next: null };
}

/** Ciphertext-only convergence; leases and producer deadlines share the generic protocol. */
export function createAccountKeyResealJob(db: AppDb): DueWorkJob<ResealClaim> {
  const claim = defineDueClaim({
    ...accountKeyResealColumns,
    directRangeClaim: true,
    name: "account-key-reseal",
    extraPredicate: (now) =>
      sql`${accountKeys.status} = 'retiring' AND ${accountKeys.retireRequestedAt} IS NULL AND ${resealRuntimeNotHeldSql(now)}`,
  });
  return {
    planCases: () => claim.planCases(),
    name: "account-key-reseal",
    pollMs: 5000,
    concurrency: 2,
    claim: (database, options, signal) => claimDueRows(database, claim, { ...options, signal }),
    release: (row) => releaseDueRow(accountKeyResealColumns, row.id, row.resealClaimToken),
    run: (claim) => runReseal(db, claim),
    complete: async (claim, outcome) => {
      if (!claim.resealClaimToken) return;
      const token = claim.resealClaimToken;
      await db.transaction(async (tx) => {
        const now = await dueWorkTime(tx);
        const [current] = await tx
          .select()
          .from(accountKeys)
          .where(
            and(
              eq(accountKeys.id, claim.id),
              eq(accountKeys.resealClaimToken, token),
              gt(accountKeys.resealClaimUntil, now),
            ),
          )
          .for("update");
        if (!current) return;
        await completeDueRow(tx, {
          ...accountKeyResealColumns,
          id: claim.id,
          token,
          outcome:
            current.status === "retiring" && !current.retireRequestedAt ? outcome : { next: null },
        });
      });
    },
  };
}
