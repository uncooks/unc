//! The accepted half of `CleanWorktree`: run the project's cleanup command, and
//! when container-owned directories stopped it, take them back and run it once
//! more.
use super::*;
use crate::docker::reclaim::ForeignDir;
use crate::safe_remove::PinnedRoot;
use crate::timing::{ExitedLeader, LeaderExit, PIPE_DRAIN_GRACE};
use std::path::{Path, PathBuf};
use std::sync::Mutex as StdMutex;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

/// How much raw stderr is kept in memory to report a failure from.
const STDERR_CAPTURE_BYTES: usize = 64 * 1024;
/// How much of it a failure shows. The exit status goes in front, and both have
/// to fit `OPERATION_ERROR_BYTES`.
const STDERR_REPORT_BYTES: usize = 1536;

/// Finding and taking back container-owned directories in a worktree. A
/// non-root test cannot create one, so tests bring their own.
pub(super) trait Recovery: Send + Sync {
    /// The first directory another uid owns, if this runtime can take it back.
    fn find(&self, target: &Target) -> std::io::Result<Option<ForeignDir>>;
    fn take_back(&self, target: &Target) -> std::result::Result<(), String>;
}

pub(super) struct InstalledReclaimer;
impl Recovery for InstalledReclaimer {
    fn find(&self, target: &Target) -> std::io::Result<Option<ForeignDir>> {
        target
            .worktrees
            .find_reclaimable(&target.relative, target.identity)
    }
    fn take_back(&self, target: &Target) -> std::result::Result<(), String> {
        target
            .worktrees
            .reclaim_foreign(&target.relative, target.identity)
    }
}

/// The admitted worktree, by the identity it had at admission.
#[derive(Clone)]
pub(super) struct Target {
    pub worktrees: PinnedRoot,
    pub relative: PathBuf,
    pub identity: (u64, u64),
}

/// The end of a command's raw stderr. Never logged or sent as is.
#[derive(Default)]
struct Capture {
    bytes: Vec<u8>,
    overflowed: bool,
}

impl Capture {
    fn push(&mut self, bytes: &[u8]) {
        self.bytes.extend_from_slice(bytes);
        if self.bytes.len() > 2 * STDERR_CAPTURE_BYTES {
            self.cut();
        }
    }

    fn cut(&mut self) {
        let excess = self.bytes.len().saturating_sub(STDERR_CAPTURE_BYTES);
        if excess > 0 {
            self.bytes.drain(..excess);
            self.overflowed = true;
        }
    }

    /// The text to report, with every match of `redactors` masked.
    fn report(&mut self, redactors: &[&crate::redaction::Redactor]) -> String {
        self.cut();
        crate::types::captured_output_diagnostic(
            &self.bytes,
            self.overflowed,
            redactors,
            STDERR_REPORT_BYTES,
        )
    }
}

/// A started cleanup command, leading its own process group.
pub(super) struct CleanChild {
    child: tokio::process::Child,
    exits: LeaderExit,
    pub pgid: i32,
    /// `None` once nothing can be reported from it any more.
    capture: Arc<StdMutex<Option<Capture>>>,
    drained: tokio::task::JoinHandle<()>,
}

