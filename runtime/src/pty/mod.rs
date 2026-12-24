pub mod output_parser;
pub mod recorder;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use pty_process::{Command as PtyCommand, OwnedWritePty, Size};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Child;
use tokio::sync::mpsc;

use crate::pty::recorder::RecordingWriter;
use crate::types::{Result, SpawnError};

/// Rows of the allocated PTY. The detector's vt100 parser must use the same
/// size, and so must the asciinema header written by [`recorder`].
pub const PTY_ROWS: u16 = 50;
/// Columns of the allocated PTY. Wide so TUI apps produce fewer line wraps.
pub const PTY_COLS: u16 = 250;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReaderEnd {
    Eof,
    ReadError {
        kind: std::io::ErrorKind,
        errno: Option<i32>,
    },
}

/// Write side + child after the read half is owned by the output pump task.
pub struct PtySession {
    pub write: OwnedWritePty,
    pub child: Child,
    reader_end: Arc<OnceLock<ReaderEnd>>,
    /// The geometry the PTY currently has. A viewer's terminal dialog resizes
    /// it to whatever that browser window is, and the supervisor puts it back
    /// when the last viewer leaves — so the same size is set twice routinely,
    /// and every `TIOCSWINSZ` costs the child a `SIGWINCH` and a full repaint.
    size: (u16, u16),
    /// The `TZ` the child was launched with, `None` when it has none. The
    /// agent CLI prints some reset times in its local zone without naming
    /// it, and a launch override can make that zone differ from the
    /// runtime's.
    child_tz: Option<String>,
}

/// The `TZ` a child sees: overrides apply in order over the base environment
/// (`cmd.env` per pair), so the last override wins.
fn effective_tz<K: AsRef<std::ffi::OsStr>, V: AsRef<std::ffi::OsStr>>(
    base: impl IntoIterator<Item = (K, V)>,
    overrides: &[(String, crate::kbs::SecretString)],
) -> Option<String> {
    overrides
        .iter()
        .rev()
        .find(|(k, _)| k == "TZ")
        .map(|(_, v)| AsRef::<str>::as_ref(v).to_owned())
        .or_else(|| {
            base.into_iter()
                .filter(|(k, _)| k.as_ref() == "TZ")
                .last()
                .and_then(|(_, v)| v.as_ref().to_str().map(str::to_owned))
        })
}

impl PtySession {
    /// The `TZ` this child was launched with.
    pub fn child_tz(&self) -> Option<&str> {
        self.child_tz.as_deref()
    }

    /// Spawn `program` with `args`, optional `cwd` and env overrides.
    /// Starts a background task that forwards PTY output to the returned receiver.
    pub async fn spawn(
        program: impl AsRef<Path>,
        args: &[String],
        cwd: Option<&Path>,
        env: &[(String, crate::kbs::SecretString)],
    ) -> Result<(Self, mpsc::Receiver<Vec<u8>>)> {
        Self::spawn_recorded(
            program,
            args,
            cwd,
            env,
            None,
            &crate::sandbox::Restriction::None,
        )
        .await
    }

    /// Like [`PtySession::spawn`], but additionally records every byte the
    /// child writes to `recording_path` as an asciinema cast v2 file.
    ///
    /// The recording is unconditional for the life of the process — it is NOT
    /// gated on a browser being attached to the PTY stream, because the reader
    /// loop that feeds it runs continuously for state detection anyway. A
    /// recorder that cannot be created is logged and skipped; recording is
    /// never allowed to fail a spawn.
    ///
    /// `sandbox` is the Landlock domain the child enters before `exec`.
    pub async fn spawn_recorded(
        program: impl AsRef<Path>,
        args: &[String],
        cwd: Option<&Path>,
        env: &[(String, crate::kbs::SecretString)],
        recording_path: Option<PathBuf>,
        sandbox: &crate::sandbox::Restriction,
    ) -> Result<(Self, mpsc::Receiver<Vec<u8>>)> {
        Ok(Self::spawn_recorded_if(
            program,
            args,
            cwd,
            env,
            recording_path,
            sandbox,
            || Some(()),
        )
        .await?
        .expect("unconditional PTY launch"))
    }

