//! Threshold-gated timing for blocking jobs, child processes and the async
//! scheduler. Everything here logs only past a threshold, so it is safe on
//! hot paths. Finite outbound child calls require named deadlines; coalescing
//! owners retain their guard until the child is terminated and reaped.
//!
//! Child processes: [`TimedCommand`] splits a child's wall time into the
//! `spawn()` call (fork, `pre_exec`, exec: std reports exec failure through a
//! pipe, so `spawn()` returns once the child image is running) and the wait
//! for its exit. Inside a [`crate::blocking`] job the totals accumulate per
//! thread and land in that job's [`crate::blocking::JobTiming`].
use std::cell::Cell;
use std::ffi::OsStr;
use std::future::Future;
use std::io;
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::time::{Duration, Instant};

/// Queue waits, job runs, child runs, observations and command phases at or
/// above this log a warning.
pub const SLOW_OP: Duration = Duration::from_secs(1);
/// One child's fork+exec at or above this logs a warning.
pub const SLOW_SPAWN: Duration = Duration::from_millis(250);
/// How often the scheduler-lag probe wakes up.
const LAG_PROBE_PERIOD: Duration = Duration::from_millis(500);

/// Whole milliseconds, for log fields.
pub fn ms(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// Children a blocking job started: how many, summed `spawn()` time and
/// summed wait time.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SpawnTotals {
    pub spawns: u32,
    pub spawn: Duration,
    pub child: Duration,
}

thread_local! {
    static JOB_SPAWNS: Cell<Option<SpawnTotals>> = const { Cell::new(None) };
}

/// Start accumulating spawn totals on this thread.
pub(crate) fn begin_job() {
    JOB_SPAWNS.with(|totals| totals.set(Some(SpawnTotals::default())));
}

/// Stop accumulating and return what this thread's job spawned.
pub(crate) fn end_job() -> SpawnTotals {
    JOB_SPAWNS.with(Cell::take).unwrap_or_default()
}

fn record(update: impl FnOnce(&mut SpawnTotals)) {
    JOB_SPAWNS.with(|cell| {
        if let Some(mut totals) = cell.get() {
            update(&mut totals);
            cell.set(Some(totals));
        }
    });
}

/// `(rss_kb, threads)` of this process from `/proc/self/status`, zeros when
/// unreadable. Read only when a warning fires.
pub fn process_stats() -> (u64, u64) {
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else {
        return (0, 0);
    };
    let field = |name: &str| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .and_then(|rest| rest.split_whitespace().next())
            .and_then(|value| value.parse().ok())
            .unwrap_or(0)
    };
    (field("VmRSS:"), field("Threads:"))
}

/// The program's file name and the argument that says what it does: git's
/// subcommand (after `-C <dir>`, `-c <k=v>` and other leading flags), else
/// the first argument. Both cut at 64 characters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildLabel {
    pub program: String,
    pub arg: String,
}

impl ChildLabel {
    /// The label of `command`, or of the program it runs through the
    /// sandbox exec helper.
    pub fn of(command: &Command) -> Self {
        let (program, args) = crate::sandbox::exec_helper::unwrap(command)
            .unwrap_or_else(|| (command.get_program(), command.get_args().collect()));
        let program = Path::new(program)
            .file_name()
            .unwrap_or(program)
            .to_string_lossy()
            .into_owned();
        let arg = if program == "git" {
            git_subcommand(args.into_iter())
        } else {
            args.first().copied()
        };
        Self {
            program: truncate(program),
            arg: arg
                .map(|arg| truncate(arg.to_string_lossy().into_owned()))
                .unwrap_or_default(),
        }
    }
}

fn git_subcommand<'a>(mut args: impl Iterator<Item = &'a OsStr>) -> Option<&'a OsStr> {
    while let Some(arg) = args.next() {
        let text = arg.to_string_lossy();
        if text == "-C" || text == "-c" {
            args.next();
        } else if !text.starts_with('-') {
            return Some(arg);
        }
    }
    None
}

fn truncate(mut text: String) -> String {
    if let Some((cut, _)) = text.char_indices().nth(64) {
        text.truncate(cut);
    }
    text
}

/// A child started through [`TimedCommand::timed_spawn`]. Derefs to the
/// [`Child`] for its pipes; [`Self::wait`] and [`Self::wait_with_output`]
/// time the run.
pub struct TimedChild {
    child: Child,
    label: ChildLabel,
    spawn: Duration,
    spawned_at: Instant,
    /// The run has been timed; later waits observing the same exit add nothing.
    finished: bool,
}

impl std::ops::Deref for TimedChild {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.child
    }
}

impl std::ops::DerefMut for TimedChild {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.child
    }
}

fn finish_child(label: &ChildLabel, spawn: Duration, spawned_at: Instant) {
    let run = spawned_at.elapsed();
    record(|totals| totals.child += run);
    if run >= SLOW_OP {
        tracing::warn!(
            program = %label.program,
            subcommand = %label.arg,
            spawn_ms = ms(spawn),
            run_ms = ms(run),
            "child run slow"
        );
    }
}

impl TimedChild {
    fn finish(&mut self) {
        if !std::mem::replace(&mut self.finished, true) {
            finish_child(&self.label, self.spawn, self.spawned_at);
        }
    }