impl CleanChild {
    pub fn spawn(command: &str, worktree: &Path, repos_dir: &Path) -> std::io::Result<Self> {
        let mut cmd = crate::sandbox::tokio_tool_command("sh");
        cmd.env_clear().envs(crate::agent_env::agent_base_env(
            crate::agent_env::configured_passthrough(),
        ));
        cmd.envs(crate::agent_env::mise_trust(Some(repos_dir)));
        cmd.arg("-c")
            .arg(command)
            .current_dir(worktree)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .stdin(std::process::Stdio::null());
        // SAFETY: `setsid` is async-signal-safe and does not touch parent
        // state. It makes the child a group leader so a canceller can kill the
        // whole tree, not just `sh`.
        unsafe {
            cmd.pre_exec(|| {
                nix::unistd::setsid()
                    .map(|_| ())
                    .map_err(std::io::Error::other)
            });
        }
        let exits = LeaderExit::new()?;
        let mut child = cmd.spawn()?;
        // After `setsid` the child leads its own group, so pgid == pid and one
        // signal reaches everything the command spawns.
        let pgid = child
            .id()
            .ok_or_else(|| std::io::Error::other("child has no pid"))? as i32;
        let mut stderr = child.stderr.take().expect("piped stderr");
        let capture = Arc::new(StdMutex::new(Some(Capture::default())));
        let sink = capture.clone();
        // Reads until the pipe closes, also when the output is only discarded:
        // a background job left behind must not die writing to a closed pipe.
        let drained = tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut chunk = [0; 8192];
            while let Ok(n @ 1..) = stderr.read(&mut chunk).await {
                if let Some(capture) = sink.lock().unwrap().as_mut() {
                    capture.push(&chunk[..n]);
                }
            }
        });
        Ok(Self {
            child,
            exits,
            pgid,
            capture,
            drained,
        })
    }

    fn kill_group(&self) {
        crate::dev_server::send_pgroup_signal(self.pgid, nix::sys::signal::Signal::SIGKILL);
    }

    /// The end of what the command printed, read for at most
    /// `PIPE_DRAIN_GRACE`: a background job can hold the pipe open.
    async fn stderr_report(&mut self) -> String {
        let _ = tokio::time::timeout(PIPE_DRAIN_GRACE, &mut self.drained).await;
        let Some(mut capture) = self.capture.lock().unwrap().take() else {
            return String::new();
        };
        // Output that may hold a value nothing can recognize is not shown.
        crate::agent_env::passthrough_redactor().map_or_else(String::new, |passthrough| {
            capture.report(&[crate::redaction::global(), &passthrough])
        })
    }
}

impl Drop for CleanChild {
    fn drop(&mut self) {
        self.capture.lock().unwrap().take();
    }
}

pub(super) struct Failure {
    pub cause: RuntimeFailureCause,
    pub error: String,
}

impl Failure {
    fn new(cause: RuntimeFailureCause, reason: String, stderr: &str) -> Self {
        let error = match stderr.is_empty() {
            true => reason,
            false => format!("{reason}: {stderr}"),
        };
        Self { cause, error }
    }

    fn reaped(status: std::io::Result<std::process::ExitStatus>, stderr: &str) -> Self {
        match status {
            Ok(status) => Self::exited(status, stderr),
            Err(error) => Self::unobservable(error, stderr),
        }
    }

    fn exited(status: std::process::ExitStatus, stderr: &str) -> Self {
        let reason = format!("cleanup command exited with {status}");
        Self::new(RuntimeFailureCause::Unknown, reason, stderr)
    }

    fn unobservable(error: std::io::Error, stderr: &str) -> Self {
        let reason = format!("could not wait on cleanup command: {error}");
        Self::new(RuntimeFailureCause::Unknown, reason, stderr)
    }
}

/// Everything the detached run needs. The caller holds the bucket lock and the
/// workspace proof until [`Self::run`] returns.
pub(super) struct CleanJob {
    pub owner: AgentId,
    pub command: String,
    pub worktree: PathBuf,
    pub repos_dir: PathBuf,
    pub target: Target,
    pub limit: Duration,
    pub deadline: Instant,
    pub cancelled: CancellationToken,
    pub cleaning: Arc<RwLock<HashMap<AgentId, CleanReservation>>>,
    pub recovery: Arc<dyn Recovery>,
}

impl CleanJob {
    pub async fn run(self, first: CleanChild) -> std::result::Result<(), Failure> {
        let mut failed = match self.settle(first).await {
            Settled::Done(outcome) => return outcome,
            Settled::Failed(child) => child,
        };
        // The leader is still unreaped here, so its pgid stays reserved and a
        // canceller can go on signalling it while the scan runs.
        if !self.has_reclaimable_directory().await {
            return Err(self.reap_failed(failed).await);
        }
        let Some((status, recovered)) = self.take_back(&mut failed).await else {
            return Err(self.reap_failed(failed).await);
        };
        let second = match recovered {
            true => self.start_again().await,
            false => None,
        };
        match second {
            // Reading the output can take a while, so it does not come before
            // the second run, which has to start in time.
            None => Err(Failure::reaped(status, &failed.stderr_report().await)),
            Some(Err(error)) => Err(Failure::new(
                RuntimeFailureCause::Unknown,
                format!("could not start the cleanup command again: {error}"),
                "",
            )),
            Some(Ok(second)) => match self.settle(second).await {
                Settled::Done(outcome) => outcome,
                Settled::Failed(child) => Err(self.reap_failed(child).await),
            },
        }
    }

