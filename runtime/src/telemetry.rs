//! Runtime telemetry initialisation.
//!
//! Always installs a `tracing-subscriber` `fmt` layer to stdout (the historical
//! behaviour). Additionally, when configured, it installs OpenTelemetry layers
//! that export spans and logs over OTLP/HTTP to the same collector the control
//! plane uses, so runtime preview-tunnel traces land in ClickHouse
//! (`hyperdx.otel_traces` / `otel_logs`) next to the `unc-app` spans,
//! correlated by `stream_id`.
//!
//! Service name defaults to `unc-runtime` (override via `OTEL_SERVICE_NAME`).
//! The endpoint is always resolved from `OTEL_EXPORTER_OTLP_ENDPOINT` (no
//! hardcoded hostname).
//!
//! ## Two modes (mirrors the control plane)
//!
//! - **Unauthenticated** (internal-docker collector): set
//!   `OTEL_EXPORTER_OTLP_ENDPOINT` only — no credentials are sent.
//! - **Authenticated**: set `HYPERDX_API_KEY` → injected as an `authorization`
//!   header (same scheme the app's HyperDX SDK uses). `OTEL_EXPORTER_OTLP_HEADERS`
//!   is also honored and is merged on top (env wins on key collision, per
//!   `opentelemetry-otlp`).
//!
//! Export is enabled when **either** `OTEL_EXPORTER_OTLP_ENDPOINT` **or**
//! `HYPERDX_API_KEY` is set; otherwise the OTLP path is fully skipped (no
//! exporters, no network) so local/dev/test runs are unaffected.
//!
//! ## Transport
//!
//! The SDK's batch span/log processors export from their own OS threads, so
//! the exporters use `opentelemetry-otlp`'s built-in blocking reqwest client
//! (`reqwest-blocking-client`). TLS is reqwest's rustls backend, which verifies
//! against the system CA store like every other runtime HTTP client.

mod redaction;

use opentelemetry_otlp::WithExportConfig;
const OTLP_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};

use opentelemetry::trace::TracerProvider as _;
use opentelemetry::KeyValue;
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_otlp::WithHttpConfig;
use opentelemetry_sdk::logs::SdkLoggerProvider;
use opentelemetry_sdk::trace::SdkTracerProvider;
use opentelemetry_sdk::Resource;
use tracing_subscriber::prelude::*;
use tracing_subscriber::EnvFilter;

/// Write a complete diagnostic through the process secret registry.
/// This also works before tracing starts and after its workers stop.
fn write_diagnostic(mut writer: impl std::io::Write, args: std::fmt::Arguments<'_>) {
    let bytes = crate::redaction::redact_bytes(args.to_string().as_bytes());
    let _ = writer.write_all(&bytes);
}

pub fn stderr(args: std::fmt::Arguments<'_>) {
    write_diagnostic(std::io::stderr().lock(), args);
}

pub fn stdout(args: std::fmt::Arguments<'_>) {
    write_diagnostic(std::io::stdout().lock(), args);
}

/// Install before startup work. The default panic hook prints payloads without
/// passing through tracing, including panics caught by Tokio tasks.
pub fn install_panic_hook() {
    static INSTALL: std::sync::Once = std::sync::Once::new();
    INSTALL.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            let backtrace = std::backtrace::Backtrace::capture();
            stderr(format_args!("{info}\n{backtrace}\n"));
        }));
    });
}

/// What must be flushed before the process exits: the OTel providers and the
/// worker that writes stdout log lines.
struct Flushers {
    stdout: tracing_appender::non_blocking::WorkerGuard,
    tracer_provider: Option<SdkTracerProvider>,
    logger_provider: Option<SdkLoggerProvider>,
}

/// Set by `init`, taken by `flush`. Process-global so library code that ends
/// the process through `exit` flushes without the guard `main` holds.
static FLUSHERS: Mutex<Option<Flushers>> = Mutex::new(None);

