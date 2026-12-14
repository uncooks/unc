//! On-disk recording of an agent's PTY output in [asciinema cast v2] format.
//!
//! The recorder is tapped into the PTY reader loop (`super::PtySession`), not
//! into the browser-facing `PtyOutput` fan-out: the reader loop runs for the
//! whole life of the process (it feeds state detection), so a recording made
//! there covers the entire session rather than only the window someone watched.
//!
//! [asciinema cast v2]: https://docs.asciinema.org/manual/asciicast/v2/
//!
//! # Format
//!
//! One JSON value per line. The first line is the header object; every
//! subsequent line is a three-element array `[<elapsed secs>, "o", "<data>"]`.
//!
//! ```text
//! {"version":2,"width":250,"height":50,"timestamp":1755648000,"env":{"TERM":"xterm-256color"}}
//! [0.031253, "o", "hello\r\n"]
//! ```
//!
//! # Why this file is not inside the worktree
//!
//! It lives in the private per-agent runtime dir (`<repos>/runtime/<id>/`).
//! Anything under the worktree would show up in the agent's own `git status`
//! and end up in its commits.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// File name of a PTY recording inside an agent's artifacts dir.
pub const RECORDING_FILE_NAME: &str = "pty-recording.cast";

/// Default cap on the recording size, overridable with
/// `UNC_PTY_RECORDING_MAX_BYTES`. A pathological agent (progress spinners,
/// `yes`, a runaway build) can emit gigabytes of PTY traffic; the recording is
/// a convenience artifact, not an audit log, so it is bounded.
pub const DEFAULT_MAX_BYTES: u64 = 16 * 1024 * 1024;

/// Env var overriding [`DEFAULT_MAX_BYTES`].
pub const MAX_BYTES_ENV: &str = "UNC_PTY_RECORDING_MAX_BYTES";

/// How often the `BufWriter` is pushed to disk while output keeps arriving.
/// A crashed runtime therefore loses at most this much tail; a clean drop
/// flushes unconditionally.
const FLUSH_INTERVAL: Duration = Duration::from_millis(500);

/// Path of the PTY recording for an agent whose artifacts dir is `artifacts_dir`.
///
/// Deliberately takes the directory rather than an agent handle: the export
/// path must work for an agent whose process has already exited, when there is
/// no handle left to ask.
pub fn pty_recording_path_for(artifacts_dir: &Path) -> PathBuf {
    artifacts_dir.join(RECORDING_FILE_NAME)
}

