import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { eq, isNull, and } from "drizzle-orm";
import { getDb, closeProdPool, type AppDb } from "@/server/db/client";
import { externalFailureCauses } from "@/server/db/schema";
import { clearExternalFailureCauses } from "@/server/external-failure";
import "@/server/storage/failure-policy";
import "@/server/email/failure-policy";
import "@/server/notifications/push-failure-policy";
import "@/server/engine/mcp-refresh-failure";

export async function retryExternalFailureCauses(
  db: AppDb,
  input: { causeId?: string; system?: string },
): Promise<number> {
  if (!input.causeId && !["storage", "email", "web_push"].includes(input.system ?? ""))
    throw new Error("Specify --cause-id or --system storage|email|web_push");
  const rows = await db
    .select()
    .from(externalFailureCauses)
    .where(
      input.causeId
        ? eq(externalFailureCauses.id, input.causeId)
        : and(
            isNull(externalFailureCauses.accountId),
            eq(externalFailureCauses.system, input.system ?? ""),
          ),
    );
  for (const cause of rows)
    await clearExternalFailureCauses(
      db,
      { accountId: cause.accountId, causeId: cause.id },
      "operator_retry",
    );
  return rows.length;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: { system: { type: "string" }, "cause-id": { type: "string" } },
  });
  try {
    console.info(
      "[external-failure] retried",
      await retryExternalFailureCauses(getDb(), {
        system: values.system,
        causeId: values["cause-id"],
      }),
    );
  } finally {
    await closeProdPool();
  }
}
