import { and, eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Catalogs from every runtime in the account. */
export async function listAccountRuntimeCatalogs(
  db: AppDbOrTx,
  accountId: string,
  runtimeId?: string,
) {
  return db
    .select({ id: runtimes.id, availableAdapters: runtimes.availableAdapters })
    .from(runtimes)
    .where(
      and(
        runtimeId === undefined ? undefined : eq(runtimes.id, runtimeId),
        eq(runtimes.accountId, accountId),
      ),
    )
    .orderBy(runtimes.id);
}
