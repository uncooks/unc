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

    /// The text to report. A line that lost its start is left out, because a
    /// secret or URL cut there can no longer be recognized.
    fn report(&mut self, passthrough: Option<&crate::redaction::Redactor>) -> String {
        let Some(passthrough) = passthrough else {
            return String::new();
        };
        self.cut();
        let start = match self.overflowed {
            false => 0,
            true => self
                .bytes
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(self.bytes.len(), |newline| newline + 1),
        };
        crate::types::captured_output_diagnostic(
            &self.bytes[start..],
            passthrough,
            STDERR_REPORT_BYTES,
        )
    }
}

/// A started cleanup command, leading its own process group.
pub(super) struct CleanChild {
    child: tokio::process::Child,
    exits: LeaderExit,
    pub pgid: i32,
    capture: Arc<StdMutex<Capture>>,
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
        let capture = Arc::new(StdMutex::new(Capture::default()));
        let sink = capture.clone();
        // Reads until the pipe closes, also after the command was reported: a
        // background job it left behind must not die writing to a closed pipe.
        let drained = tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut chunk = [0; 8192];
            while let Ok(n @ 1..) = stderr.read(&mut chunk).await {
                sink.lock().unwrap().push(&chunk[..n]);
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
        let passthrough = crate::agent_env::passthrough_redactor();
        self.capture.lock().unwrap().report(passthrough.as_ref())
    }

    /// Report a leader that failed, then reap it. In this order, because a
    /// canceller may signal its pgid until the reservation is gone.
    async fn reap_failed(mut self) -> Failure {
        let stderr = self.stderr_report().await;
        match self.child.wait().await {
            Ok(status) => Failure::exited(status, &stderr),
            Err(error) => Failure::unobservable(error, &stderr),
        }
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
    pub cancelled: Arc<AtomicBool>,
    pub cleaning: Arc<RwLock<HashMap<AgentId, CleanReservation>>>,
    pub recovery: Arc<dyn Recovery>,
}

impl CleanJob {
    pub async fn run(self, first: CleanChild) -> std::result::Result<(), Failure> {
        let failed = match self.settle(first).await {
            Settled::Done(outcome) => return outcome,
            Settled::Failed(child) => child,
        };
        // The leader is still unreaped here, so its pgid stays reserved and a
        // canceller can go on signalling it while the scan runs.
        if !self.has_reclaimable_directory().await || !self.stop_group(&failed).await {
            return Err(failed.reap_failed().await);
        }
        let failure = Err(failed.reap_failed().await);
        if !self.take_back().await {
            return failure;
        }
        match self.start_again().await {
            None => failure,
            Some(Err(error)) => Err(Failure::new(
                RuntimeFailureCause::Unknown,
                format!("could not start the cleanup command again: {error}"),
                "",
            )),
            Some(Ok(second)) => match self.settle(second).await {
                Settled::Done(outcome) => outcome,
                Settled::Failed(child) => Err(child.reap_failed().await),
            },
        }
    }

    /// Nothing new may start once this holds.
    fn is_over(&self) -> bool {
        is_over(&self.cancelled, self.deadline)
    }

    async fn settle(&self, mut child: CleanChild) -> Settled {
        let exited = tokio::time::timeout_at(self.deadline, child.exits.wait(&mut child.child));
        Settled::Done(match exited.await {
            Ok(Ok(ExitedLeader::Unreaped { success: false })) => return Settled::Failed(child),
            Ok(Ok(ExitedLeader::Unreaped { success: true })) => {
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
                // Reap, or the child stays a zombie and the reservation's
                // waiters never learn it is gone.
                let _ = child.child.wait().await;
                let reason = format!("cleanup command exceeded {}s", self.limit.as_secs());
                Err(Failure::new(RuntimeFailureCause::Timeout, reason, &stderr))
            }
        })
    }

    /// The leader was reaped, so its pgid may come to name another group.
    async fn withdraw_pgid(&self) {
        if let Some(reservation) = self.cleaning.write().await.get_mut(&self.owner) {
            reservation.pgid = None;
        }
    }

    async fn has_reclaimable_directory(&self) -> bool {
        let found = self
            .unless_over(|recovery, target| recovery.find(target))
            .await;
        match found {
            Some(Ok(Some(foreign))) => {
                tracing::info!(
                    agent = %self.owner,
                    "CleanWorktree: taking back container-owned directories: {foreign}"
                );
                true
            }
            Some(Err(error)) => {
                tracing::warn!(agent = %self.owner, %error, "CleanWorktree: ownership scan failed");
                false
            }
            Some(Ok(None)) | None => false,
        }
    }

    /// Kill what the failed command left running, so nothing changes the tree
    /// during recovery, and withdraw the pgid before it can be reused.
    async fn stop_group(&self, child: &CleanChild) -> bool {
        let mut cleaning = self.cleaning.write().await;
        if self.is_over() {
            return false;
        }
        child.kill_group();
        if let Some(reservation) = cleaning.get_mut(&self.owner) {
            reservation.pgid = None;
        }
        true
    }

    async fn take_back(&self) -> bool {
        match self
            .unless_over(|recovery, target| recovery.take_back(target))
            .await
        {
            Some(Ok(())) => true,
            Some(Err(error)) => {
                tracing::warn!(
                    agent = %self.owner,
                    %error,
                    "CleanWorktree: could not take back container-owned directories"
                );
                false
            }
            None => false,
        }
    }

