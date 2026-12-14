//! Redact decoded fields and complete records before handing them to log sinks.
use std::{fmt, io, sync::OnceLock, time::Duration};

use opentelemetry::{
    logs::{AnyValue, LogRecord, Logger, LoggerProvider},
    InstrumentationScope,
};
use opentelemetry_sdk::{
    error::OTelSdkResult,
    logs::{LogProcessor, SdkLogRecord, SdkLogger, SdkLoggerProvider},
};
use tracing::field::{Field, Visit};
use tracing_subscriber::{
    field::{RecordFields, VisitOutput},
    fmt::{
        format::{DefaultVisitor, Writer},
        FormatFields, MakeWriter,
    },
};

use crate::redaction::Redactor;

pub(super) fn text(value: &str) -> String {
    redact_text(crate::redaction::global(), value)
}

fn redact_text(redactor: &Redactor, value: &str) -> String {
    String::from_utf8_lossy(&redactor.redact_bytes(value.as_bytes())).into_owned()
}

#[derive(Clone, Copy)]
pub(crate) struct Fields;

impl<'a> FormatFields<'a> for Fields {
    fn format_fields<R: RecordFields>(&self, writer: Writer<'a>, fields: R) -> fmt::Result {
        struct Visitor<'a>(DefaultVisitor<'a>);
        impl Visit for Visitor<'_> {
            fn record_str(&mut self, field: &Field, value: &str) {
                self.0.record_str(field, &text(value));
            }
            fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
                // Display keeps a formatted value from acquiring another layer of escapes.
                self.0
                    .record_debug(field, &tracing::field::display(text(&format!("{value:?}"))));
            }
        }
        let mut visitor = Visitor(DefaultVisitor::new(writer, true));
        fields.record(&mut visitor);
        visitor.0.finish()
    }
}

/// One fmt record can arrive in several writes. Redact the complete record,
/// including target and span names, before the non-blocking stdout queue.
#[derive(Clone)]
pub(crate) struct WriterFactory<W>(pub W);

pub(crate) struct RecordWriter<W: io::Write> {
    inner: W,
    bytes: Vec<u8>,
}

impl<'a, W: MakeWriter<'a>> MakeWriter<'a> for WriterFactory<W> {
    type Writer = RecordWriter<W::Writer>;
    fn make_writer(&'a self) -> Self::Writer {
        RecordWriter {
            inner: self.0.make_writer(),
            bytes: Vec::new(),
        }
    }
}

impl<W: io::Write> io::Write for RecordWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<W: io::Write> Drop for RecordWriter<W> {
    fn drop(&mut self) {
        let _ = self
            .inner
            .write_all(&crate::redaction::global().redact_bytes(&self.bytes));
    }
}

fn any(redactor: &Redactor, value: &AnyValue) -> AnyValue {
    match value {
        AnyValue::String(value) => redact_text(redactor, value.as_str()).into(),
        AnyValue::Bytes(value) => AnyValue::Bytes(Box::new(redactor.redact_bytes(value))),
        AnyValue::ListAny(values) => AnyValue::ListAny(Box::new(
            values.iter().map(|value| any(redactor, value)).collect(),
        )),
        AnyValue::Map(values) => AnyValue::Map(Box::new(
            values
                .iter()
                .map(|(k, v)| (redact_text(redactor, k.as_str()).into(), any(redactor, v)))
                .collect(),
        )),
        AnyValue::Int(value) => scalar(redactor, value.to_string(), AnyValue::Int(*value)),
        AnyValue::Double(value) => scalar(redactor, value.to_string(), AnyValue::Double(*value)),
        AnyValue::Boolean(value) => scalar(redactor, value.to_string(), AnyValue::Boolean(*value)),
        _ => value.clone(),
    }
}

fn scalar(redactor: &Redactor, value: String, original: AnyValue) -> AnyValue {
    let safe = redact_text(redactor, &value);
    if safe == value {
        original
    } else {
        safe.into()
    }
}

