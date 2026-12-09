import { eq } from "drizzle-orm";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { runtimes } from "@/server/db/schema";
import type { AppDbOrTx } from "./session-authority";

export async function claimRuntimeAdmissionRow(tx: AppDbOrTx, runtimeId: string) {
  const predicate = eq(runtimes.id, runtimeId);
  const [runtime] = await acquireRowLocks(tx, {
    site: "runtime admission row",
    ids: [runtimeId],
    lock: () => tx.select().from(runtimes).where(predicate).for("update", { skipLocked: true }),
    idOf: (row) => row.id,
    existing: async () =>
      (await tx.select({ id: runtimes.id }).from(runtimes).where(predicate)).map((row) => row.id),
  });
  return runtime;
}
