//! Thread-local capture of formatted tracing output for log assertions.
use std::sync::{Arc, Mutex};

#[derive(Clone, Default)]
pub(crate) struct CapturedLogs(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for CapturedLogs {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A scoped dispatcher that is never dropped. tracing-core caches a callsite's
/// interest from the registering thread's own default whenever at most one
/// scoped dispatcher is alive; a callsite first hit on a thread without a
/// capture then reads as never-enabled and its events are lost to every
/// capture. With this one always alive, interest is computed from all live
/// dispatchers.
static KEEPALIVE: std::sync::OnceLock<tracing::Dispatch> = std::sync::OnceLock::new();

impl CapturedLogs {
    /// Capture this thread's events until the guard drops.
    pub(crate) fn start() -> (Self, tracing::subscriber::DefaultGuard) {
        KEEPALIVE
            .get_or_init(|| tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default()));
        let logs = Self::default();
        let writer = logs.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::INFO)
            .with_writer(move || writer.clone())
            .finish();
        (logs, tracing::subscriber::set_default(subscriber))
    }

    /// Captured lines containing `message`.
    pub(crate) fn lines(&self, message: &str) -> Vec<String> {
        String::from_utf8_lossy(&self.0.lock().unwrap())
            .lines()
            .filter(|line| line.contains(message))
            .map(str::to_owned)
            .collect()
    }
}
