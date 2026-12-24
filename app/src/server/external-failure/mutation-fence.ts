import { restarting, boundWait, throwIfForgeBatchAborted } from "@/server/git/forge-recovery";
import { sql } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { withDbRetry } from "@/server/db/retry";
import { hasLimitedLockWaits } from "@/server/runtime/authority-gate";
import { ExternalCauseBusyError } from "./mutation-busy";

/** Account-wide serialization matches coalesce(account_id, ''), including absent keys/savepoints. */
export async function tryLockExternalCauseMutation(
  tx: AppDbOrTx,
  accountId: string | null,
): Promise<boolean> {
  const result = await tx.execute<{ acquired: boolean }>(sql`SELECT
    pg_try_advisory_xact_lock(hashtextextended(${JSON.stringify(accountId ?? "")}, 1163412307)) AS acquired`);
  return result.rows[0]?.acquired === true;
}

export async function lockExternalCauseMutation(
  tx: AppDbOrTx,
  accountId: string | null,
): Promise<void> {
  if (!(await tryLockExternalCauseMutation(tx, accountId))) throw new ExternalCauseBusyError();
}

/** Prelock every domain before row locks; order actual lock identities, including hash collisions. */
async function waitForDomains(tx: AppDbOrTx, domains: readonly (string | null)[]): Promise<void> {
  if (!domains.length) return;
  const result = await tx.execute<{ id: string }>(sql`SELECT DISTINCT
    hashtextextended(domain, 1163412307)::text AS id FROM (VALUES ${sql.join(
      [...new Set(domains)].map((domain) => sql`(${JSON.stringify(domain ?? "")}::text)`),
      sql`, `,
    )}) AS domains(domain)`);
  const ids = result.rows.map((row) => BigInt(row.id)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const id of ids) await tx.execute(sql`SELECT pg_advisory_xact_lock(${String(id)}::bigint)`);
}

/** DB-only retry: inherited handles propagate; recovery never encloses provider I/O. */
export async function externalMutationTransaction<T>(
  db: AppDbOrTx,
  run: (tx: AppDbOrTx, prelockedDomains?: ReadonlySet<string | null>) => Promise<T>,
  recoverDomains?: (tx: AppDbOrTx) => Promise<readonly (string | null)[]>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  if (restarting()) {
    if ("$client" in db) throwIfForgeBatchAborted();
    return db.transaction(async (tx) => {
      await boundWait(tx);
      return run(tx);
    });
  }
  if (!("$client" in db)) return db.transaction(run);
  // An owner that limits its lock waits repeats this whole operation itself.
  const retry = hasLimitedLockWaits(db) ? { maxRetries: 0 } : {};
  try {
    return await withDbRetry(() => {
      signal?.throwIfAborted();
      return db.transaction(run);
    }, retry);
  } catch (error) {
    if (!(error instanceof ExternalCauseBusyError) || !recoverDomains) throw error;
  }
  // This root holds no row locks while waiting. All owner-bearing gate acquisition is nonwaiting.
  for (;;) {
    signal?.throwIfAborted();
    try {
      const result = await db.transaction(async (tx) => {
        const domains = await recoverDomains(tx);
        await waitForDomains(tx, domains);
        const held = new Set(domains);
        if ((await recoverDomains(tx)).some((domain) => !held.has(domain)))
          return { retry: true } as const;
        return { retry: false, value: await run(tx, held) } as const;
      });
      if (!result.retry) return result.value;
    } catch (error) {
      if (!(error instanceof ExternalCauseBusyError)) throw error;
    }
  }
}