    /// Nothing new may start once this holds.
    fn is_over(&self) -> bool {
        self.cancelled.is_cancelled() || Instant::now() >= self.deadline
    }

    async fn settle(&self, mut child: CleanChild) -> Settled {
        let exited = tokio::time::timeout_at(self.deadline, child.exits.wait(&mut child.child));
        Settled::Done(match exited.await {
            Ok(Ok(ExitedLeader::Unreaped { success: false })) => return Settled::Failed(child),
            Ok(Ok(ExitedLeader::Unreaped { success: true })) => {
                self.withdraw_pgid().await;
                let _ = child.child.wait().await;
                Ok(())
            }
            Ok(Ok(ExitedLeader::Reaped(status))) => {
                self.withdraw_pgid().await;
                match status.success() {
                    true => Ok(()),
                    false => Err(Failure::exited(status, &child.stderr_report().await)),
                }
            }
            Ok(Err(error)) => {
                self.withdraw_pgid().await;
                Err(Failure::unobservable(error, &child.stderr_report().await))
            }
            Err(_) => {
                child.kill_group();
                let stderr = child.stderr_report().await;
                self.withdraw_pgid().await;
                // Reap, or the child stays a zombie and the reservation's
                // waiters never learn it is gone.
                let _ = child.child.wait().await;
                let reason = format!("cleanup command exceeded {}s", self.limit.as_secs());
                Err(Failure::new(RuntimeFailureCause::Timeout, reason, &stderr))
            }
        })
    }

    /// Report a leader that failed, then reap it. Until its output is read a
    /// canceller can still signal the group.
    async fn reap_failed(&self, mut failed: CleanChild) -> Failure {
        let stderr = failed.stderr_report().await;
        self.withdraw_pgid().await;
        Failure::reaped(failed.child.wait().await, &stderr)
    }

    /// Once its leader is reaped, a pgid may come to name another group.
    async fn withdraw_pgid(&self) {
        if let Some(reservation) = self.cleaning.write().await.get_mut(&self.owner) {
            reservation.pgid = None;
        }
    }

    /// The scan changes nothing, so a job that is over does not wait for it.
    async fn has_reclaimable_directory(&self) -> bool {
        let recovery = self.recovery.clone();
        let target = self.target.clone();
        let scan = git_blocking_phase(move || Ok(recovery.find(&target)?));
        let found = tokio::select! {
            found = scan => found,
            () = self.over() => return false,
        };
        match found {
            Ok(Some(foreign)) => {
                tracing::info!(
                    agent = %self.owner,
                    "CleanWorktree: taking back container-owned directories: {foreign}"
                );
                true
            }
            Ok(None) => false,
            Err(error) => {
                tracing::warn!(agent = %self.owner, %error, "CleanWorktree: ownership scan failed");
                false
            }
        }
    }

    /// Commit to the recovery: kill what the failed command left running, so
    /// nothing changes the tree meanwhile, reap its leader and `start` the pass.
    /// `None` when the job is over: then nothing was killed. One step under the
    /// lock a canceller also takes, without a wait in which the job could end.
    async fn begin_recovery(
        &self,
        failed: &mut CleanChild,
        start: tokio::sync::oneshot::Sender<()>,
    ) -> Option<std::io::Result<std::process::ExitStatus>> {
        let mut cleaning = self.cleaning.write().await;
        if self.is_over() {
            return None;
        }
        failed.kill_group();
        if let Some(reservation) = cleaning.get_mut(&self.owner) {
            reservation.pgid = None;
        }
        // The leader has exited already, so this does not wait.
        let status = failed.child.wait().await;
        let _ = start.send(());
        Some(status)
    }

