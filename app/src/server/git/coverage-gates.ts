import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import type { Tx } from "@/server/task-state/tx";

// A row lock cannot exclude a new candidate or a grant that does not exist yet.
// Readers never wait on these keys while composing multiple routing prefixes.
const key = (accountId: string, projectId?: string) =>
  JSON.stringify(["git-coverage-v1", accountId, projectId ?? null]);

export function tryGitCoverageReadSql(accountId: string, projectId?: string) {
  return sql`pg_try_advisory_xact_lock_shared(hashtextextended(${key(accountId, projectId)},0))`;
}

/**
 * One autocommit settlement statement, whose snapshot starts after the
 * competitor-insertion barrier. The statement must not wait on owner locks:
 * writers can already hold the account when they request the exclusive key.
 */
export async function executeWithGitCompetitorBarrier<Row extends Record<string, boolean>>(
  db: AppDb,
  accountId: string,
  statement: SQL,
) {
  if (!(db.$client instanceof Pool)) return null;
  const client = await db.$client.connect();
  const scope = key(accountId);
  let acquired = false;
  let discard = false;
  try {
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock_shared(hashtextextended($1,0)) AS locked",
        [scope],
      );
      const locked = rows[0]?.locked;
      if (typeof locked !== "boolean") throw new Error("Missing Git competitor barrier result");
      acquired = locked;
    } catch (error) {
      // The command might have reached PostgreSQL despite losing its result.
      discard = true;
      throw error;
    }
    if (!acquired) return null;
    try {
      return await drizzle({ client }).execute<Row>(statement);
    } catch (error) {
      // NOWAIT aborts the autocommit statement. An unknown write outcome must
      // instead escape to the caller, never enter the ordinary CAS fallback.
      if (describeDbError(error)?.code === "55P03") return null;
      discard = true;
      throw error;
    }
  } finally {
    try {
      if (acquired) {
        const { rows } = await client.query<{ unlocked: boolean }>(
          "SELECT pg_advisory_unlock_shared(hashtextextended($1,0)) AS unlocked",
          [scope],
        );
        if (rows[0]?.unlocked !== true) throw new Error("Git competitor barrier was not unlocked");
      }
    } catch (error) {
      discard = true;
      throw error;
    } finally {
      client.release(discard);
    }
  }
}

export async function lockGitCoverageChange(tx: Tx, accountId: string, projectId?: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key(accountId, projectId)},0))`,
  );
}

export async function lockGitCoverageRead(
  tx: Tx,
  accountId: string,
  projectIds?: readonly string[],
  options?: { account: true },
) {
  const keys = (projectIds ?? []).map((id) => key(accountId, id));
  if (!projectIds || options?.account) keys.unshift(key(accountId));
  const result = await tx.execute<{
    ok: boolean;
  }>(sql`SELECT bool_and(pg_try_advisory_xact_lock_shared(hashtextextended(k,0))) ok
    FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) k`);
  if (!result.rows[0]?.ok) throw new RowLockBusyError("Git project access");
}
