import { and, eq } from "drizzle-orm";
import { accountKeys, accounts } from "@/server/db/schema";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import type { Tx } from "@/server/task-state/tx";

/** Retire the active fixture key under the account lock, then provision its replacement. */
export async function rotateTestAccountKey(tx: Tx, accountId: string) {
  const [account] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for("update");
  if (!account) throw new Error("Account not found");

  await tx
    .update(accountKeys)
    .set({ status: "retiring" })
    .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active")));
  return new LocalKbsBroker(tx).provisionAccount(tx, accountId);
}