    /// [`Child::wait`], timed from the end of `spawn()`.
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        let status = self.child.wait();
        self.finish();
        status
    }

    /// [`Child::try_wait`]. The run is timed when it first reports the exit.
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let status = self.child.try_wait()?;
        if status.is_some() {
            self.finish();
        }
        Ok(status)
    }

    /// [`Child::wait_with_output`], timed from the end of `spawn()`.
    pub fn wait_with_output(self) -> io::Result<Output> {
        let Self {
            child,
            label,
            spawn,
            spawned_at,
            finished,
        } = self;
        let output = child.wait_with_output();
        if !finished {
            finish_child(&label, spawn, spawned_at);
        }
        output
    }
}

/// Timed replacements for [`Command::spawn`], [`Command::status`] and
/// [`Command::output`].
pub trait TimedCommand {
    /// [`Command::spawn`] with the call timed. Stdio is whatever the command
    /// has configured, defaulting to inherit.
    fn timed_spawn(&mut self) -> io::Result<TimedChild>;
    /// [`Command::status`]: spawn, then wait. Stdio as configured, default
    /// inherit, which is what `status()` does too.
    fn timed_status(&mut self) -> io::Result<ExitStatus>;
    /// [`Command::output`] for a command with NO stdio configured: stdin
    /// null, stdout and stderr captured. It sets all three, so a site that
    /// configures any stream itself sets the rest explicitly and calls
    /// [`Self::timed_spawn`] then [`TimedChild::wait_with_output`].
    fn timed_output(&mut self) -> io::Result<Output>;
}

impl TimedCommand for Command {
    fn timed_spawn(&mut self) -> io::Result<TimedChild> {
        let label = ChildLabel::of(self);
        let started = Instant::now();
        let child = self.spawn();
        // One instant ends the spawn and starts the run, so the two cover the
        // child's whole life with no gap between them.
        let spawned_at = Instant::now();
        let spawn = spawned_at - started;
        record(|totals| {
            totals.spawns += 1;
            totals.spawn += spawn;
        });
        if spawn >= SLOW_SPAWN {
            let (rss_kb, threads) = process_stats();
            tracing::warn!(
                program = %label.program,
                subcommand = %label.arg,
                spawn_ms = ms(spawn),
                rss_kb,
                threads,
                ok = child.is_ok(),
                "child spawn slow"
            );
        }
        Ok(TimedChild {
            child: child?,
            label,
            spawn,
            spawned_at,
            finished: false,
        })
    }

    fn timed_status(&mut self) -> io::Result<ExitStatus> {
        self.timed_spawn()?.wait()
    }

    fn timed_output(&mut self) -> io::Result<Output> {
        self.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .timed_spawn()?
            .wait_with_output()
    }
}

/// Finite children must have a named deadline; a timeout owns group termination,
/// pipe draining and reaping rather than detaching an active blocking job.
pub const LOCAL_GIT_TIMEOUT: Duration = Duration::from_secs(30);
pub const WORKTREE_MUTATION_TIMEOUT: Duration = Duration::from_secs(120);
/// A validator's review checkout runs inside a control-plane command whose ACK
/// waits 30s; the checkout must answer first.
pub const REVIEW_CHECKOUT_TIMEOUT: Duration = Duration::from_secs(20);
pub const MONITOR_GIT_TIMEOUT: Duration = Duration::from_secs(20);
pub const PIPE_DRAIN_GRACE: Duration = Duration::from_secs(2);
const CHILD_POLL_INTERVAL: Duration = Duration::from_millis(10);

#[derive(Debug)]
pub struct ProcessTimeout {
    pub program: String,
    pub elapsed: Duration,
}
impl std::fmt::Display for ProcessTimeout {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} process timed out after {:?}",
            self.program, self.elapsed
        )
    }
}
impl std::error::Error for ProcessTimeout {}

fn timeout_error(label: &ChildLabel, elapsed: Duration) -> io::Error {
    tracing::error!(program = %label.program, subcommand = %label.arg, elapsed_ms = ms(elapsed), "process deadline exceeded");
    io::Error::new(
        io::ErrorKind::TimedOut,
        ProcessTimeout {
            program: format!("{} {}", label.program, label.arg),
            elapsed,
        },
    )
}
fn kill_group(pid: u32) {
    let _ = nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(pid as i32),
        nix::sys::signal::Signal::SIGKILL,
    );
}

/// Cancellation kills the group as well as the direct child. Disarm immediately
/// when the direct child is reaped, so a recycled pid cannot be signalled.
struct ProcessGroup(Option<u32>);
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            kill_group(pid);
        }
    }
}

/// Kill a still-armed group after a post-exit drain overran. The leader is
/// not reaped yet, so its PGID cannot name a recycled group.
fn stop_unreaped_group(group: &ProcessGroup) {
    if let Some(pid) = group.0 {
        kill_group(pid);
    }
}