    /// Run one recovery step on the blocking lane, unless the job was over when
    /// its turn came. Always awaited to its end: the worktree stays reserved
    /// for as long as something may be changing it.
    async fn unless_over<T: Send + 'static>(
        &self,
        step: impl FnOnce(&dyn Recovery, &Target) -> T + Send + 'static,
    ) -> Option<T> {
        let recovery = self.recovery.clone();
        let target = self.target.clone();
        let (cancelled, deadline) = (self.cancelled.clone(), self.deadline);
        git_blocking_phase(move || {
            Ok((!is_over(&cancelled, deadline)).then(|| step(recovery.as_ref(), &target)))
        })
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "CleanWorktree: recovery step failed");
            None
        })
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

fn is_over(cancelled: &AtomicBool, deadline: Instant) -> bool {
    cancelled.load(Ordering::SeqCst) || Instant::now() >= deadline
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

    fn report(chunks: &[&[u8]], passthrough: &[&str]) -> String {
        let redactor = Redactor::default().with_min_secret_bytes(1);
        for value in passthrough {
            redactor.register(value.as_bytes()).unwrap();
        }
        let mut capture = Capture::default();
        for chunk in chunks {
            capture.push(chunk);
            assert!(capture.bytes.len() <= 2 * STDERR_CAPTURE_BYTES);
        }
        capture.report(Some(&redactor))
    }

    #[test]
    fn a_failure_report_is_the_bounded_end_of_the_output() {
        let line = [b'x'; 1023];
        let mut chunks: Vec<&[u8]> = Vec::new();
        for _ in 0..300 {
            chunks.extend([&line[..], b"\n"]);
        }
        chunks.push(b"cannot remove 'target/tmp'\n");
        let text = report(&chunks, &[]);
        assert!(text.len() <= STDERR_REPORT_BYTES);
        assert!(text.ends_with("cannot remove 'target/tmp'"), "{text}");
        assert_eq!(report(&[], &[]), "");
    }

    #[test]
    fn a_secret_split_by_a_read_or_the_end_of_the_output_is_masked() {
        let secret = "cleanup-split-credential-51c7";
        crate::redaction::register(secret.as_bytes()).unwrap();
        let (head, tail) = secret.split_at(17);
        let text = report(&[b"key ", head.as_bytes(), tail.as_bytes(), b" end"], &[]);
        assert_eq!(text, "key [redacted] end");
        let text = report(&[b"key ", head.as_bytes()], &[]);
        assert_eq!(text, "key [redacted]");
    }

    #[test]
    fn a_line_that_lost_its_start_is_left_out() {
        let secret = "cleanup-boundary-credential-9d2e";
        crate::redaction::register(secret.as_bytes()).unwrap();
        // The capture starts inside the secret, so no needle matches the rest.
        let after = vec![b'x'; STDERR_CAPTURE_BYTES - 10 - "\nlast".len()];
        let text = report(&[secret.as_bytes(), &after, b"\nlast"], &[]);
        assert_eq!(text, "last");
        let endless = vec![b'x'; STDERR_CAPTURE_BYTES];
        assert_eq!(report(&[secret.as_bytes(), &endless], &[]), "");
    }

    /// The report limit falls inside each secret. Masking comes first, so no
    /// part of one is left on the visible side.
    #[test]
    fn a_secret_crossing_the_report_limit_is_masked_whole() {
        let secret = "cleanup-limit-credential-77ab";
        crate::redaction::register(secret.as_bytes()).unwrap();
        let url = "https://files.example/a?signature=Zm9vYmFyLXNpZ25lZA";
        for value in [secret, url] {
            let half = value.len() / 2;
            let after = "y".repeat(STDERR_REPORT_BYTES - half - 1);
            let text = report(&[format!("{value} {after}").as_bytes()], &[]);
            assert!(text.ends_with(&after));
            assert!(!text.contains(&value[half..]), "{text}");
            assert!(!text.contains(&value[value.len() - 8..]), "{text}");
        }
    }

    #[test]
    fn passthrough_values_of_any_length_are_masked_without_exposing_longer_ones() {
        assert_eq!(
            report(&[b"pin 4711 used"], &["4711"]),
            "pin [redacted] used"
        );

        let token = "cleanup-outer-4711-credential";
        crate::redaction::register(token.as_bytes()).unwrap();
        let text = report(&[format!("token {token} used").as_bytes()], &["4711"]);
        assert!(text.starts_with("token [redacted]") && text.ends_with("[redacted] used"));
        assert!(
            !text.contains("cleanup-outer") && !text.contains("credential"),
            "{text}"
        );

        let text = report(
            &[b"get https://files.example/a?signature=Zm9vYmFy now"],
            &["https"],
        );
        assert!(text.starts_with("get [redacted]") && text.ends_with("[redacted] now"));
        assert!(
            !text.contains("example") && !text.contains("signature"),
            "{text}"
        );
    }

    #[test]
    fn output_is_withheld_when_a_passthrough_value_cannot_be_masked() {
        let mut capture = Capture::default();
        capture.push(b"token");
        assert_eq!(capture.report(None), "");
    }
}
