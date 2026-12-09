import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { telemetrySettingSchema, type TelemetrySettingValue } from "@/server/db/json-types";
import { instanceSettings } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

const telemetryKey = eq(instanceSettings.key, "telemetry");

export async function readTelemetrySettings(db: AppDbOrTx): Promise<TelemetrySettingValue | null> {
  const [row] = await db
    .select({ value: instanceSettings.value })
    .from(instanceSettings)
    .where(telemetryKey);
  return row ? telemetrySettingSchema.parse(row.value) : null;
}

export async function ensureTelemetrySettings(db: AppDbOrTx): Promise<TelemetrySettingValue> {
  const existing = await readTelemetrySettings(db);
  if (existing) return existing;
  await db
    .insert(instanceSettings)
    .values({
      key: "telemetry",
      value: {
        instance_id: randomUUID(),
        salt: randomBytes(32).toString("base64url"),
        enabled: true,
        last_sent_day: null,
        last_sent_at: null,
      },
    })
    .onConflictDoNothing();
  const settings = await readTelemetrySettings(db);
  if (!settings) throw new Error("Missing telemetry settings");
  return settings;
}

export async function readTelemetryState(
  db: AppDbOrTx,
): Promise<{ enabled: boolean; lastSentAt: string | null }> {
  const [row] = await db
    .select({
      enabled: sql<boolean>`(${instanceSettings.value}->>'enabled')::boolean`,
      lastSentAt: sql<string | null>`${instanceSettings.value}->>'last_sent_at'`,
    })
    .from(instanceSettings)
    .where(telemetryKey);
  return row ?? { enabled: true, lastSentAt: null };
}

/** @public Set only the operator preference; preserve telemetry identity and send status. */
export async function setTelemetryEnabled(db: AppDbOrTx, enabled: boolean): Promise<void> {
  await ensureTelemetrySettings(db);
  await db
    .update(instanceSettings)
    .set({
      value: sql`jsonb_set(${instanceSettings.value}, '{enabled}', to_jsonb(${enabled}::boolean))`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(telemetryKey);
}

export async function markSent(db: AppDbOrTx, day: string): Promise<void> {
  await db
    .update(instanceSettings)
    .set({
      value: sql`jsonb_set(
        jsonb_set(${instanceSettings.value}, '{last_sent_day}', to_jsonb(${day}::text)),
        '{last_sent_at}', to_jsonb(clock_timestamp())
      )`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(telemetryKey);
}