    /// Reap the failed command and take the directories back, if the helper pass
    /// can run: its exit status, and whether the pass succeeded. `None` when the
    /// pass did not run and the command is not reaped.
    ///
    /// The pass gets its blocking slot first and then waits for `start`: while
    /// it only queues, nothing is killed. Once started it is awaited to its end,
    /// so the worktree stays reserved for as long as something may be changing
    /// it.
    async fn take_back(
        &self,
        failed: &mut CleanChild,
    ) -> Option<(std::io::Result<std::process::ExitStatus>, bool)> {
        let recovery = self.recovery.clone();
        let target = self.target.clone();
        let (has_slot, slot) = tokio::sync::oneshot::channel();
        let (start, started) = tokio::sync::oneshot::channel();
        let pass = git_blocking_phase(move || {
            let _ = has_slot.send(());
            // A dropped sender is the answer "do not start".
            Ok(match started.blocking_recv() {
                Ok(()) => Some(recovery.take_back(&target)),
                Err(_) => None,
            })
        });
        tokio::pin!(pass);
        let admitted = tokio::select! {
            biased;
            slot = slot => slot.is_ok(),
            _ = &mut pass => false,
            () = self.over() => false,
        };
        if !admitted {
            return None;
        }
        let status = self.begin_recovery(failed, start).await?;
        let recovered = match pass.await {
            Ok(Some(Ok(()))) => true,
            Ok(Some(Err(error))) => {
                tracing::warn!(
                    agent = %self.owner,
                    %error,
                    "CleanWorktree: could not take back container-owned directories"
                );
                false
            }
            Ok(None) => false,
            Err(error) => {
                tracing::warn!(agent = %self.owner, %error, "CleanWorktree: recovery failed");
                false
            }
        };
        Some((status, recovered))
    }

    /// Resolves once [`Self::is_over`] holds.
    async fn over(&self) {
        tokio::select! {
            () = self.cancelled.cancelled() => {}
            () = tokio::time::sleep_until(self.deadline) => {}
        }
    }

    /// `None` when the job was cancelled or ran out of time. A canceller takes
    /// the same lock, so it either stops this start or finds its pgid.
    async fn start_again(&self) -> Option<std::io::Result<CleanChild>> {
        let mut cleaning = self.cleaning.write().await;
        if self.is_over() {
            return None;
        }
        let reservation = cleaning.get_mut(&self.owner)?;
        let child = CleanChild::spawn(&self.command, &self.worktree, &self.repos_dir);
        if let Ok(child) = &child {
            reservation.pgid = Some(child.pgid);
        }
        Some(child)
    }
}

enum Settled {
    Done(std::result::Result<(), Failure>),
    /// Exited with a failure and not reaped yet.
    Failed(CleanChild),
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redaction::Redactor;

    /// `secrets` stand for the process registry, `passthrough` for the
    /// operator's values. Neither touches the registry other tests share.
    fn report(chunks: &[&[u8]], secrets: &[&str], passthrough: &[&str]) -> String {
        let registry = Redactor::default();
        for value in secrets {
            registry.register(value.as_bytes()).unwrap();
        }
        let own = Redactor::default().with_min_secret_bytes(1);
        for value in passthrough {
            own.register(value.as_bytes()).unwrap();
        }
        let mut capture = Capture::default();
        for chunk in chunks {
            capture.push(chunk);
            assert!(capture.bytes.len() <= 2 * STDERR_CAPTURE_BYTES);
        }
        capture.report(&[&registry, &own])
    }

    #[test]
    fn a_failure_report_is_the_bounded_end_of_the_output() {
        let line = [b'x'; 1023];
        let mut chunks: Vec<&[u8]> = Vec::new();
        for _ in 0..300 {
            chunks.extend([&line[..], b"\n"]);
        }
        chunks.push(b"cannot remove 'target/tmp'\n");
        let text = report(&chunks, &[], &[]);
        assert!(text.len() <= STDERR_REPORT_BYTES);
        assert!(text.ends_with("cannot remove 'target/tmp'"), "{text}");
        assert_eq!(report(&[], &[], &[]), "");
    }

    #[test]
    fn a_secret_split_by_a_read_or_the_end_of_the_output_is_masked() {
        let secret = "cleanup-split-credential-51c7";
        let (head, tail) = secret.split_at(17);
        let text = report(
            &[b"key ", head.as_bytes(), tail.as_bytes(), b" end"],
            &[secret],
            &[],
        );
        assert_eq!(text, "key [redacted] end");
        let text = report(&[b"key ", head.as_bytes()], &[secret], &[]);
        assert_eq!(text, "key [redacted]");
    }