    /// The caller can fence the actual synchronous spawn without holding its
    /// guard while the recording is opened.
    pub(crate) async fn spawn_recorded_if<G>(
        program: impl AsRef<Path>,
        args: &[String],
        cwd: Option<&Path>,
        env: &[(String, crate::kbs::SecretString)],
        recording_path: Option<PathBuf>,
        sandbox: &crate::sandbox::Restriction,
        admit: impl FnOnce() -> Option<G>,
    ) -> Result<Option<(Self, mpsc::Receiver<Vec<u8>>)>> {
        // pty-process 0.5: `open()` returns `(Pty, Pts)` together (replaces
        // `Pty::new()` + `pty.pts()`). On macOS the pts must exist before
        // TIOCSWINSZ works on the master — `open()` preserves that ordering.
        let (pty, pts) = pty_process::open().map_err(|e| {
            tracing::error!("PTY openpt failed: {e}");
            SpawnError::PtyAllocationFailed(e.to_string())
        })?;

        // Wide terminal so TUI apps produce fewer line wraps.
        // The detector's vt100 parser must use the same size.
        pty.resize(Size::new(PTY_ROWS, PTY_COLS)).map_err(|e| {
            tracing::error!("PTY resize failed: {e}");
            SpawnError::PtyAllocationFailed(e.to_string())
        })?;

        // pty-process 0.5 `Command` builder methods consume `self`; chain them.
        // A Claude Code child that inherits `CLAUDE_CODE_CHILD_SESSION` from a
        // runtime started inside a Claude session turns transcript saving
        // off, so the JSONL tailer never finds a session.
        let mut cmd = PtyCommand::new(program.as_ref())
            .args(args)
            .env_clear()
            .envs(crate::agent_env::agent_base_env(&[]))
            .env_remove("UNC_AGENT_TMP_DIR")
            .env_remove("UNC_ARTIFACTS_DIR")
            .env_remove("CLAUDE_CODE_CHILD_SESSION");
        if let Some(d) = cwd {
            cmd = cmd.current_dir(d);
        }
        for (k, v) in env {
            cmd = cmd.env(k, v);
        }
        // Every PTY child is a harness CLI: the agent or the usage probe.
        // pty-process keeps one `pre_exec`, so the tier wraps the sandbox hook.
        let hook = crate::priority::Tier::Harness.compose(sandbox.hook());
        // SAFETY: the hook makes only async-signal-safe syscalls.
        cmd = unsafe { cmd.pre_exec(hook) };

        // `spawn` now takes the pts by value.
        let child = {
            let Some(_permit) = admit() else {
                return Ok(None);
            };
            cmd.spawn(pts).map_err(|e| {
                tracing::error!("PTY cmd.spawn failed: {e}");
                SpawnError::PtyAllocationFailed(e.to_string())
            })?
        };
        let recorder = if let Some(path) = recording_path {
            let term = env
                .iter()
                .find(|(k, _)| k == "TERM")
                .map(|(_, v)| v.to_string())
                .unwrap_or_else(|| "xterm-256color".into());
            match RecordingWriter::start(
                path.clone(),
                PTY_COLS,
                PTY_ROWS,
                term,
                recorder::max_bytes_from_env(),
            )
            .await
            {
                Ok(recorder) => Some(recorder),
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "PTY recording disabled");
                    None
                }
            }
        } else {
            None
        };

        let (read, write) = pty.into_split();
        let (tx, rx) = mpsc::channel(64);
        let reader_end = Arc::default();
        Self::spawn_output_reader(read, tx, recorder, Arc::clone(&reader_end));
        Ok(Some((
            Self {
                write,
                child,
                reader_end,
                size: (PTY_ROWS, PTY_COLS),
                child_tz: effective_tz(crate::agent_env::agent_base_env(&[]), env),
            },
            rx,
        )))
    }

    /// The single tap point for PTY output: everything downstream (screen
    /// parser, state detection, `PtyOutput` fan-out) reads from `tx`, and the
    /// recorder sits on the same bytes before they are forwarded.
    fn spawn_output_reader(
        mut read: pty_process::OwnedReadPty,
        tx: mpsc::Sender<Vec<u8>>,
        recorder: Option<RecordingWriter>,
        reader_end: Arc<OnceLock<ReaderEnd>>,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            loop {
                match read.read(&mut buf).await {
                    Ok(0) => {
                        let _ = reader_end.set(ReaderEnd::Eof);
                        break;
                    }
                    Ok(n) => {
                        let observed_at = std::time::Instant::now();
                        if let Some(rec) = recorder.as_ref() {
                            rec.record(&buf[..n], observed_at).await;
                        }
                        if tx.send(buf[..n].to_vec()).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = reader_end.set(ReaderEnd::ReadError {
                            kind: e.kind(),
                            errno: e.raw_os_error(),
                        });
                        break;
                    }
                }
            }
            if let Some(recorder) = recorder {
                recorder.close().await;
            }
        })
    }

    pub(crate) fn reader_end(&self) -> Option<ReaderEnd> {
        self.reader_end.get().copied()
    }

    pub async fn write_all(&mut self, data: &[u8]) -> std::io::Result<()> {
        self.write.write_all(data).await?;
        self.write.flush().await
    }

    pub async fn send_interrupt(&mut self) -> std::io::Result<()> {
        self.write_all(&[0x03]).await
    }

    /// Resize the PTY, unless it already has that geometry.
    pub fn resize(&mut self, rows: u16, cols: u16) -> std::io::Result<()> {
        if self.size == (rows, cols) {
            return Ok(());
        }
        self.write
            .resize(Size::new(rows, cols))
            .map_err(std::io::Error::other)?;
        self.size = (rows, cols);
        Ok(())
    }

    /// The geometry the PTY currently has.
    pub fn size(&self) -> (u16, u16) {
        self.size
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::priority::{current_nice, nice_of, HARNESS_NICE};

    #[tokio::test]
    async fn agent_env_pty_excludes_runtime_secret_and_preserves_rust_tools() {
        const NAME: &str = "UNC_TEST_PTY_HOST_SECRET_1202";
        std::env::set_var(NAME, "host-secret");
        let script = format!("test -z \"${{{NAME}+set}}\" && test -n \"$PATH\" && test -n \"$HOME\" && rustc --version");
        let (mut session, mut rx) = PtySession::spawn("/bin/sh", &["-c".into(), script], None, &[])
            .await
            .unwrap();
        std::env::remove_var(NAME);
        let mut bytes = vec![];
        while let Some(chunk) = rx.recv().await {
            bytes.extend(chunk);
        }
        assert!(
            session.reader_end().is_some(),
            "channel closure publishes the reader outcome"
        );
        assert!(session.child.wait().await.unwrap().success());
        assert!(String::from_utf8_lossy(&bytes).contains("rustc "));
    }

    #[test]
    fn effective_tz_prefers_the_last_override_over_the_base_env() {
        let base = [("TZ", "UTC"), ("PATH", "/bin")];
        assert_eq!(effective_tz(base, &[]).as_deref(), Some("UTC"));
        let overrides = [
            ("TZ".to_string(), "Europe/Berlin".into()),
            ("LANG".to_string(), "C".into()),
            ("TZ".to_string(), "Europe/Istanbul".into()),
        ];
        assert_eq!(
            effective_tz(base, &overrides).as_deref(),
            Some("Europe/Istanbul")
        );
        assert_eq!(effective_tz([("PATH", "/bin")], &[]), None);
    }

    #[tokio::test]
    async fn a_pty_child_runs_at_the_harness_nice() {
        let (mut session, _rx) = PtySession::spawn("sleep", &["5".to_string()], None, &[])
            .await
            .expect("spawn sleep");
        let pid = session.child.id().expect("pid");
        let nice = nice_of(pid);
        let _ = session.child.kill().await;
        // An unprivileged child cannot go below its parent's nice.
        assert_eq!(nice, Some(current_nice().max(HARNESS_NICE)));
    }
}