/// This processor must precede every exporting log processor. Rebuilding the
/// record also redacts attribute keys, which the SDK exposes as read-only.
#[derive(Debug)]
pub(crate) struct Logs(pub(crate) Redactor);

impl Default for Logs {
    fn default() -> Self {
        Self(crate::redaction::global().clone())
    }
}

impl LogProcessor for Logs {
    fn emit(&self, record: &mut SdkLogRecord, _: &InstrumentationScope) {
        static EMPTY_LOGGER: OnceLock<SdkLogger> = OnceLock::new();
        let mut safe = EMPTY_LOGGER
            .get_or_init(|| SdkLoggerProvider::builder().build().logger("redaction"))
            .create_log_record();
        let text = |value: &str| redact_text(&self.0, value);
        if let Some(name) = record.event_name() {
            safe.set_event_name(if text(name) == name {
                name
            } else {
                "[REDACTED]"
            });
        }
        if let Some(target) = record.target() {
            safe.set_target(text(target));
        }
        if let Some(ts) = record.timestamp() {
            safe.set_timestamp(ts);
        }
        if let Some(ts) = record.observed_timestamp() {
            safe.set_observed_timestamp(ts);
        }
        if let Some(severity) = record.severity_number() {
            safe.set_severity_number(severity);
        }
        // The static level name, never runtime data.
        if let Some(severity) = record.severity_text() {
            safe.set_severity_text(severity);
        }
        if let Some(cx) = record.trace_context() {
            safe.set_trace_context(cx.trace_id, cx.span_id, cx.trace_flags);
        }
        if let Some(body) = record.body() {
            safe.set_body(any(&self.0, body));
        }
        safe.add_attributes(
            record
                .attributes_iter()
                .map(|(key, value)| (text(key.as_str()), any(&self.0, value))),
        );
        *record = safe;
    }
    fn force_flush(&self) -> OTelSdkResult {
        Ok(())
    }
    fn shutdown_with_timeout(&self, _: Duration) -> OTelSdkResult {
        Ok(())
    }
}

#[derive(Debug)]
pub(super) struct Spans<E>(pub E);

fn attributes(values: &mut [opentelemetry::KeyValue]) {
    for value in values {
        value.key = text(value.key.as_str()).into();
        match &mut value.value {
            opentelemetry::Value::String(s) => *s = text(s.as_str()).into(),
            opentelemetry::Value::Array(opentelemetry::Array::String(values)) => {
                for s in values {
                    *s = text(s.as_str()).into();
                }
            }
            _ => {
                let rendered = value.value.to_string();
                let safe = text(&rendered);
                if safe != rendered {
                    value.value = safe.into();
                }
            }
        }
    }
}

impl<E: opentelemetry_sdk::trace::SpanExporter> opentelemetry_sdk::trace::SpanExporter
    for Spans<E>
{
    async fn export(&self, mut batch: Vec<opentelemetry_sdk::trace::SpanData>) -> OTelSdkResult {
        for span in &mut batch {
            span.name = text(&span.name).into();
            attributes(&mut span.attributes);
            for event in &mut span.events.events {
                event.name = text(&event.name).into();
                attributes(&mut event.attributes);
            }
            for link in &mut span.links.links {
                attributes(&mut link.attributes);
            }
            if let opentelemetry::trace::Status::Error { description } = &mut span.status {
                *description = text(description).into();
            }
        }
        self.0.export(batch).await
    }
    fn set_resource(&mut self, resource: &opentelemetry_sdk::Resource) {
        self.0.set_resource(resource);
    }
    fn shutdown_with_timeout(&self, timeout: Duration) -> OTelSdkResult {
        self.0.shutdown_with_timeout(timeout)
    }
    fn force_flush(&self) -> OTelSdkResult {
        self.0.force_flush()
    }
}
