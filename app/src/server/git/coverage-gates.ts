import { sql } from "drizzle-orm";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import type { Tx } from "@/server/task-state/tx";

// A row lock cannot exclude a new candidate or a grant that does not exist yet.
// Readers never wait on these keys while composing multiple routing prefixes.
const key = (accountId: string, projectId?: string) =>
  JSON.stringify(["git-coverage-v1", accountId, projectId ?? null]);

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