    #[test]
    fn a_line_that_lost_its_start_is_left_out() {
        let secret = "cleanup-boundary-credential-9d2e";
        // The capture starts inside the secret, so no needle matches the rest.
        let after = vec![b'x'; STDERR_CAPTURE_BYTES - 10 - "\nlast".len()];
        let text = report(&[secret.as_bytes(), &after, b"\nlast"], &[secret], &[]);
        assert_eq!(text, "last");
        let endless = vec![b'x'; STDERR_CAPTURE_BYTES];
        assert_eq!(report(&[secret.as_bytes(), &endless], &[secret], &[]), "");
    }

    /// The report limit falls inside each secret. Masking comes first, so no
    /// part of one is left on the visible side.
    #[test]
    fn a_secret_crossing_the_report_limit_is_masked_whole() {
        let secret = "cleanup-limit-credential-77ab";
        let url = "https://files.example/a?signature=Zm9vYmFyLXNpZ25lZA";
        for value in [secret, url] {
            let half = value.len() / 2;
            let after = "y".repeat(STDERR_REPORT_BYTES - half - 1);
            let text = report(&[format!("{value} {after}").as_bytes()], &[secret], &[]);
            assert!(text.ends_with(&after));
            assert!(!text.contains(&value[half..]), "{text}");
            assert!(!text.contains(&value[value.len() - 8..]), "{text}");
        }
    }

    #[test]
    fn a_url_with_an_apostrophe_is_masked_whole() {
        let url = "https://files.example/O'Reilly.tar.gz?signature=Zm9vYmFy";
        let line = format!("get '{url}' failed");
        let text = report(&[line.as_bytes()], &[], &[]);
        assert_eq!(text, "get '[redacted]' failed");
        // The text of every other failure takes this path.
        assert_eq!(
            crate::types::failure_diagnostic(&line, 200),
            "get '[url]' failed"
        );
    }

    #[test]
    fn passthrough_values_of_any_length_are_masked_without_exposing_longer_ones() {
        assert_eq!(
            report(&[b"pin 4711 used"], &[], &["4711"]),
            "pin [redacted] used"
        );

        let token = "cleanup-outer-4711-credential";
        let text = report(
            &[format!("token {token} used").as_bytes()],
            &[token],
            &["4711"],
        );
        assert!(text.starts_with("token [redacted]") && text.ends_with("[redacted] used"));
        assert!(
            !text.contains("cleanup-outer") && !text.contains("credential"),
            "{text}"
        );

        let text = report(
            &[b"get https://files.example/a?signature=Zm9vYmFy now"],
            &[],
            &["https"],
        );
        assert!(text.starts_with("get [redacted]") && text.ends_with("[redacted] now"));
        assert!(
            !text.contains("example") && !text.contains("signature"),
            "{text}"
        );
    }

    /// The capture starts inside the value, whose later lines no needle matches
    /// any more. Escape bytes are not shown, so the report reaches that far.
    #[test]
    fn the_rest_of_a_multiline_secret_that_lost_its_start_is_left_out() {
        let secret = "cleanup-pem-first\ncleanup-pem-second\ncleanup-pem-third";
        for printed in [secret.to_owned(), secret.replace('\n', "\r\r\n")] {
            for (secrets, passthrough) in [(&[secret][..], &[][..]), (&[][..], &[secret][..])] {
                let end = format!("\n{secret} last");
                let after = vec![0x1b; STDERR_CAPTURE_BYTES - (printed.len() - 10) - end.len()];
                let text = report(
                    &[printed.as_bytes(), &after, end.as_bytes()],
                    secrets,
                    passthrough,
                );
                assert_eq!(text, "[redacted] last");
            }
        }
    }

    /// The bytes left out still show that what follows them is a secret.
    #[test]
    fn a_secret_reaching_out_of_the_omitted_start_is_masked() {
        let secret = "s-0123456789-0123456789-0123456789-end";
        let start = "\nabcdefgh";
        let after = vec![0x1b; STDERR_CAPTURE_BYTES - start.len() - secret.len() - " last".len()];
        let text = report(
            &[
                b"lost",
                start.as_bytes(),
                secret.as_bytes(),
                &after,
                b" last",
            ],
            &[secret],
            &[],
        );
        assert_eq!(text, "[redacted] last");
    }
}