/// Whether the direct child has exited, observed without reaping it on Linux
/// so its PGID stays reserved until the output pipes drain. Elsewhere the exit
/// is reaped and the group disarmed, as a recycled pid could be signalled.
fn leader_exited(child: &mut Child, group: &mut ProcessGroup) -> io::Result<bool> {
    #[cfg(target_os = "linux")]
    {
        match unreaped_exit(child.id())? {
            UnreapedExit::Exited { .. } => Ok(true),
            UnreapedExit::Running => Ok(false),
            UnreapedExit::NotWaitable => {
                group.0 = None;
                Ok(true)
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let exited = child.try_wait()?.is_some();
        if exited {
            group.0 = None;
        }
        Ok(exited)
    }
}

/// What a non-reaping `waitid` says about a child.
#[cfg(target_os = "linux")]
enum UnreapedExit {
    Running,
    Exited {
        success: bool,
    },
    /// The pid is no longer a waitable child.
    NotWaitable,
}

#[cfg(target_os = "linux")]
fn unreaped_exit(pid: u32) -> io::Result<UnreapedExit> {
    use nix::sys::wait::{waitid, Id, WaitPidFlag, WaitStatus};
    let flags = WaitPidFlag::WEXITED | WaitPidFlag::WNOWAIT | WaitPidFlag::WNOHANG;
    loop {
        match waitid(Id::Pid(nix::unistd::Pid::from_raw(pid as i32)), flags) {
            Ok(WaitStatus::StillAlive) => return Ok(UnreapedExit::Running),
            Ok(status) => {
                return Ok(UnreapedExit::Exited {
                    success: matches!(status, WaitStatus::Exited(_, 0)),
                })
            }
            Err(nix::errno::Errno::EINTR) => continue,
            Err(nix::errno::Errno::ECHILD) => return Ok(UnreapedExit::NotWaitable),
            Err(error) => return Err(error.into()),
        }
    }
}

/// How a process-group leader exited.
pub(crate) enum ExitedLeader {
    /// Not reaped yet, so its PGID cannot name another group (Linux).
    Unreaped {
        success: bool,
    },
    Reaped(ExitStatus),
}

/// Async leader-exit observation. Created before spawn so no SIGCHLD is missed.
pub(crate) struct LeaderExit {
    #[cfg(target_os = "linux")]
    signal: tokio::signal::unix::Signal,
}
impl LeaderExit {
    pub(crate) fn new() -> io::Result<Self> {
        Ok(Self {
            #[cfg(target_os = "linux")]
            signal: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child())?,
        })
    }
    pub(crate) async fn wait(
        &mut self,
        child: &mut tokio::process::Child,
    ) -> io::Result<ExitedLeader> {
        #[cfg(target_os = "linux")]
        if let Some(pid) = child.id() {
            loop {
                match unreaped_exit(pid)? {
                    UnreapedExit::Exited { success } => {
                        return Ok(ExitedLeader::Unreaped { success })
                    }
                    UnreapedExit::Running => {
                        if self.signal.recv().await.is_none() {
                            break;
                        }
                    }
                    UnreapedExit::NotWaitable => break,
                }
            }
        }
        child.wait().await.map(ExitedLeader::Reaped)
    }
}

// Reader threads poll their stop flag so even a descendant that escapes the
// process group cannot retain a pipe reader beyond the drain grace.
struct PipeReader {
    result: std::sync::mpsc::Receiver<io::Result<Vec<u8>>>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl PipeReader {
    fn start<R: io::Read + std::os::fd::AsRawFd + Send + 'static>(mut pipe: R) -> io::Result<Self> {
        let (tx, result) = std::sync::mpsc::channel();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stopped = stop.clone();
        let thread = std::thread::Builder::new()
            .name("process-pipe".into())
            .spawn(move || {
                let mut read = || -> io::Result<Vec<u8>> {
                    let mut bytes = Vec::new();
                    let mut chunk = [0; 16 * 1024];
                    while !stopped.load(std::sync::atomic::Ordering::Acquire) {
                        let mut fd = libc::pollfd {
                            fd: pipe.as_raw_fd(),
                            events: libc::POLLIN,
                            revents: 0,
                        };
                        // SAFETY: fd points to one live pollfd; the pipe is owned here.
                        let ready = unsafe {
                            libc::poll(&mut fd, 1, CHILD_POLL_INTERVAL.as_millis() as i32)
                        };
                        if ready < 0 {
                            let error = io::Error::last_os_error();
                            if error.kind() == io::ErrorKind::Interrupted {
                                continue;
                            }
                            return Err(error);
                        }
                        if ready == 0 {
                            continue;
                        }
                        match pipe.read(&mut chunk) {
                            Ok(0) => return Ok(bytes),
                            Ok(n) => bytes.extend_from_slice(&chunk[..n]),
                            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                            Err(error) => return Err(error),
                        }
                    }
                    Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "process output pipe drain timed out",
                    ))
                };
                let _ = tx.send(read());
            })?;
        Ok(Self {
            result,
            stop,
            thread: Some(thread),
        })
    }
    fn finish(mut self, deadline: Instant) -> io::Result<Vec<u8>> {
        let result = self
            .result
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "process output pipe drain timed out",
                )
            })?;
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        result
    }
}
impl Drop for PipeReader {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Execute a finite command, preserving its configured stdio. Do not use on a
/// command with a setsid pre_exec hook: process_group(0) owns the group here.
/// Spawn/pre_exec and kernel reaping remain OS operations; the execution deadline
/// bounds the running child and its pipe I/O, not an uninterruptible kernel wait.
pub fn run_with_deadline(command: &mut Command, budget: Duration) -> io::Result<Output> {
    use std::os::unix::process::CommandExt;
    let started = Instant::now();
    command.process_group(0);
    let mut child = command.timed_spawn()?;
    // Drop parent copies of pipeline descriptors after the child inherits them.
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let label = child.label.clone();
    let mut group = ProcessGroup(Some(child.id()));
    let result = (|| {
        // Match wait_with_output: close piped stdin before waiting.
        drop(child.stdin.take());
        let stdout = child.stdout.take().map(PipeReader::start).transpose()?;
        let stderr = child.stderr.take().map(PipeReader::start).transpose()?;
        while !leader_exited(&mut child.child, &mut group)? {
            if started.elapsed() >= budget {
                let error = timeout_error(&label, started.elapsed());
                kill_group(child.id());
                let _ = child.child.wait();
                group.0 = None;
                let drain = Instant::now() + PIPE_DRAIN_GRACE;
                if let Some(pipe) = stdout {
                    let _ = pipe.finish(drain);
                }
                if let Some(pipe) = stderr {
                    let _ = pipe.finish(drain);
                }
                return Err(error);
            }
            std::thread::park_timeout(CHILD_POLL_INTERVAL);
        }
        let drain = Instant::now() + PIPE_DRAIN_GRACE;
        let stdout = stdout.map(|p| p.finish(drain)).transpose();
        let stderr = stderr.map(|p| p.finish(drain)).transpose();
        if stdout.is_err() || stderr.is_err() {
            stop_unreaped_group(&group);
        }
        let status = child.child.wait()?;
        group.0 = None;
        Ok(Output {
            status,
            stdout: stdout?.unwrap_or_default(),
            stderr: stderr?.unwrap_or_default(),
        })
    })();
    if group.0.is_some() {
        kill_group(child.id());
        let _ = child.child.wait();
        group.0 = None;
    }
    finish_child(&label, child.spawn, child.spawned_at);
    result.map_err(|error| {
        if error.kind() == io::ErrorKind::TimedOut
            && !error
                .get_ref()
                .is_some_and(|inner| inner.is::<ProcessTimeout>())
        {
            timeout_error(&label, started.elapsed())
        } else {
            error
        }
    })
}

/// Execute a finite producer/consumer pipe with both process groups bounded.
/// The input file avoids an unbounded pipe writer when the producer stalls.
pub fn run_pipeline_with_deadline(
    mut producer: Command,
    mut consumer: Command,
    input: &[u8],
    budget: Duration,
) -> io::Result<Output> {
    use io::{Seek, Write};
    let mut source = tempfile::tempfile()?;
    source.write_all(input)?;
    source.rewind()?;
    let (read, write) = std::io::pipe()?;
    producer.stdin(source).stdout(write).stderr(Stdio::null());
    consumer
        .stdin(read)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    std::thread::scope(|scope| {
        let first = scope.spawn(move || {
            begin_job();
            let result = run_with_deadline(&mut producer, budget);
            (result, end_job())
        });
        let second = run_with_deadline(&mut consumer, budget);
        let (first, totals) = first
            .join()
            .map_err(|_| io::Error::other("process pipeline producer panicked"))?;
        record(|parent| {
            parent.spawns += totals.spawns;
            parent.spawn += totals.spawn;
            parent.child += totals.child;
        });
        let first = first?;
        if !first.status.success() {
            return Err(io::Error::other("process pipeline producer failed"));
        }
        second
    })
}

/// Tokio counterpart with the same stdio contract. Piped stdout/stderr are read
/// concurrently; cancelling the future terminates its owned process group.
pub async fn run_with_deadline_async(
    command: &mut tokio::process::Command,
    budget: Duration,
) -> io::Result<Output> {
    use tokio::io::AsyncReadExt;
    let label = ChildLabel::of(command.as_std());
    let started = Instant::now();
    command.process_group(0).kill_on_drop(true);
    let mut exits = LeaderExit::new()?;
    let mut child = command.spawn()?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let spawned_at = Instant::now();
    let spawn = spawned_at - started;
    record(|totals| {
        totals.spawns += 1;
        totals.spawn += spawn;
    });
    if spawn >= SLOW_SPAWN {
        tracing::warn!(program = %label.program, spawn_ms = ms(spawn), "child spawn slow");
    }
    let mut group = ProcessGroup(child.id());
    drop(child.stdin.take());
    struct AsyncPipe(tokio::task::JoinHandle<io::Result<Vec<u8>>>);
    impl AsyncPipe {
        fn start(pipe: Option<impl tokio::io::AsyncRead + Unpin + Send + 'static>) -> Self {
            Self(tokio::spawn(async move {
                let mut bytes = Vec::new();
                if let Some(mut pipe) = pipe {
                    pipe.read_to_end(&mut bytes).await?;
                }
                Ok(bytes)
            }))
        }
        async fn finish(&mut self) -> io::Result<Vec<u8>> {
            (&mut self.0).await.map_err(io::Error::other)?
        }
    }
    impl Drop for AsyncPipe {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let mut stdout = AsyncPipe::start(child.stdout.take());
    let mut stderr = AsyncPipe::start(child.stderr.take());
    let exit = match tokio::time::timeout(
        budget.saturating_sub(started.elapsed()),
        exits.wait(&mut child),
    )
    .await
    {
        Ok(exit) => exit,
        Err(_) => {
            let error = timeout_error(&label, started.elapsed());
            if let Some(pid) = group.0 {
                kill_group(pid);
            }
            let _ = child.wait().await;
            group.0 = None;
            let _ = tokio::time::timeout(PIPE_DRAIN_GRACE, async {
                tokio::try_join!(stdout.finish(), stderr.finish())
            })
            .await;
            finish_child(&label, spawn, spawned_at);
            return Err(error);
        }
    };
    let reaped = match exit {
        Ok(ExitedLeader::Reaped(status)) => Some(status),
        Ok(ExitedLeader::Unreaped { .. }) => None,
        Err(error) => {
            if let Some(pid) = group.0.take() {
                kill_group(pid);
                let _ = child.wait().await;
            }
            finish_child(&label, spawn, spawned_at);
            return Err(error);
        }
    };
    if reaped.is_some() {
        group.0 = None;
    }
    let pipes = tokio::time::timeout(PIPE_DRAIN_GRACE, async {
        tokio::try_join!(stdout.finish(), stderr.finish())
    })
    .await;
    if !matches!(pipes, Ok(Ok(_))) {
        stop_unreaped_group(&group);
    }
    let status = match reaped {
        Some(status) => Ok(status),
        None => child.wait().await,
    };
    if status.is_ok() {
        group.0 = None;
    }
    if let Some(pid) = group.0 {
        kill_group(pid);
        let _ = child.wait().await;
        group.0 = None;
    }
    let pipes = pipes.map_err(|_| timeout_error(&label, started.elapsed()));
    let result = status.and_then(|status| {
        let (stdout, stderr) = pipes??;
        Ok(Output {
            status,
            stdout,
            stderr,
        })
    });
    finish_child(&label, spawn, spawned_at);
    result
}

/// Capture finite JSON output without allocating beyond either pipe limit.
/// The group guard remains armed on cancellation, timeout or output overflow.
pub(crate) async fn run_with_deadline_async_bounded(
    command: &mut tokio::process::Command,
    budget: Duration,
    max_bytes: usize,
) -> io::Result<Output> {
    use tokio::io::AsyncReadExt;

    async fn read(
        mut pipe: impl tokio::io::AsyncRead + Unpin,
        max_bytes: usize,
    ) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        (&mut pipe)
            .take(max_bytes.saturating_add(1) as u64)
            .read_to_end(&mut bytes)
            .await?;
        if bytes.len() > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "child output limit exceeded",
            ));
        }
        Ok(bytes)
    }

    let deadline = tokio::time::Instant::now() + budget;
    let label = ChildLabel::of(command.as_std());
    let started = Instant::now();
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()?;
    let spawned_at = Instant::now();
    let spawn = spawned_at - started;
    record(|totals| {
        totals.spawns += 1;
        totals.spawn += spawn;
    });
    let mut group = ProcessGroup(child.id());
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    // Read both pipes before reaping the leader, so its process group still
    // belongs to this command if a descendant retains a pipe.
    let result = tokio::time::timeout_at(deadline, async {
        let (stdout, stderr) = tokio::try_join!(read(stdout, max_bytes), read(stderr, max_bytes))?;
        let status = child.wait().await?;
        group.0 = None;
        Ok(Output {
            status,
            stdout,
            stderr,
        })
    })
    .await
    .unwrap_or_else(|_| Err(timeout_error(&label, started.elapsed())));
    if let Some(pid) = group.0.take() {
        kill_group(pid);
        // Completion can release a caller's deletion lease. Reap the
        // command before reporting a timeout or output failure.
        let _ = child.wait().await;
    }
    finish_child(&label, spawn, spawned_at);
    result
}

