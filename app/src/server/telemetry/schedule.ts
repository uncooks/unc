import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { telemetryHeartbeat } from "@/server/db/schema";
import type { publicFetch } from "@/server/network/public-fetch";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  admitTelemetryAttempt,
  TELEMETRY_DAY_END_GUARD,
  TELEMETRY_HEARTBEAT_ID,
} from "./admission";
import { collectHeartbeat, type CollectHeartbeatOptions } from "./collect";
import {
  currentTelemetryEnv,
  type TelemetryEnv,
  telemetryEndpointDisplay,
  telemetryEnvState,
} from "./env";
import { sendTelemetryHeartbeat, serializeHeartbeat, TELEMETRY_TOTAL_TIMEOUT_MS } from "./send";
import { ensureTelemetrySettings, readTelemetrySettings, readTelemetryState } from "./settings";

const SIX_HOURS_SECONDS = 6 * 60 * 60;

export function telemetryOffsetSeconds(instanceId: string): number {
  return createHash("sha256").update(instanceId).digest().readUInt32BE(0) % SIX_HOURS_SECONDS;
}

export function nextTelemetryDueAt(now: Date, offsetSeconds: number): Date {
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  midnight.setUTCDate(midnight.getUTCDate() + 1);
  return new Date(midnight.getTime() + offsetSeconds * 1000);
}

export async function seedTelemetryHeartbeat(db: AppDb, now?: Date): Promise<void> {
  const [row] = await db
    .select({ id: telemetryHeartbeat.id })
    .from(telemetryHeartbeat)
    .where(eq(telemetryHeartbeat.id, TELEMETRY_HEARTBEAT_ID));
  if (row) return;
  const settings = await ensureTelemetrySettings(db);
  const at = await dueWorkTime(db, now);
  await db
    .insert(telemetryHeartbeat)
    .values({
      id: TELEMETRY_HEARTBEAT_ID,
      dueAt: nextTelemetryDueAt(at, telemetryOffsetSeconds(settings.instance_id)),
    })
    .onConflictDoNothing();
}

export interface TelemetryRunOptions extends Pick<
  CollectHeartbeatOptions,
  "afterSnapshot" | "now"
> {
  env?: TelemetryEnv;
  fetch?: typeof publicFetch;
}

export async function runTelemetryHeartbeat(
  db: AppDb,
  row: Pick<typeof telemetryHeartbeat.$inferSelect, "claimToken" | "attemptDay">,
  options: TelemetryRunOptions = {},
): Promise<Date> {
  let offset = 0;
  let reference = options.now ?? new Date();
  let settledAt: Date | undefined;
  try {
    const env = options.env ?? currentTelemetryEnv();
    const gate = telemetryEnvState(env);
    const settings = await (gate.enabled ? ensureTelemetrySettings(db) : readTelemetrySettings(db));
    if (settings) offset = telemetryOffsetSeconds(settings.instance_id);
    reference = await dueWorkTime(db, options.now);
    const day = reference.toISOString().slice(0, 10);
    if (
      gate.enabled &&
      settings?.enabled &&
      row.claimToken &&
      settings.last_sent_day !== day &&
      row.attemptDay !== day
    ) {
      const payload = await collectHeartbeat(db, settings, {
        env,
        now: options.now,
        afterSnapshot: options.afterSnapshot,
      });
      const body = serializeHeartbeat(payload);
      if (body !== null) {
        const admissionStarted = performance.now();
        const admission = await admitTelemetryAttempt(db, row.claimToken, options.now);
        if (admission) {
          settledAt = admission.at;
          // A paused process or blocked admission statement can outlive the day-end guard.
          if (
            performance.now() - admissionStarted <
            TELEMETRY_DAY_END_GUARD * 1000 - TELEMETRY_TOTAL_TIMEOUT_MS
          ) {
            await sendTelemetryHeartbeat(
              db,
              gate.endpoint,
              body,
              admission.day,
              env,
              options.fetch,
            );
          } else {
            console.warn("[telemetry] heartbeat admission elapsed");
          }
        }
      }
    }
  } catch (error) {
    console.warn("[telemetry] heartbeat failed", error instanceof Error ? error.name : "Error");
  }
  if (!settledAt) {
    try {
      settledAt = await dueWorkTime(db, options.now);
    } catch {
      settledAt = reference;
    }
  }
  return nextTelemetryDueAt(settledAt, offset);
}

export async function telemetryStartupMessage(
  db: AppDb,
  env = currentTelemetryEnv(),
): Promise<string> {
  const gate = telemetryEnvState(env);
  let status: string;
  if (!gate.enabled) {
    status = `off (${gate.reason})`;
  } else {
    try {
      status = (await readTelemetryState(db)).enabled ? "on" : "off (instance setting)";
    } catch {
      status = "off (settings unavailable)";
    }
  }
  return `> Telemetry: ${status} — daily anonymous heartbeat to ${telemetryEndpointDisplay(env)}; details https://unc.sh/docs/reference/telemetry.html; disable with UNC_CLOUD_ACCESS (exclude telemetry), DO_NOT_TRACK=1 or Settings → Instance → Telemetry`;
}
