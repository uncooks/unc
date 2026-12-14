import { and, eq, isNull, sql } from "drizzle-orm";
import { accountKeys } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { lockAccountKeyGenerations } from "./account-custody";

/** Arm under the exclusive generation fence, preserving claims and retry gates. */
export async function armAccountKeyReseal(tx: AppDbOrTx, accountId: string): Promise<void> {
  await lockAccountKeyGenerations(tx, accountId, "update");
  const due = sql`greatest(least(${accountKeys.resealDueAt}, ${dbNow()}), ${accountKeys.resealRetryNotBefore})`;
  await tx
    .update(accountKeys)
    .set({ resealDueAt: due })
    .where(
      and(
        eq(accountKeys.accountId, accountId),
        eq(accountKeys.status, "retiring"),
        isNull(accountKeys.retireRequestedAt),
        sql`${accountKeys.resealDueAt} IS DISTINCT FROM ${due}`,
      ),
    );
}
