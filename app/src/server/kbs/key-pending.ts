import { and, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { accounts, accountKeys } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export class KbsKeyPendingError extends TRPCError {
  constructor() {
    super({ code: "PRECONDITION_FAILED", message: "kbs_key_pending" });
    this.name = "KbsKeyPendingError";
  }
}
export async function isKbsKeyPending(db: AppDbOrTx, accountId: string): Promise<boolean> {
  const [account] = await db
    .select({ url: sql<string | null>`to_jsonb(${accounts})->>'kbs_url'` })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!account?.url) return false;
  const [key] = await db
    .select({ id: accountKeys.id })
    .from(accountKeys)
    .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active")))
    .limit(1);
  return !key;
}
export async function assertKbsKeyReady(db: AppDbOrTx, accountId: string): Promise<void> {
  if (await isKbsKeyPending(db, accountId)) throw new KbsKeyPendingError();
}
