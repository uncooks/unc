import type { LogRecordExporter, ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { AnyValue, LogBody } from "@opentelemetry/api-logs";

// SeverityNumber → label, matching the OTel logs spec ranges.
const SEVERITY_LABEL: Record<number, string> = {
  1: "TRACE",
  2: "TRACE2",
  3: "TRACE3",
  4: "TRACE4",
  5: "DEBUG",
  6: "DEBUG2",
  7: "DEBUG3",
  8: "DEBUG4",
  9: "INFO",
  10: "INFO2",
  11: "INFO3",
  12: "INFO4",
  13: "WARN",
  14: "WARN2",
  15: "WARN3",
  16: "WARN4",
  17: "ERROR",
  18: "ERROR2",
  19: "ERROR3",
  20: "ERROR4",
  21: "FATAL",
  22: "FATAL2",
  23: "FATAL3",
  24: "FATAL4",
};

function stringifyBody(body: LogBody | undefined): string {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (typeof body === "number" || typeof body === "boolean") return String(body);
  try {
    return JSON.stringify(body);
  } catch {
    return "<unserializable log body>";
  }
}

function stringifyAttrValue(v: AnyValue): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v == null) return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return "<unserializable>";
  }
}

/**
 * Compact one-line-per-log-record exporter for local dev. Mirrors the shape
 * of {@link CompactSpanExporter} so dev output is consistent across signals.
 *
 * Output: `[log:abcd1234] ERROR <body> attr1=v1 attr2=v2`
 */
export class CompactLogExporter implements LogRecordExporter {
  export(records: ReadableLogRecord[], resultCallback: (result: { code: number }) => void): void {
    for (const r of records) {
      const sev =
        r.severityText ??
        (r.severityNumber !== undefined ? SEVERITY_LABEL[r.severityNumber] : undefined) ??
        "LOG";
      const body = stringifyBody(r.body);
      const traceId = r.spanContext ? r.spanContext.traceId.slice(-8) : "--------";
      const attrParts: string[] = [];
      for (const [k, v] of Object.entries(r.attributes)) {
        // Skip noisy attributes that are already in the body.
        if (k === "exception.stacktrace") continue;
        attrParts.push(`${k}=${stringifyAttrValue(v)}`);
      }
      const attrs = attrParts.length > 0 ? ` ${attrParts.join(" ")}` : "";
      console.log(`[log:${traceId}] ${sev} ${body}${attrs}`);
    }
    resultCallback({ code: 0 }); // ExportResultCode.SUCCESS = 0
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
