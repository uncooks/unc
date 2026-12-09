import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { resultItems } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { isEmptyRepositoryReceipt } from "./member-completion-scope";

/** The attempt's primary repository snapshot carries no change against its base. */
export async function isEmptyRepositoryAttempt(
  db: AppDb | Tx,
  attemptId: string,
): Promise<boolean> {
  const [item] = await db
    .select({ receipt: resultItems.snapshotProviderReceipt })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attemptId),
        eq(resultItems.role, "primary"),
        eq(resultItems.registeredType, "repository_snapshot"),
      ),
    )
    .limit(1);
  return isEmptyRepositoryReceipt(item?.receipt);
}
