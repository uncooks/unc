import { sql } from "drizzle-orm";
import { instanceSettings, telemetryHeartbeat } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export const TELEMETRY_DAY_END_GUARD = 60;
export const TELEMETRY_HEARTBEAT_ID = "heartbeat";

export async function admitTelemetryAttempt(
  db: AppDbOrTx,
  claimToken: string,
  now?: Date,
): Promise<{ day: string; at: Date } | null> {
  const clock = now ? sql`${now.toISOString()}::timestamptz` : sql`clock_timestamp()`;
  const { rows } = await db.execute<{ day: string; at: string }>(sql`
    WITH clock AS MATERIALIZED (SELECT ${clock} AS at),
    utc_clock AS (
      SELECT at, at AT TIME ZONE 'UTC' AS utc,
        to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
      FROM clock
    )
    UPDATE ${telemetryHeartbeat} h
    SET attempt_day = c.day
    FROM utc_clock c
    WHERE h.id = ${TELEMETRY_HEARTBEAT_ID}
      AND h.claim_token = ${claimToken}
      AND h.claim_until > c.at
      AND c.utc < date_trunc('day', c.utc) + interval '1 day'
        - make_interval(secs => ${TELEMETRY_DAY_END_GUARD})
      AND h.attempt_day IS DISTINCT FROM c.day
      AND EXISTS (
        SELECT 1 FROM ${instanceSettings} s
        WHERE s.key = 'telemetry' AND (s.value->>'enabled')::boolean
          AND s.value->>'last_sent_day' IS DISTINCT FROM c.day
      )
    RETURNING c.day, c.at
  `);
  const row = rows[0];
  return row ? { day: row.day, at: new Date(row.at) } : null;
}
