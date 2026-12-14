import { and, eq, isNull, sql } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { integrationOutbox } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { assertJsonbSafe } from "../routing/jsonb-safe";
import type { OutboxRow } from "../routing/registry";
import { OutboxError, outboxCallerBoundary } from "./errors";

export const MAX_PROVIDER_CHECKPOINT_BYTES = 64 * 1024;

/** Validate before serialization: JSON.stringify must never silently discard provider state. */
function checkpointValue(value: JsonValue): JsonValue {
  try {
    const pending = [{ value, depth: 0 }];
    let nodes = 0;
    let bytes = 0;
    while (pending.length) {
      const item = pending.pop();
      if (!item) break;
      if (++nodes > 10_000 || item.depth > 32) throw new OutboxError("invalid_payload");
      const nested = item.value;
      bytes += typeof nested === "string" ? Buffer.byteLength(nested, "utf8") : 1;
      if (bytes > MAX_PROVIDER_CHECKPOINT_BYTES) throw new OutboxError("invalid_payload");
      if (nested === null || typeof nested === "string" || typeof nested === "boolean") continue;
      if (typeof nested === "number" && Number.isFinite(nested)) continue;
      if (typeof nested !== "object") throw new OutboxError("invalid_payload");
      if (
        !Array.isArray(nested) &&
        Object.getPrototypeOf(nested) !== Object.prototype &&
        Object.getPrototypeOf(nested) !== null
      )
        throw new OutboxError("invalid_payload");
      if (Object.getOwnPropertySymbols(nested).length) throw new OutboxError("invalid_payload");
      if (Array.isArray(nested)) {
        for (const entry of nested) pending.push({ value: entry, depth: item.depth + 1 });
      } else {
        for (const [key, entry] of Object.entries(nested)) {
          bytes += Buffer.byteLength(key, "utf8");
          if (bytes > MAX_PROVIDER_CHECKPOINT_BYTES) throw new OutboxError("invalid_payload");
          pending.push({ value: entry, depth: item.depth + 1 });
        }
      }
    }
    assertJsonbSafe(value);
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, "utf8") > MAX_PROVIDER_CHECKPOINT_BYTES)
      throw new OutboxError("invalid_payload");
    // Copy the validated value so mutation by the adapter cannot change the pending write.
    return JSON.parse(serialized) as JsonValue;
  } catch {
    throw new OutboxError("invalid_payload");
  }
}

/** The dispatch claim is the only authority to advance a multi-step provider operation. */
export async function writeProviderCheckpoint(
  db: AppDb,
  op: Pick<OutboxRow, "id" | "accountId" | "claimToken">,
  value: JsonValue,
): Promise<void> {
  const checkpoint = checkpointValue(value);
  await outboxCallerBoundary(async () => {
    const [updated] = await db
      .update(integrationOutbox)
      .set({ providerCheckpoint: checkpoint, updatedAt: dbNow() })
      .where(
        and(
          eq(integrationOutbox.id, op.id),
          eq(integrationOutbox.accountId, op.accountId),
          eq(integrationOutbox.status, "sending"),
          eq(integrationOutbox.claimToken, op.claimToken ?? ""),
          sql`${integrationOutbox.claimExpiresAt} > ${dbNow()}`,
          isNull(integrationOutbox.resolution),
        ),
      )
      .returning({ id: integrationOutbox.id });
    if (!updated) throw new OutboxError("lease_lost");
  });
}