pub trait DeadlineCommand {
    /// Capture stdout/stderr with null stdin, like Command::output.
    fn deadline_output(&mut self, budget: Duration) -> io::Result<Output>;
    /// Preserve stdio and return only the exit status, like Command::status.
    fn deadline_status(&mut self, budget: Duration) -> io::Result<ExitStatus>;
}
impl DeadlineCommand for Command {
    fn deadline_output(&mut self, budget: Duration) -> io::Result<Output> {
        self.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        run_with_deadline(self, budget)
    }
    fn deadline_status(&mut self, budget: Duration) -> io::Result<ExitStatus> {
        run_with_deadline(self, budget).map(|output| output.status)
    }
}

/// Observe a coalescing run without cancelling or detaching its owned state.
/// Component deadlines terminate external calls; the owner releases its guard
/// only when this future returns. An overrun produces one event, not a tick flood.
pub async fn with_overrun_diagnostic<F: std::future::Future>(
    operation: &'static str,
    owner: &str,
    budget: Duration,
    future: F,
) -> F::Output {
    let started = tokio::time::Instant::now();
    let report = || {
        tracing::error!(
            operation,
            owner,
            budget_ms = ms(budget),
            elapsed_ms = ms(started.elapsed()),
            "coalescing run exceeded budget; retaining ownership until completion"
        );
    };
    tokio::pin!(future);
    tokio::select! {
        biased;
        result = &mut future => {
            // Blocking synchronous work may return before the timer is polled.
            if started.elapsed() > budget { report(); }
            result
        },
        _ = tokio::time::sleep(budget) => {
            report();
            future.await
        }
    }
}