/// Handle returned by `init`. Shutting it down or dropping it calls `flush`.
#[must_use = "hold the guard until shutdown so buffered telemetry is flushed"]
pub struct TelemetryGuard {
    _private: (),
}

impl TelemetryGuard {
    /// Explicitly flush and shut down the exporters (call before process exit).
    pub fn shutdown(&mut self) {
        flush();
    }
}

impl Drop for TelemetryGuard {
    fn drop(&mut self) {
        flush();
    }
}

/// Shuts down the OTel exporters, then stops the stdout worker once it has
/// written every queued line (it waits up to 1 s). Lines logged afterwards are
/// dropped. Calls after the first do nothing.
pub fn flush() {
    let Some(flushers) = FLUSHERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take()
    else {
        return;
    };
    if let Some(tp) = flushers.tracer_provider {
        if let Err(e) = tp.shutdown() {
            crate::telemetry::stderr(format_args!("otel tracer shutdown error: {}\n", e));
        }
    }
    if let Some(lp) = flushers.logger_provider {
        if let Err(e) = lp.shutdown() {
            crate::telemetry::stderr(format_args!("otel logger shutdown error: {}\n", e));
        }
    }
    drop(flushers.stdout);
}

/// Flushes telemetry, then exits with `code`. `std::process::exit` runs no
/// destructors, so a line still queued for the stdout worker is lost unless
/// the exit goes through here.
pub fn exit(code: i32) -> ! {
    flush();
    std::process::exit(code)
}

/// `RUST_LOG` wins when set; otherwise this. The codex adapter runs at `debug`
/// so per-thread-item lifecycle (`codex item started` / `completed`) is exported
/// on every runtime: pairing an item the CLI announced against the tool call the
/// MCP proxy actually forwarded is what distinguishes "the agent is thinking"
/// from "the agent announced a call that never ran". Drop the directive to
/// silence it everywhere in one line.
///
/// `unc=info` covers `main.rs`: it lives in the binary crate, whose target is
/// `unc`, and it opens the `runtime{runtime_id}` span around the WS session.
/// Target directives match by prefix and the most specific one wins, so the
/// `unc_runtime*` directives keep their own levels.
const DEFAULT_DIRECTIVES: &str = "unc=info,unc_runtime=info,unc_runtime::adapter::codex=debug,warn";

fn default_filter() -> EnvFilter {
    EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(DEFAULT_DIRECTIVES))
}

fn resource(runtime_id: Option<&str>) -> Resource {
    let service_name =
        std::env::var("OTEL_SERVICE_NAME").unwrap_or_else(|_| "unc-runtime".to_string());
    let mut kvs = vec![
        KeyValue::new("service.name", service_name),
        KeyValue::new("service.version", env!("CARGO_PKG_VERSION")),
    ];
    // Tag every exported span/log with the runtime instance id so runtime
    // telemetry correlates with the control plane's per-runtime records.
    // `service.instance.id` is the OTel-standard key; `unc.runtime.id` is the
    // app-specific alias queried in ClickHouse.
    if let Some(rid) = runtime_id.map(str::trim).filter(|s| !s.is_empty()) {
        kvs.push(KeyValue::new("service.instance.id", rid.to_string()));
        kvs.push(KeyValue::new("unc.runtime.id", rid.to_string()));
    }
    Resource::builder().with_attributes(kvs).build()
}