/// Read the configured size cap from the environment, falling back to
/// [`DEFAULT_MAX_BYTES`] when unset or unparsable.
pub fn max_bytes_from_env() -> u64 {
    std::env::var(MAX_BYTES_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(DEFAULT_MAX_BYTES)
}

/// Appends asciinema cast v2 events for one PTY session.
///
/// Every method is infallible from the caller's point of view: a write error
/// drops the writer and turns the recorder into a no-op rather than
/// interfering with the agent, which must keep running.
pub struct PtyRecorder {
    writer: Option<BufWriter<File>>,
    start: Instant,
    last_flush: Instant,
    /// Bytes written to the file so far (header included).
    written: u64,
    max_bytes: u64,
    truncated: bool,
    /// Trailing bytes of the previous chunk that form an INCOMPLETE UTF-8
    /// sequence. PTY reads are byte-sliced at an arbitrary offset, so a
    /// multi-byte character routinely straddles two chunks; carrying the tail
    /// keeps the recording valid instead of emitting two mojibake halves.
    pending: Vec<u8>,
}

impl PtyRecorder {
    /// Create (truncating any previous file) the recording at `path` and write
    /// the cast header.
    ///
    /// A respawn of the same agent id overwrites the previous incarnation's
    /// recording — the recording tracks the currently/most recently running
    /// process, matching how the artifacts dir is provisioned per process.
    pub fn create(
        path: &Path,
        cols: u16,
        rows: u16,
        term: &str,
        max_bytes: u64,
    ) -> std::io::Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = File::create(path)?;
        let mut writer = BufWriter::new(file);
        let header = serde_json::json!({
            "version": 2,
            "width": cols,
            "height": rows,
            "timestamp": SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
            "env": { "TERM": term },
        });
        let line = format!("{header}\n");
        writer.write_all(line.as_bytes())?;
        // Flush the header immediately: a session that produces no output for a
        // while would otherwise leave a zero-byte file that no player accepts.
        writer.flush()?;
        let now = Instant::now();
        Ok(Self {
            writer: Some(writer),
            start: now,
            last_flush: now,
            written: line.len() as u64,
            max_bytes,
            truncated: false,
            pending: Vec::new(),
        })
    }

    /// `true` once the size cap was hit and appending stopped.
    pub fn truncated(&self) -> bool {
        self.truncated
    }

    /// Record one raw PTY chunk.
    pub fn record(&mut self, chunk: &[u8]) {
        self.record_at(chunk, Instant::now());
    }

    /// Record with the timestamp captured by the PTY reader.
    pub fn record_at(&mut self, chunk: &[u8], observed_at: Instant) {
        if self.writer.is_none() || chunk.is_empty() {
            return;
        }
        let text = self.decode(chunk);
        if text.is_empty() {
            return;
        }
        self.write_event(&text, observed_at);
    }

    /// Turn `chunk` (plus any carried-over partial sequence) into valid UTF-8,
    /// stashing a trailing incomplete sequence for the next call and dropping
    /// genuinely invalid bytes.
    fn decode(&mut self, chunk: &[u8]) -> String {
        let buf: Vec<u8> = if self.pending.is_empty() {
            chunk.to_vec()
        } else {
            let mut b = std::mem::take(&mut self.pending);
            b.extend_from_slice(chunk);
            b
        };

        let mut out = String::with_capacity(buf.len());
        let mut rest = &buf[..];
        loop {
            match std::str::from_utf8(rest) {
                Ok(s) => {
                    out.push_str(s);
                    break;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    // SAFETY-equivalent: `valid_up_to` is by definition a valid
                    // UTF-8 boundary, so this cannot fail.
                    out.push_str(std::str::from_utf8(&rest[..valid]).unwrap_or(""));
                    match e.error_len() {
                        // Genuinely invalid bytes: drop them (lossy) and keep
                        // decoding what follows.
                        Some(bad) => rest = &rest[valid + bad..],
                        // Truncated sequence at the very end: carry it into the
                        // next chunk, where the remaining bytes will arrive.
                        None => {
                            self.pending.extend_from_slice(&rest[valid..]);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    fn write_event(&mut self, text: &str, observed_at: Instant) {
        let elapsed = observed_at
            .saturating_duration_since(self.start)
            .as_secs_f64();
        let Ok(mut line) = serde_json::to_string(&(elapsed, "o", text)) else {
            return;
        };
        line.push('\n');
        self.append(&line);
        if !self.truncated && self.written >= self.max_bytes {
            let marker = format!(
                "\r\n[unc: recording truncated at {} bytes]\r\n",
                self.max_bytes
            );
            if let Ok(mut last) = serde_json::to_string(&(elapsed, "o", marker)) {
                last.push('\n');
                self.append(&last);
            }
            self.truncated = true;
            self.flush();
            // Stop appending; the file stays open only so `flush`/`drop` remain
            // safe no-ops.
            self.writer = None;
        }
        self.maybe_flush();
    }

    fn append(&mut self, line: &str) {
        let Some(writer) = self.writer.as_mut() else {
            return;
        };
        if let Err(e) = writer.write_all(line.as_bytes()) {
            tracing::warn!("pty recording write failed, stopping recorder: {e}");
            self.writer = None;
            return;
        }
        self.written = self.written.saturating_add(line.len() as u64);
    }

    fn maybe_flush(&mut self) {
        if self.last_flush.elapsed() >= FLUSH_INTERVAL {
            self.flush();
        }
    }

    /// Push buffered bytes to the file. Safe to call after the recorder has
    /// stopped.
    pub fn flush(&mut self) {
        if let Some(writer) = self.writer.as_mut() {
            let _ = writer.flush();
        }
        self.last_flush = Instant::now();
    }
}

impl Drop for PtyRecorder {
    fn drop(&mut self) {
        self.flush();
    }
}

/// Async admission to a dedicated recording thread. The queue holds at most
/// 8 MiB of raw bytes, in chunks of at most 4096 bytes.
pub struct RecordingWriter {
    chunks: tokio::sync::mpsc::Sender<(Instant, Vec<u8>)>,
    closed: tokio::sync::oneshot::Receiver<()>,
}
impl RecordingWriter {
    pub async fn start(
        path: PathBuf,
        cols: u16,
        rows: u16,
        term: String,
        max_bytes: u64,
    ) -> std::io::Result<Self> {
        let (chunks, mut receiver) =
            tokio::sync::mpsc::channel::<(Instant, Vec<u8>)>(8 * 1024 * 1024 / 4096);
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let (closed_tx, closed) = tokio::sync::oneshot::channel();
        let span = tracing::Span::current();
        std::thread::Builder::new()
            .name("pty-recorder".into())
            .spawn(move || {
                let _span = span.enter();
                let mut recorder = match PtyRecorder::create(&path, cols, rows, &term, max_bytes) {
                    Ok(recorder) => recorder,
                    Err(error) => {
                        let _ = ready_tx.send(Err(error));
                        return;
                    }
                };
                if ready_tx.send(Ok(())).is_err() {
                    return;
                }
                while let Some((at, chunk)) = receiver.blocking_recv() {
                    recorder.record_at(&chunk, at);
                }
                drop(recorder);
                let _ = closed_tx.send(());
            })?;
        ready_rx
            .await
            .map_err(|_| std::io::Error::other("recording thread exited during creation"))??;
        Ok(Self { chunks, closed })
    }

    pub async fn record(&self, chunk: &[u8], observed_at: Instant) {
        for part in chunk.chunks(4096) {
            if self
                .chunks
                .send((observed_at, part.to_vec()))
                .await
                .is_err()
            {
                break;
            }
        }
    }

    /// Drain all accepted bytes and flush before reporting close.
    pub async fn close(self) {
        drop(self.chunks);
        let _ = self.closed.await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn threaded_writer_drains_and_preserves_read_timestamps() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recording.cast");
        let writer =
            RecordingWriter::start(path.clone(), 250, 50, "xterm".into(), DEFAULT_MAX_BYTES)
                .await
                .unwrap();
        let first_at = Instant::now();
        writer.record(b"first", first_at).await;
        writer
            .record(b"second", first_at + Duration::from_millis(10))
            .await;
        let large = vec![b'x'; 20_000];
        writer
            .record(&large, first_at + Duration::from_millis(20))
            .await;
        writer.close().await;
        let lines = read_lines(&path);
        let events: Vec<serde_json::Value> = lines
            .iter()
            .skip(1)
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let delta = events[1][0].as_f64().unwrap() - events[0][0].as_f64().unwrap();
        assert!((delta - 0.01).abs() < 0.000001);
        let text: String = events
            .iter()
            .map(|event| event[2].as_str().unwrap())
            .collect();
        assert_eq!(
            text,
            format!("firstsecond{}", String::from_utf8(large).unwrap())
        );
    }

    fn read_lines(path: &Path) -> Vec<String> {
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn header_has_cast_v2_shape() {
        let dir = tempfile::tempdir().unwrap();
        let path = pty_recording_path_for(dir.path());
        {
            let _rec =
                PtyRecorder::create(&path, 250, 50, "xterm-256color", DEFAULT_MAX_BYTES).unwrap();
        }
        assert_eq!(path.file_name().unwrap(), "pty-recording.cast");
        let lines = read_lines(&path);
        let header: serde_json::Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(header["version"], 2);
        assert_eq!(header["width"], 250);
        assert_eq!(header["height"], 50);
        assert_eq!(header["env"]["TERM"], "xterm-256color");
        assert!(header["timestamp"].as_u64().unwrap() > 1_600_000_000);
    }

    #[test]
    fn event_line_is_a_three_element_array() {
        let dir = tempfile::tempdir().unwrap();
        let path = pty_recording_path_for(dir.path());
        {
            let mut rec = PtyRecorder::create(&path, 80, 24, "dumb", DEFAULT_MAX_BYTES).unwrap();
            rec.record(b"hi \x1b[31mred\x1b[0m\r\n");
        }
        let lines = read_lines(&path);
        assert_eq!(lines.len(), 2);
        let ev: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
        let arr = ev.as_array().unwrap();
        assert_eq!(arr.len(), 3);
        assert!(arr[0].as_f64().unwrap() >= 0.0);
        assert_eq!(arr[1], "o");
        assert_eq!(arr[2], "hi \u{1b}[31mred\u{1b}[0m\r\n");
    }

    #[test]
    fn chunk_split_mid_utf8_sequence_reassembles_across_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = pty_recording_path_for(dir.path());
        // "é" is 0xC3 0xA9; "✓" is 0xE2 0x9C 0x93. Split both across the seam.
        let full = "aé✓b".as_bytes().to_vec();
        let split = 2; // 'a' + first byte of 'é'
        {
            let mut rec = PtyRecorder::create(&path, 80, 24, "dumb", DEFAULT_MAX_BYTES).unwrap();
            rec.record(&full[..split]);
            rec.record(&full[split..]);
        }
        let lines = read_lines(&path);
        let texts: Vec<String> = lines[1..]
            .iter()
            .map(|l| {
                serde_json::from_str::<serde_json::Value>(l).unwrap()[2]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(texts.concat(), "aé✓b");
        // The first event must not contain a replacement char for the half 'é'.
        assert!(!texts[0].contains('\u{fffd}'));
        assert_eq!(texts[0], "a");
    }

    #[test]
    fn invalid_bytes_are_dropped_not_carried() {
        let dir = tempfile::tempdir().unwrap();
        let path = pty_recording_path_for(dir.path());
        {
            let mut rec = PtyRecorder::create(&path, 80, 24, "dumb", DEFAULT_MAX_BYTES).unwrap();
            rec.record(&[b'a', 0xFF, 0xFE, b'b']);
        }
        let lines = read_lines(&path);
        let ev: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
        assert_eq!(ev[2], "ab");
    }

    #[test]
    fn truncation_marker_fires_at_the_cap() {
        let dir = tempfile::tempdir().unwrap();
        let path = pty_recording_path_for(dir.path());
        let cap = 200_u64;
        let mut rec = PtyRecorder::create(&path, 80, 24, "dumb", cap).unwrap();
        for _ in 0..50 {
            rec.record(b"0123456789");
        }
        assert!(rec.truncated());
        drop(rec);

        let lines = read_lines(&path);
        let last: serde_json::Value = serde_json::from_str(lines.last().unwrap()).unwrap();
        assert_eq!(
            last[2],
            format!("\r\n[unc: recording truncated at {cap} bytes]\r\n")
        );
        // Nothing was appended after the marker.
        let payloads: Vec<&str> = lines[1..].iter().map(|l| l.as_str()).collect();
        assert!(payloads.len() < 51);
    }

    #[test]
    fn max_bytes_from_env_falls_back_to_the_default() {
        // The env var is process-global; only assert the fallback branch, which
        // is what every test process without the var set exercises.
        if std::env::var(MAX_BYTES_ENV).is_err() {
            assert_eq!(max_bytes_from_env(), DEFAULT_MAX_BYTES);
        }
    }
}