/// Wake-up lateness past `period` when it reaches [`SLOW_OP`].
fn scheduler_lag(elapsed: Duration, period: Duration) -> Option<Duration> {
    Some(elapsed.saturating_sub(period)).filter(|lag| *lag >= SLOW_OP)
}

/// Sleep in a loop and warn when a wake-up is late by [`SLOW_OP`] or more.
/// A late wake-up means every worker thread was busy or stalled, for example
/// on the mmap lock while a large process forks, so async-only work (spans
/// with high `busy_ns` and no blocking job) can be matched against it.
pub async fn run_scheduler_lag_probe() {
    loop {
        let started = tokio::time::Instant::now();
        tokio::time::sleep(LAG_PROBE_PERIOD).await;
        if let Some(lag) = scheduler_lag(started.elapsed(), LAG_PROBE_PERIOD) {
            let (rss_kb, threads) = process_stats();
            tracing::warn!(lag_ms = ms(lag), rss_kb, threads, "async runtime stalled");
        }
    }
}

/// Run a finite command with caller-owned streaming diagnostics and an optional
/// file-backed stdin already installed on the command. The group remains owned
/// until both output pipes close and the leader is reaped.
pub(crate) async fn run_with_deadline_async_streamed<O, E>(
    command: &mut tokio::process::Command,
    budget: Duration,
    stdout: impl FnOnce(tokio::process::ChildStdout) -> O,
    stderr: impl FnOnce(tokio::process::ChildStderr) -> E,
) -> io::Result<ExitStatus>
where
    O: Future<Output = io::Result<()>>,
    E: Future<Output = io::Result<()>>,
{
    let label = ChildLabel::of(command.as_std());
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + budget;
    #[cfg(target_os = "linux")]
    let mut exits = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child())?;
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()?;
    // Release the command's copy of any file-backed stdin.
    command.stdin(Stdio::null());
    let spawned_at = Instant::now();
    let spawn = spawned_at - started;
    record(|totals| {
        totals.spawns += 1;
        totals.spawn += spawn;
    });
    let mut group = ProcessGroup(child.id());
    let stdout = stdout(child.stdout.take().expect("piped stdout"));
    let stderr = stderr(child.stderr.take().expect("piped stderr"));
    let result = tokio::time::timeout_at(deadline, async {
        tokio::try_join!(stdout, stderr)?;
        // Observe the leader's exit without release of the PGID, so a
        // child holding neither output pipe cannot rename after a failing hook.
        #[cfg(target_os = "linux")]
        if let Some(pid) = group.0 {
            use nix::sys::wait::{waitid, Id, WaitPidFlag, WaitStatus};
            use nix::unistd::Pid;
            let flags = WaitPidFlag::WEXITED | WaitPidFlag::WNOWAIT | WaitPidFlag::WNOHANG;
            loop {
                match waitid(Id::Pid(Pid::from_raw(pid as i32)), flags) {
                    Ok(WaitStatus::StillAlive) => {
                        exits.recv().await;
                    }
                    Ok(WaitStatus::Exited(_, 0)) => break,
                    Ok(_) => {
                        kill_group(pid);
                        break;
                    }
                    Err(nix::errno::Errno::EINTR) => continue,
                    Err(nix::errno::Errno::ECHILD) => {
                        group.0 = None;
                        break;
                    }
                    Err(error) => return Err(error.into()),
                }
            }
        }
        child.wait().await
    })
    .await
    .unwrap_or_else(|_| Err(timeout_error(&label, started.elapsed())));
    if result.is_ok() {
        group.0 = None;
    } else if let Some(pid) = group.0.take() {
        kill_group(pid);
        let _ = child.wait().await;
    }
    finish_child(&label, spawn, spawned_at);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(program: &str, args: &[&str]) -> ChildLabel {
        let mut command = Command::new(program);
        command.args(args);
        ChildLabel::of(&command)
    }

    #[derive(Clone)]
    struct OverrunErrors(std::sync::Arc<std::sync::atomic::AtomicUsize>);
    impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for OverrunErrors {
        fn on_event(
            &self,
            event: &tracing::Event<'_>,
            _: tracing_subscriber::layer::Context<'_, S>,
        ) {
            if event.metadata().level() == &tracing::Level::ERROR {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn overrun_logs_once_and_retains_the_pending_run() {
        use tracing::instrument::WithSubscriber;
        use tracing_subscriber::layer::SubscriberExt;
        const BUDGET: Duration = Duration::from_secs(10);
        let errors = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let subscriber = tracing_subscriber::registry().with(OverrunErrors(errors.clone()));
        async {
            let (send, receive) = tokio::sync::oneshot::channel();
            let run = with_overrun_diagnostic("git observation", "agent-test", BUDGET, async {
                receive.await.unwrap()
            });
            tokio::pin!(run);
            assert!(futures_util::poll!(&mut run).is_pending());
            tokio::time::advance(BUDGET * 2).await;
            assert!(futures_util::poll!(&mut run).is_pending());
            assert_eq!(errors.load(std::sync::atomic::Ordering::SeqCst), 1);
            tokio::time::advance(BUDGET * 10).await;
            assert!(futures_util::poll!(&mut run).is_pending());
            assert_eq!(errors.load(std::sync::atomic::Ordering::SeqCst), 1);
            send.send(42).unwrap();
            assert_eq!(run.await, 42);
            assert_eq!(
                with_overrun_diagnostic("git observation", "agent-test", BUDGET, async { 7 }).await,
                7
            );
            assert_eq!(errors.load(std::sync::atomic::Ordering::SeqCst), 1);
        }
        .with_subscriber(subscriber)
        .await;
    }

    #[tokio::test(start_paused = true)]
    async fn overrun_reports_late_completion_even_when_result_wins_the_select() {
        use tracing::instrument::WithSubscriber;
        use tracing_subscriber::layer::SubscriberExt;
        const BUDGET: Duration = Duration::from_secs(10);
        let errors = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let subscriber = tracing_subscriber::registry().with(OverrunErrors(errors.clone()));
        async {
            let (send, receive) = tokio::sync::oneshot::channel();
            let run = with_overrun_diagnostic("git observation", "agent-test", BUDGET, async {
                receive.await.unwrap()
            });
            tokio::pin!(run);
            assert!(futures_util::poll!(&mut run).is_pending());
            tokio::time::advance(BUDGET * 2).await;
            send.send(42).unwrap();
            assert_eq!(run.await, 42);
            assert_eq!(errors.load(std::sync::atomic::Ordering::SeqCst), 1);
        }
        .with_subscriber(subscriber)
        .await;
    }

    const TEST_DEADLINE: Duration = Duration::from_millis(200);
    const TEST_SUCCESS_BUDGET: Duration = Duration::from_secs(10);

    fn recorded_shell(script: &str) -> (Command, std::fs::File) {
        use std::os::{fd::AsRawFd, unix::process::CommandExt};
        let file = tempfile::tempfile().unwrap();
        let child_file = file.try_clone().unwrap();
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        // SAFETY: only async-signal-safe getpid/write are called after fork.
        unsafe {
            command.pre_exec(move || {
                let pid = libc::getpid();
                if libc::write(
                    child_file.as_raw_fd(),
                    (&pid as *const libc::pid_t).cast(),
                    std::mem::size_of_val(&pid),
                ) < 0
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        (command, file)
    }
    fn recorded_pid(mut file: std::fs::File) -> i32 {
        use io::{Read, Seek};
        file.rewind().unwrap();
        let mut bytes = [0; std::mem::size_of::<i32>()];
        file.read_exact(&mut bytes).unwrap();
        i32::from_ne_bytes(bytes)
    }
    fn assert_reaped(pid: i32) {
        // SAFETY: WNOHANG does not wait; this child must already be reaped.
        assert_eq!(
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) },
            -1
        );
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }

    #[test]
    fn deadline_kills_and_reaps_the_child_group() {
        let (mut command, file) = recorded_shell("sleep 60 & wait");
        let error = command.deadline_output(TEST_DEADLINE).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        let timeout = error
            .get_ref()
            .unwrap()
            .downcast_ref::<ProcessTimeout>()
            .unwrap();
        assert!(timeout.program.contains("sh"));
        assert!(timeout.elapsed >= TEST_DEADLINE);
        let pid = recorded_pid(file);
        assert_reaped(pid);
        #[cfg(target_os = "linux")]
        assert_group_stopped(pid);
    }

    /// Wait until no live process remains in process group `pgid`.
    #[cfg(target_os = "linux")]
    fn assert_group_stopped(pgid: i32) {
        let deadline = Instant::now() + TEST_SUCCESS_BUDGET;
        loop {
            let mut running = false;
            for entry in std::fs::read_dir("/proc").unwrap().flatten() {
                let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
                    continue;
                };
                let Some((_, fields)) = stat.rsplit_once(')') else {
                    continue;
                };
                let fields: Vec<_> = fields.split_whitespace().collect();
                if fields.get(2).and_then(|p| p.parse::<i32>().ok()) == Some(pgid) {
                    running |= !matches!(fields.first(), Some(&"Z") | Some(&"X"));
                }
            }
            if !running {
                break;
            }
            assert!(Instant::now() < deadline, "surviving process group member");
            std::thread::yield_now();
        }
    }

    /// Kills a fixture's group if an assertion fails before it is disarmed.
    struct GroupCleanup(Option<i32>);
    impl Drop for GroupCleanup {
        fn drop(&mut self) {
            if let Some(pgid) = self.0 {
                kill_group(pgid as u32);
            }
        }
    }

    // The leader exits while its background child keeps stdout open. The
    // post-exit drain bound must kill that group, not leave it running.
    #[cfg(target_os = "linux")]
    #[test]
    fn post_exit_drain_overrun_kills_the_group_holding_a_pipe() {
        let (mut command, file) = recorded_shell("sleep 60 & exit 0");
        let result = command.deadline_output(TEST_SUCCESS_BUDGET);
        let pid = recorded_pid(file);
        let mut cleanup = GroupCleanup(Some(pid));
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert_reaped(pid);
        assert_group_stopped(pid);
        cleanup.0 = None;
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn async_post_exit_drain_overrun_kills_the_group_holding_a_pipe() {
        let (command, file) = recorded_shell("sleep 60 & exit 0");
        let mut command = tokio::process::Command::from(command);
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        let result = tokio::time::timeout(
            TEST_SUCCESS_BUDGET * 2,
            run_with_deadline_async(&mut command, TEST_SUCCESS_BUDGET),
        )
        .await
        .expect("deadline runner hung");
        let pid = recorded_pid(file);
        let mut cleanup = GroupCleanup(Some(pid));
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert_reaped(pid);
        assert_group_stopped(pid);
        cleanup.0 = None;
    }

    #[test]
    fn deadline_preserves_pinned_root_pre_exec_and_output_defaults() {
        use crate::safe_remove::{PassPinnedRoots, PinnedRoot};
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("marker"), b"pinned").unwrap();
        let pinned = PinnedRoot::admit(dir.path(), false).unwrap();
        let output = Command::new("cat")
            .arg(pinned.descriptor_path().join("marker"))
            .pass_pinned_roots()
            .deadline_output(TEST_SUCCESS_BUDGET)
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(output.stdout, b"pinned");
        let output = Command::new("cat")
            .deadline_output(TEST_SUCCESS_BUDGET)
            .unwrap();
        assert!(output.status.success());
        assert!(output.stdout.is_empty());
    }

    #[test]
    fn deadline_drains_large_stdout_and_stderr_concurrently() {
        let output = Command::new("sh")
            .args([
                "-c",
                "head -c 2097152 /dev/zero; head -c 2097152 /dev/zero >&2",
            ])
            .deadline_output(TEST_SUCCESS_BUDGET)
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout.len(), 2 * 1024 * 1024);
        assert_eq!(output.stderr.len(), 2 * 1024 * 1024);
    }

    #[test]
    fn deadline_pipeline_drains_and_bounds_both_children() {
        let producer = Command::new("cat");
        let mut consumer = Command::new("wc");
        consumer.arg("-c");
        let output = run_pipeline_with_deadline(
            producer,
            consumer,
            &vec![b'x'; 2 * 1024 * 1024],
            TEST_SUCCESS_BUDGET,
        )
        .unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8(output.stdout).unwrap().trim(), "2097152");
        let (producer, first) = recorded_shell("sleep 60");
        let (consumer, second) = recorded_shell("sleep 60");
        assert_eq!(
            run_pipeline_with_deadline(producer, consumer, b"", TEST_DEADLINE)
                .unwrap_err()
                .kind(),
            io::ErrorKind::TimedOut
        );
        assert_reaped(recorded_pid(first));
        assert_reaped(recorded_pid(second));
    }

    #[tokio::test]
    async fn async_deadline_kills_and_drains() {
        let mut command = tokio::process::Command::new("sh");
        command
            .args([
                "-c",
                "head -c 2097152 /dev/zero; head -c 2097152 /dev/zero >&2",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let output = run_with_deadline_async(&mut command, TEST_SUCCESS_BUDGET)
            .await
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout.len(), 2 * 1024 * 1024);
        assert_eq!(output.stderr.len(), 2 * 1024 * 1024);
        let (command, file) = recorded_shell("sleep 60 & wait");
        let mut command = tokio::process::Command::from(command);
        let error = crate::test_clock::frozen(async {
            let run = run_with_deadline_async(&mut command, TEST_DEADLINE);
            tokio::pin!(run);
            assert!(futures_util::poll!(&mut run).is_pending());
            tokio::time::advance(TEST_DEADLINE * 2).await;
            run.await.unwrap_err()
        })
        .await;
        assert!(error.get_ref().unwrap().is::<ProcessTimeout>());
        assert_reaped(recorded_pid(file));
    }

    #[test]
    fn labels_name_the_git_subcommand_or_first_argument() {
        let git = label(
            "git",
            &["-C", "/repo", "-c", "core.x=y", "--no-pager", "status"],
        );
        assert_eq!((git.program.as_str(), git.arg.as_str()), ("git", "status"));
        let sh = label("/bin/sh", &["-c", "echo"]);
        assert_eq!((sh.program.as_str(), sh.arg.as_str()), ("sh", "-c"));
        assert_eq!(label("git", &["-C", "/repo"]).arg, "");
        assert_eq!(label("x", &[&"a".repeat(100)]).arg.len(), 64);
    }

    #[test]
    fn labels_see_through_the_sandbox_exec_helper() {
        use crate::process_hardening::FencePlan;
        use crate::sandbox::exec_helper::{command, LandlockSpec, Spec};
        let spec = Spec {
            landlock: Some(LandlockSpec {
                repos_dir: "/r".into(),
                protected: vec!["/r/runtime".into()],
            }),
            fence: FencePlan::Clear {
                setgroups: Some(vec![4]),
            },
        };
        let mut wrapped = command(Path::new("/proc/self/exe"), &spec, "git");
        wrapped.args(["-C", "/repo", "rev-list", "--count"]);
        let label = ChildLabel::of(&wrapped);
        assert_eq!(
            (label.program.as_str(), label.arg.as_str()),
            ("git", "rev-list")
        );
    }

    #[test]
    fn timed_output_keeps_output_defaults() {
        // `cat` returns at once only when stdin is null, as with `output()`.
        let out = Command::new("sh")
            .args(["-c", "cat; echo out; echo err >&2"])
            .timed_output()
            .unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout, b"out\n");
        assert_eq!(out.stderr, b"err\n");
    }

    #[test]
    fn jobs_accumulate_spawns_and_child_time() {
        begin_job();
        Command::new("true").timed_status().unwrap();
        Command::new("sh")
            .args(["-c", "sleep 0.05"])
            .timed_output()
            .unwrap();
        let totals = end_job();
        assert_eq!(totals.spawns, 2);
        // The child is already running when `spawn()` returns, so part of its
        // sleep can land in the spawn time on a loaded machine; only the sum
        // is bounded below by it.
        assert!(totals.spawn + totals.child >= Duration::from_millis(50));
        // Outside a job nothing accumulates.
        Command::new("true").timed_status().unwrap();
        assert_eq!(end_job(), SpawnTotals::default());
    }

    /// A child polled to its exit is timed once, however many waits observe it.
    #[test]
    fn try_wait_times_a_child_once() {
        begin_job();
        let mut child = Command::new("true").timed_spawn().unwrap();
        while child.try_wait().unwrap().is_none() {
            std::thread::yield_now();
        }
        let polled = end_job();
        assert_eq!(polled.spawns, 1);
        assert!(polled.child > Duration::ZERO);
        begin_job();
        assert!(child.try_wait().unwrap().is_some());
        child.wait().unwrap();
        assert_eq!(end_job(), SpawnTotals::default());
    }

    #[test]
    fn lag_counts_only_lateness_past_the_threshold() {
        let period = Duration::from_millis(500);
        assert_eq!(scheduler_lag(Duration::from_millis(1400), period), None);
        assert_eq!(
            scheduler_lag(Duration::from_millis(1600), period),
            Some(Duration::from_millis(1100))
        );
    }

    #[test]
    fn process_stats_reads_this_process() {
        if cfg!(target_os = "linux") {
            let (rss_kb, threads) = process_stats();
            assert!(rss_kb > 0 && threads > 0);
        }
    }
}
