export const OTLP_EXPORT_TIMEOUT_MS = 10_000;

// HyperDX reads trace exporter configuration during module evaluation.
process.env.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT ??= String(OTLP_EXPORT_TIMEOUT_MS);
process.env.OTEL_EXPORTER_OTLP_LOGS_TIMEOUT ??= String(OTLP_EXPORT_TIMEOUT_MS);
// HyperDX's batch log processor reads the standard OTel processor setting.
process.env.OTEL_BLRP_EXPORT_TIMEOUT ??= String(OTLP_EXPORT_TIMEOUT_MS);
