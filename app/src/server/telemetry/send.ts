import { context, trace } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import { MAX_BODY_BYTES, type HeartbeatV1 } from "@/lib/telemetry/schema";
import type { publicFetch } from "@/server/network/public-fetch";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { uncCloudFetch } from "@/server/unc-cloud/fetch";
import type { TelemetryEnv } from "./env";
import { markSent } from "./settings";

export const TELEMETRY_TOTAL_TIMEOUT_MS = 5000;

export function serializeHeartbeat(payload: HeartbeatV1): string | null {
  const body = JSON.stringify(payload);
  const bytes = Buffer.byteLength(body);
  if (bytes <= MAX_BODY_BYTES) return body;
  console.warn("[telemetry] heartbeat exceeds the byte limit", { bytes });
  return null;
}

export async function sendTelemetryHeartbeat(
  db: AppDbOrTx,
  endpoint: URL,
  body: string,
  admittedDay: string,
  env: TelemetryEnv,
  transport?: typeof publicFetch,
): Promise<void> {
  const status = await trace
    .getTracer("unc.telemetry")
    .startActiveSpan(
      "telemetry.heartbeat.send",
      { attributes: { "unc.telemetry": true } },
      async (span) => {
        try {
          return await context.with(suppressTracing(context.active()), async () => {
            const response = await uncCloudFetch(
              "telemetry",
              endpoint,
              { method: "POST", headers: { "content-type": "application/json" }, body },
              { totalDeadlineMs: TELEMETRY_TOTAL_TIMEOUT_MS, transport, env },
            );
            span.setAttribute("http.response.status_code", response.status);
            void response.body?.cancel().catch(() => undefined);
            return response.status;
          });
        } finally {
          span.end();
        }
      },
    );
  if (status >= 200 && status < 300) await markSent(db, admittedDay);
  else console.warn("[telemetry] heartbeat rejected", { status });
}
