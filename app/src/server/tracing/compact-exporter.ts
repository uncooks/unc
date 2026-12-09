import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";

type AttrValue = string | number | boolean | null | undefined;

function formatDuration(hrDuration: [number, number]): string {
  const us = hrDuration[0] * 1e6 + hrDuration[1] / 1e3;
  if (us < 1_000) return `${String(Math.round(us))}µs`;
  if (us < 1_000_000) return `${(us / 1_000).toFixed(1)}ms`;
  return `${(us / 1_000_000).toFixed(2)}s`;
}

function formatAttrs(attrs: Record<string, AttrValue>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(attrs)) {
    // Skip noisy framework / resource attributes
    if (
      k.startsWith("next.") ||
      k.startsWith("telemetry.") ||
      k.startsWith("process.") ||
      k.startsWith("host.")
    )
      continue;
    parts.push(`${k}=${String(v)}`);
  }
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

const STATUS_LABELS: Record<number, string> = { 0: "", 1: "", 2: " ERR" };

/**
 * Compact one-line-per-span exporter for local dev.
 * Output: `[span:abcd1234] mcp.request 34.2ms ERR (invalid_token) http.method=POST`
 */
export class CompactSpanExporter {
  export(spans: ReadableSpan[], resultCallback: (result: { code: number }) => void): void {
    for (const span of spans) {
      const dur = formatDuration(span.duration);
      const status = STATUS_LABELS[span.status.code] ?? "";
      const attrs = formatAttrs(span.attributes as Record<string, AttrValue>);
      const errMsg = span.status.message ? ` (${span.status.message})` : "";
      const traceId = span.spanContext().traceId.slice(-8);
      console.log(`[span:${traceId}] ${span.name} ${dur}${status}${errMsg}${attrs}`);
    }
    resultCallback({ code: 0 }); // ExportResultCode.SUCCESS = 0
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