/// `OTEL_EXPORTER_OTLP_ENDPOINT`, trimmed, non-empty.
fn otlp_endpoint() -> Option<String> {
    std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// `HYPERDX_API_KEY`, trimmed, non-empty.
fn hyperdx_api_key() -> Option<String> {
    std::env::var("HYPERDX_API_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// OTLP export is enabled when an endpoint is configured OR a HyperDX key is
/// present. (The endpoint itself is still env-resolved by the exporter builder;
/// a key-only config relies on the builder's default endpoint.)
fn otlp_enabled(endpoint: Option<&str>, hyperdx_key: Option<&str>) -> bool {
    endpoint.is_some() || hyperdx_key.is_some()
}

/// Headers to attach to OTLP requests. A `HYPERDX_API_KEY` becomes an
/// `authorization` header (the app's HyperDX scheme). Empty ⇒ unauthenticated.
/// `OTEL_EXPORTER_OTLP_HEADERS` is merged on top by the exporter builder itself.
fn auth_headers(hyperdx_key: Option<&str>) -> HashMap<String, String> {
    let mut headers = HashMap::new();
    if let Some(key) = hyperdx_key {
        headers.insert("authorization".to_string(), key.to_string());
    }
    headers
}

/// Initialise tracing. Returns a guard that flushes OTel on drop/shutdown.
///
/// `runtime_id`, when supplied, is attached to the OTel `Resource` so every
/// exported span/log carries `service.instance.id` / `unc.runtime.id`. Pass
/// `None` for modes without a runtime id (e.g. the local harness).
pub fn init(runtime_id: Option<&str>) -> TelemetryGuard {
    let (stdout, stdout_guard) = tracing_appender::non_blocking(std::io::stdout());
    let endpoint = otlp_endpoint();
    let hyperdx_key = hyperdx_api_key();

    if !otlp_enabled(endpoint.as_deref(), hyperdx_key.as_deref()) {
        // Stdout-only: no OTLP configured.
        tracing_subscriber::registry()
            .with(default_filter())
            .with(
                tracing_subscriber::fmt::layer()
                    .fmt_fields(redaction::Fields)
                    .with_writer(redaction::WriterFactory(stdout)),
            )
            .init();
        return install(stdout_guard, None, None);
    }

    match build_otlp(hyperdx_key.as_deref(), runtime_id) {
        Ok((tracer_provider, logger_provider)) => {
            let tracer = tracer_provider.tracer("unc-runtime");
            let otel_trace_layer = tracing_opentelemetry::layer().with_tracer(tracer);
            let otel_log_layer = OpenTelemetryTracingBridge::new(&logger_provider);

            tracing_subscriber::registry()
                .with(default_filter())
                .with(
                    tracing_subscriber::fmt::layer()
                        .fmt_fields(redaction::Fields)
                        .with_writer(redaction::WriterFactory(stdout)),
                )
                .with(otel_trace_layer)
                .with(otel_log_layer)
                .init();

            tracing::info!("otel telemetry enabled (OTLP/HTTP export)");
            install(stdout_guard, Some(tracer_provider), Some(logger_provider))
        }
        Err(e) => {
            // Never let telemetry setup take down the runtime — fall back to stdout.
            tracing_subscriber::registry()
                .with(default_filter())
                .with(
                    tracing_subscriber::fmt::layer()
                        .fmt_fields(redaction::Fields)
                        .with_writer(redaction::WriterFactory(stdout)),
                )
                .init();
            tracing::warn!("otel telemetry init failed, stdout-only: {e}");
            install(stdout_guard, None, None)
        }
    }
}

fn install(
    stdout: tracing_appender::non_blocking::WorkerGuard,
    tracer_provider: Option<SdkTracerProvider>,
    logger_provider: Option<SdkLoggerProvider>,
) -> TelemetryGuard {
    *FLUSHERS.lock().unwrap_or_else(PoisonError::into_inner) = Some(Flushers {
        stdout,
        tracer_provider,
        logger_provider,
    });
    TelemetryGuard { _private: () }
}

/// Build OTLP/HTTP span + log providers. The endpoint is resolved by the builder
/// from `OTEL_EXPORTER_OTLP_ENDPOINT` (no hardcoded hostname). A `HYPERDX_API_KEY`
/// is injected as an `authorization` header; `OTEL_EXPORTER_OTLP_HEADERS` is
/// merged on top by the builder (env wins on key collision).
fn build_otlp(
    hyperdx_key: Option<&str>,
    runtime_id: Option<&str>,
) -> Result<(SdkTracerProvider, SdkLoggerProvider), Box<dyn std::error::Error>> {
    let headers = auth_headers(hyperdx_key);

    let mut span_builder = opentelemetry_otlp::SpanExporter::builder()
        .with_http()
        .with_timeout(OTLP_HTTP_TIMEOUT);
    if !headers.is_empty() {
        span_builder = span_builder.with_headers(headers.clone());
    }
    let span_exporter = span_builder.build()?;
    let tracer_provider = SdkTracerProvider::builder()
        .with_resource(resource(runtime_id))
        .with_batch_exporter(redaction::Spans(span_exporter))
        .build();

    let mut log_builder = opentelemetry_otlp::LogExporter::builder()
        .with_http()
        .with_timeout(OTLP_HTTP_TIMEOUT);
    if !headers.is_empty() {
        log_builder = log_builder.with_headers(headers);
    }
    let log_exporter = log_builder.build()?;
    let logger_provider = SdkLoggerProvider::builder()
        .with_resource(resource(runtime_id))
        .with_log_processor(redaction::Logs::default())
        .with_batch_exporter(log_exporter)
        .build();

    Ok((tracer_provider, logger_provider))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_capture_keeps_callsite_enabled_after_unscoped_thread() {
        const CHILD: &str = "UNC_TELEMETRY_CALLSITE_PROBE";
        if std::env::var_os(CHILD).is_none() {
            // A fresh process excludes other tests' tracing dispatchers.
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "telemetry::tests::scoped_capture_keeps_callsite_enabled_after_unscoped_thread",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "stdout: {}\nstderr: {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        const SECRET: &str = "cross-thread-capture-sentinel-1307";
        fn emit() {
            tracing::warn!(secret = SECRET, "cross-thread capture probe");
        }
        crate::redaction::register(SECRET.as_bytes()).unwrap();
        let capture = capture::Capture::default();
        let (dispatch, provider, _spans) = capture.subscriber();
        // The first callsite registration happens without a default subscriber.
        std::thread::spawn(emit).join().unwrap();
        assert!(capture.0.lock().unwrap().is_empty());
        assert!(capture.1.lock().unwrap().is_empty());

        tracing::dispatcher::with_default(&dispatch, emit);
        provider.force_flush().unwrap();
        capture.assert_masked(SECRET, "cross-thread capture probe");
        let stdout = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
        let logs = capture.1.lock().unwrap().join("\n");
        for sink in [&stdout, &logs] {
            assert_eq!(sink.matches("cross-thread capture probe").count(), 1);
        }
    }

    #[test]
    fn log_sinks_redact_debug_escaped_credentials() {
        for secret in [
            "private-key-start-probe\nprivate-key-end-probe",
            "quoted-prefix-probe\"quoted-suffix-probe",
            "slash-prefix-probe\\slash-suffix-probe",
        ] {
            crate::redaction::register(secret.as_bytes()).unwrap();
            for route in [
                "raw", "debug", "display", "message", "nested", "error", "span",
            ] {
                let capture = capture::Capture::default();
                let (dispatch, provider, spans) = capture.subscriber();
                tracing::dispatcher::with_default(&dispatch, || match route {
                    "raw" => tracing::warn!(field = secret, "escaped probe"),
                    "debug" => tracing::warn!(field = ?secret, "escaped probe"),
                    "display" => tracing::warn!(field = %secret, "escaped probe"),
                    "message" => tracing::warn!("escaped probe {secret}"),
                    "nested" => tracing::warn!(field = ?Some(vec![secret]), "escaped probe"),
                    "error" => {
                        let mut error = crate::types::AgentError::kind_only(
                            crate::types::AgentErrorKind::Unknown,
                        );
                        error.message = Some(secret.to_owned());
                        tracing::warn!(?error, "escaped probe");
                    }
                    "span" => {
                        let span = tracing::info_span!("escaped span", field = ?secret);
                        let _entered = span.enter();
                        tracing::warn!("escaped probe");
                    }
                    _ => unreachable!(),
                });
                provider.force_flush().unwrap();
                spans.force_flush().unwrap();
                for fragment in secret.split(['\n', '"', '\\']) {
                    capture.assert_masked(fragment, "escaped probe");
                }
            }
        }
    }

    #[test]
    fn direct_diagnostics_redact_display_debug_and_error_chains() {
        let secret = "diagnostic-first-probe\nlast-probe\"quote\\slash";
        crate::redaction::register(secret.as_bytes()).unwrap();
        let error = crate::types::RuntimeError::Adapter(crate::types::AdapterError::Other(
            secret.to_owned(),
        ));
        let mut output = Vec::new();
        write_diagnostic(
            &mut output,
            format_args!(
                "display: {secret}, debug: {secret:?}, nested: {error:?}, chain: {error:#}"
            ),
        );
        let output = String::from_utf8(output).unwrap();
        assert_eq!(output.matches("[redacted]").count(), 4);
        for fragment in secret.split(['\n', '"', '\\']) {
            assert!(!output.contains(fragment));
        }
    }

    #[test]
    fn panic_hook_redacts_caught_and_uncaught_payloads() {
        const CHILD: &str = "UNC_REDACTION_PANIC_PROBE";
        if let Ok(mode) = std::env::var(CHILD) {
            install_panic_hook();
            let secret = "panic-first-probe\npanic-last-probe\"panic-quote\\panic-slash";
            crate::redaction::register(secret.as_bytes()).unwrap();
            if mode == "caught" {
                assert!(std::panic::catch_unwind(|| panic!("caught {secret:?}")).is_err());
                return;
            }
            panic!("uncaught {secret}");
        }
        for mode in ["caught", "uncaught"] {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "telemetry::tests::panic_hook_redacts_caught_and_uncaught_payloads",
                    "--nocapture",
                ])
                .env(CHILD, mode)
                .env("RUST_BACKTRACE", "1")
                .output()
                .unwrap();
            assert_eq!(output.status.success(), mode == "caught");
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(stderr.contains("[redacted]"), "{stderr}");
            for fragment in [
                "panic-first-probe",
                "panic-last-probe",
                "panic-quote",
                "panic-slash",
            ] {
                assert!(!stderr.contains(fragment), "{stderr}");
                assert!(!String::from_utf8_lossy(&output.stdout).contains(fragment));
            }
        }
    }

    #[test]
    fn log_sinks_redact_messages_fields_spans_and_late_registration() {
        let sentinel = "telemetry-sentinel-3967";
        let multiline = "telemetry-line-3967\nsecret-line";
        crate::redaction::register(sentinel.as_bytes()).unwrap();
        crate::redaction::register(multiline.as_bytes()).unwrap();
        let capture = capture::Capture::default();
        let (dispatch, provider, spans) = capture.subscriber();
        tracing::dispatcher::with_default(&dispatch, || {
            let span = tracing::info_span!(
                "telemetry-sentinel-3967",
                raw = sentinel,
                later = tracing::field::Empty
            );
            span.record("later", tracing::field::display(sentinel));
            let _entered = span.enter();
            tracing::warn!(raw = sentinel, debug = ?sentinel, display = %sentinel, multiline, "message {sentinel}");
            // Redaction happens at emission, so cached span fields also pass
            // through the record writer after a new registration.
            let late = tracing::info_span!("late", secret = "late-registration-3967");
            crate::redaction::register(b"late-registration-3967").unwrap();
            let _late = late.enter();
            tracing::warn!("late event");
            // Capacity logging runs through the same sinks and must release
            // the registry write lock before its warning.
            let small = crate::redaction::Redactor::with_capacity(1, 100);
            small.register(b"capacity-probe").unwrap();
            assert!(small.register(b"capacity-overflow").is_err());
        });
        provider.force_flush().unwrap();
        spans.force_flush().unwrap();
        capture.assert_masked(sentinel, "message");
        let exported = capture.1.lock().unwrap().join("\n");
        assert!(exported.contains("SpanData"));
        assert!(!exported.contains("telemetry-line-3967"));
        let stdout = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
        assert!(!stdout.contains("late-registration-3967"));
        assert!(!stdout.contains("telemetry-line-3967"));
        assert_eq!(
            stdout.matches("runtime redaction registry is full").count(),
            1
        );
    }

    #[test]
    fn log_processor_keeps_static_severity_text() {
        use opentelemetry::logs::{AnyValue, LogRecord, Logger, LoggerProvider};
        use opentelemetry_sdk::logs::LogProcessor;

        let redactor = crate::redaction::Redactor::default().with_min_secret_bytes(1);
        redactor.register(b"ERR").unwrap();
        let mut record = SdkLoggerProvider::builder()
            .build()
            .logger("severity")
            .create_log_record();
        record.set_severity_text("ERROR");
        record.set_body("ERR body".into());
        redaction::Logs(redactor).emit(&mut record, &Default::default());
        assert_eq!(record.severity_text(), Some("ERROR"));
        assert_eq!(record.body(), Some(&AnyValue::from("[redacted] body")));
    }

    #[test]
    fn short_registered_value_leaves_error_level_intact() {
        crate::redaction::register(b"ERR").unwrap();
        assert_eq!(crate::redaction::redact_bytes(b"ERR"), b"ERR");
        let capture = capture::Capture::default();
        let (dispatch, provider, _spans) = capture.subscriber();
        tracing::dispatcher::with_default(&dispatch, || {
            tracing::error!("short value severity probe ERR")
        });
        provider.force_flush().unwrap();
        let stdout = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
        let logs = capture.1.lock().unwrap().join("\n");
        assert!(stdout.contains(" ERROR "), "{stdout}");
        assert!(
            stdout.contains("short value severity probe ERR"),
            "{stdout}"
        );
        assert!(logs.contains("severity_text: Some(\"ERROR\")"), "{logs}");
        for sink in [&stdout, &logs] {
            assert!(!sink.contains("[redacted]"), "{sink}");
        }
    }

    #[test]
    fn otlp_enabled_truth_table() {
        assert!(!otlp_enabled(None, None));
        assert!(otlp_enabled(Some("http://collector:4318"), None));
        assert!(otlp_enabled(None, Some("key-123")));
        assert!(otlp_enabled(Some("http://collector:4318"), Some("key-123")));
    }

    /// `EnvFilter::new` panics on a malformed directive, and this one only runs
    /// at process start — a typo here takes down every runtime on boot.
    #[test]
    fn default_filter_parses() {
        assert!(!default_filter().to_string().is_empty());
    }

    /// `main.rs` opens the `runtime` span under target `unc`. Without a `unc`
    /// directive the span and the `info!` events in `main.rs` are disabled:
    /// stdout lines lose the `runtime{runtime_id}` prefix and OTLP gets no
    /// `runtime` span.
    #[test]
    fn default_directives_enable_binary_crate_target() {
        use tracing_subscriber::layer::SubscriberExt;

        let subscriber = tracing_subscriber::registry().with(EnvFilter::new(DEFAULT_DIRECTIVES));
        tracing::subscriber::with_default(subscriber, || {
            assert!(!tracing::info_span!(target: "unc", "runtime").is_disabled());
            assert!(tracing::debug_span!(target: "unc", "runtime").is_disabled());
            assert!(!tracing::info_span!(target: "unc_runtime::ws_client", "s").is_disabled());
            assert!(
                !tracing::debug_span!(target: "unc_runtime::adapter::codex", "s").is_disabled()
            );
            assert!(tracing::info_span!(target: "hyper", "s").is_disabled());
        });
    }

    #[test]
    fn auth_headers_unauthenticated_is_empty() {
        assert!(auth_headers(None).is_empty());
    }

    #[test]
    fn auth_headers_injects_authorization_from_hyperdx_key() {
        let h = auth_headers(Some("key-123"));
        assert_eq!(h.len(), 1);
        assert_eq!(h.get("authorization").map(String::as_str), Some("key-123"));
    }
}

/// Scoped capture uses the same field formatter, record writer, bridge and log
/// processor as production. The exporter records what would reach OTLP.
#[cfg(test)]
pub(crate) mod capture {
    use super::*;
    use opentelemetry_sdk::logs::{LogBatch, LogExporter};
    use std::sync::{Arc, OnceLock};

    #[derive(Clone, Debug, Default)]
    pub(crate) struct Capture(pub Arc<Mutex<Vec<u8>>>, pub Arc<Mutex<Vec<String>>>);

    impl std::io::Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl LogExporter for Capture {
        async fn export(&self, batch: LogBatch<'_>) -> opentelemetry_sdk::error::OTelSdkResult {
            self.1
                .lock()
                .unwrap()
                .extend(batch.iter().map(|(record, _)| format!("{record:?}")));
            Ok(())
        }
    }
    impl opentelemetry_sdk::trace::SpanExporter for Capture {
        async fn export(
            &self,
            batch: Vec<opentelemetry_sdk::trace::SpanData>,
        ) -> opentelemetry_sdk::error::OTelSdkResult {
            self.1
                .lock()
                .unwrap()
                .extend(batch.iter().map(|span| format!("{span:?}")));
            Ok(())
        }
    }
    /// Keep a scoped test subscriber from missing events. tracing-core's
    /// single-dispatcher shortcut consults the thread that first registers a
    /// callsite, so an unscoped test thread can cache `never` for a callsite a
    /// scoped capture shares. An inert dispatcher kept for the process lifetime
    /// retains multi-dispatcher interest calculation without installing a
    /// thread or global default subscriber. Call before installing a scoped
    /// subscriber.
    pub(crate) fn retain_multi_dispatcher_interest() {
        static UNSCOPED: OnceLock<tracing::Dispatch> = OnceLock::new();
        UNSCOPED
            .get_or_init(|| tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default()));
    }

    impl Capture {
        pub(crate) fn subscriber(
            &self,
        ) -> (tracing::Dispatch, SdkLoggerProvider, SdkTracerProvider) {
            retain_multi_dispatcher_interest();
            let provider = SdkLoggerProvider::builder()
                .with_log_processor(redaction::Logs::default())
                .with_simple_exporter(self.clone())
                .build();
            let spans = SdkTracerProvider::builder()
                .with_simple_exporter(redaction::Spans(self.clone()))
                .build();
            let tracer = spans.tracer("unc-runtime");
            let writer = self.clone();
            let subscriber = tracing_subscriber::registry()
                .with(
                    tracing_subscriber::fmt::layer()
                        .with_ansi(false)
                        .fmt_fields(redaction::Fields)
                        .with_writer(redaction::WriterFactory(move || writer.clone())),
                )
                .with(tracing_opentelemetry::layer().with_tracer(tracer))
                .with(OpenTelemetryTracingBridge::new(&provider));
            (tracing::Dispatch::new(subscriber), provider, spans)
        }
        pub(crate) fn assert_masked(&self, needle: &str, marker: &str) {
            let stdout = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
            let logs = self.1.lock().unwrap().join("\n");
            for sink in [&stdout, &logs] {
                assert!(sink.contains(marker), "missing {marker}: {sink}");
                assert!(sink.contains("[redacted]"), "missing mask: {sink}");
                assert!(!sink.contains(needle), "secret reached sink: {sink}");
            }
        }
    }
}
