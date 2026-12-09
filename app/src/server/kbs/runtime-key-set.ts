import { createHash } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { accountKeys, runtimes } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export async function runtimeKeySetFingerprint(
  db: AppDbOrTx,
  runtimeId: string,
): Promise<string | null> {
  const rows = await db
    .select({ accountId: runtimes.accountId, kid: accountKeys.id, status: accountKeys.status })
    .from(runtimes)
    .leftJoin(accountKeys, eq(accountKeys.accountId, runtimes.accountId))
    .where(eq(runtimes.id, runtimeId))
    .orderBy(asc(accountKeys.id));
  const runtime = rows[0];
  return runtime
    ? JSON.stringify({
        accountId: runtime.accountId,
        keys: rows.flatMap(({ kid, status }) => (kid === null ? [] : [[kid, status]])),
      })
    : null;
}

export async function runtimeKeySetDigest(
  db: AppDbOrTx,
  runtimeId: string,
): Promise<string | null> {
  const fingerprint = await runtimeKeySetFingerprint(db, runtimeId);
  return fingerprint === null ? null : createHash("sha256").update(fingerprint).digest("base64url");
}
