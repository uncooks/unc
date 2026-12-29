//! Owned, sandboxed package processes for custom MCP routes.
//! HTTP sessions and JSON-RPC routing consume this layer's stdin/stdout/exit API.
use std::{
    io,
    os::unix::process::CommandExt,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{ChildStderr, ChildStdin, ChildStdout},
    sync::{mpsc, watch},
    time::Instant,
};
use uuid::Uuid;

use crate::{
    engine::SignalSender,
    redaction::{Redactor, StreamKey, StreamRedactor},
    sandbox::Restriction,
    types::{AgentId, McpStdioCommand, McpStdioError, McpStdioUpstreamServer, Signal},
    ws_client::StdioMcpLaunchers,
};

pub(super) mod bridge;

pub(super) const MCP_CALL_TIMEOUT: Duration = Duration::from_secs(900);
pub(super) const STDIO_WRITE_TIMEOUT: Duration = Duration::from_secs(10);

const GRACE: Duration = Duration::from_secs(5);
const HEALTHY_UPTIME: Duration = Duration::from_secs(60);
const EXIT_POLL: Duration = Duration::from_millis(25);

#[derive(Clone, Debug)]
pub struct LaunchContext {
    pub agent_id: AgentId,
    pub working_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub repos_dir: Option<PathBuf>,
}
#[derive(Default)]
struct ContextState {
    context: Option<LaunchContext>,
    retired: bool,
}
/// Shared by all integration routes in exactly one proxy incarnation.
#[derive(Default)]
pub struct LaunchContextSlot(Mutex<ContextState>);
impl LaunchContextSlot {
    pub fn set(&self, context: LaunchContext) -> bool {
        let mut state = self.0.lock().unwrap();
        if state.retired || state.context.is_some() {
            return false;
        }
        state.context = Some(context);
        true
    }
    pub fn retire(&self) {
        self.0.lock().unwrap().retired = true;
    }
    #[cfg(test)]
    pub(crate) fn snapshot_for_test(&self) -> LaunchContext {
        self.snapshot().unwrap()
    }
    fn snapshot(&self) -> Option<LaunchContext> {
        let state = self.0.lock().unwrap();
        (!state.retired).then(|| state.context.clone()).flatten()
    }
}

#[derive(Clone)]
pub struct Producer {
    pub agent_id: AgentId,
    pub execution_generation: u64,
    pub spawn_incarnation_id: Uuid,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchError {
    Unavailable,
    Cooldown,
    Failed(McpStdioError),
}
#[derive(Debug, Clone, Copy)]
pub struct ChildExit {
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub error: Option<McpStdioError>,
    pub intentional: bool,
}
struct Control {
    pgid: Option<i32>,
    termination_started: bool,
    intentional: bool,
    error: Option<McpStdioError>,
}
/// Pipe and lifecycle authority for one attempted launch. Dropping a caller's
/// future does not drop the supervisor or transfer process ownership.
pub struct RunningChild {
    pub launch_id: Uuid,
    pub stdin: mpsc::Sender<Vec<u8>>,
    stdout: tokio::sync::Mutex<Option<ChildStdout>>,
    control: Arc<Mutex<Control>>,
    stop: watch::Sender<bool>,
    exited: watch::Receiver<Option<ChildExit>>,
    finished: watch::Receiver<bool>,
}
impl RunningChild {
    pub async fn take_stdout(&self) -> Option<ChildStdout> {
        self.stdout.lock().await.take()
    }
    pub fn exited(&self) -> watch::Receiver<Option<ChildExit>> {
        self.exited.clone()
    }
    pub fn stop(&self) {
        self.request_stop(true, None);
    }
    pub fn fail(&self, error: McpStdioError) {
        self.request_stop(false, Some(error));
    }
    fn request_stop(&self, intentional: bool, error: Option<McpStdioError>) {
        let mut control = self.control.lock().unwrap();
        if !control.termination_started {
            control.termination_started = true;
            control.intentional = intentional;
        }
        if control.error.is_none() && !control.intentional {
            control.error = error;
        }
        if let Some(pgid) = control.pgid {
            signal_group(pgid, libc::SIGTERM);
        }
        self.stop.send_replace(true);
    }
    pub async fn wait_finished(&self) {
        let mut finished = self.finished.clone();
        let _ = finished.wait_for(|done| *done).await;
    }
    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        self.control.lock().unwrap().pgid.map(|pid| pid as u32)
    }
}
#[derive(Default)]
struct CrashGuard {
    failures: u32,
    cooldown: Option<Instant>,
}
impl CrashGuard {
    fn admit(&mut self, now: Instant) -> bool {
        if self.cooldown.is_some_and(|until| until > now) {
            return false;
        }
        self.cooldown = None;
        true
    }
    fn exited(&mut self, uptime: Duration, intentional: bool, now: Instant) {
        if uptime >= HEALTHY_UPTIME {
            self.failures = 0;
            self.cooldown = None;
        } else if !intentional {
            self.failures = self.failures.saturating_add(1);
            if self.failures >= 3 {
                self.cooldown = Some(now + HEALTHY_UPTIME);
            }
        }
    }
}
struct RouteState {
    alias: String,
    retired: bool,
    active: Option<Arc<RunningChild>>,
    crashes: CrashGuard,
}
#[cfg(test)]
#[derive(Default)]
struct SpawnGate {
    arrived: tokio::sync::Notify,
    release: (Mutex<bool>, std::sync::Condvar),
    pid: std::sync::atomic::AtomicI32,
}
#[cfg(test)]
impl SpawnGate {
    fn arrive(&self, pid: i32) {
        self.pid.store(pid, std::sync::atomic::Ordering::SeqCst);
        self.arrived.notify_one();
        let (lock, changed) = &self.release;
        let mut ready = lock.lock().unwrap();
        while !*ready {
            ready = changed.wait(ready).unwrap();
        }
    }
    fn release(&self) {
        *self.release.0.lock().unwrap() = true;
        self.release.1.notify_all();
    }
}
/// One integration identity + launch configuration. Alias-only updates retain
/// the same process and crash budget; launch-config changes create a new route.
pub struct StdioRoute {
    pub config: McpStdioUpstreamServer,
    producer: Producer,
    context: Arc<LaunchContextSlot>,
    launchers: StdioMcpLaunchers,
    signals: SignalSender,
    state: Mutex<RouteState>,
    launch_gate: tokio::sync::Mutex<()>,
    bridge: Arc<bridge::Bridge>,
    #[cfg(test)]
    sandbox_override: Mutex<Option<Arc<crate::sandbox::Sandbox>>>,
    #[cfg(test)]
    spawn_gate: Mutex<Option<Arc<SpawnGate>>>,
}
impl StdioRoute {
    pub fn new(
        config: McpStdioUpstreamServer,
        alias: String,
        producer: Producer,
        context: Arc<LaunchContextSlot>,
        launchers: StdioMcpLaunchers,
        signals: SignalSender,
    ) -> Arc<Self> {
        let bridge = Arc::new(bridge::Bridge::new(env_redactor(&config)));
        Arc::new(Self {
            config,
            producer,
            context,
            launchers,
            signals,
            state: Mutex::new(RouteState {
                alias,
                retired: false,
                active: None,
                crashes: CrashGuard::default(),
            }),
            launch_gate: tokio::sync::Mutex::new(()),
            bridge,
            #[cfg(test)]
            sandbox_override: Mutex::new(None),
            #[cfg(test)]
            spawn_gate: Mutex::new(None),
        })
    }
    #[cfg(test)]
    pub(crate) fn set_test_sandbox(&self, sandbox: Arc<crate::sandbox::Sandbox>) {
        *self.sandbox_override.lock().unwrap() = Some(sandbox);
    }
    pub fn update_alias(&self, alias: String) {
        self.state.lock().unwrap().alias = alias;
    }
    /// Synchronous cancellation and SIGTERM only. Reaping never holds route or
    /// registry locks, and an in-flight spawn checks retirement before publication.
    pub fn retire(&self) {
        self.bridge.close();
        let mut state = self.state.lock().unwrap();
        state.retired = true;
        if let Some(child) = state.active.take() {
            child.stop();
        }
    }
    pub fn stop_active(&self) {
        if let Some(child) = self.state.lock().unwrap().active.as_ref() {
            child.stop();
        }
    }
    pub async fn ensure_started(self: &Arc<Self>) -> Result<Arc<RunningChild>, LaunchError> {
        // The detached owner completes installation/teardown even if an HTTP
        // caller disconnects while the blocking exec is in progress.
        let route = self.clone();
        tokio::spawn(async move { route.launch().await })
            .await
            .unwrap_or(Err(LaunchError::Unavailable))
    }
    async fn launch(self: Arc<Self>) -> Result<Arc<RunningChild>, LaunchError> {
        let _serial = self.launch_gate.lock().await;
        let context = self.context.snapshot().ok_or(LaunchError::Unavailable)?;
        if context.agent_id != self.producer.agent_id {
            return Err(LaunchError::Unavailable);
        }
        let active = {
            let mut state = self.state.lock().unwrap();
            if state.retired {
                return Err(LaunchError::Unavailable);
            }
            if !state.crashes.admit(Instant::now()) {
                return Err(LaunchError::Cooldown);
            }
            state.active.clone()
        };
        if let Some(child) = active {
            if child.exited.borrow().is_none() && !*child.stop.borrow() {
                return Ok(child);
            }
            child.wait_finished().await;
        }
        {
            let mut state = self.state.lock().unwrap();
            if state.retired || self.context.snapshot().is_none() {
                return Err(LaunchError::Unavailable);
            }
            if !state.crashes.admit(Instant::now()) {
                return Err(LaunchError::Cooldown);
            }
        }
        let launch_id = Uuid::new_v4();
        let program = match self.config.command {
            McpStdioCommand::Npx => self.launchers.npx.clone(),
            McpStdioCommand::Uvx => self.launchers.uvx.clone(),
        };
        let Some(program) = program else {
            return self
                .launch_failed(launch_id, McpStdioError::LauncherNotFound)
                .await;
        };
        let exit_events = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child())
        {
            Ok(events) => events,
            Err(_) => {
                return self
                    .launch_failed(launch_id, McpStdioError::SpawnFailed)
                    .await
            }
        };
        let config = self.config.clone();
        #[cfg(test)]
        let sandbox_override = self.sandbox_override.lock().unwrap().clone();
        #[cfg(test)]
        let spawn_gate = self.spawn_gate.lock().unwrap().clone();
        let spawned = crate::blocking::run_blocking(move || {
            #[cfg(test)]
            let sandbox = sandbox_override
                .map(|sandbox| sandbox.agent(&context.agent_id.0))
                .unwrap_or_else(|| crate::sandbox::agent(&context.agent_id.0));
            #[cfg(not(test))]
            let sandbox = crate::sandbox::agent(&context.agent_id.0);
            let child = spawn_child(&program, &config, &context, &sandbox)?;
            #[cfg(test)]
            if let Some(gate) = spawn_gate {
                gate.arrive(child.pid());
            }
            Ok::<_, io::Error>(child)
        })
        .await;
        let mut owned = match spawned {
            Ok(Ok(child)) => child,
            _ => {
                return self
                    .launch_failed(launch_id, McpStdioError::SpawnFailed)
                    .await
            }
        };
        let started = Instant::now();
        let child = owned.0.as_mut().unwrap();
        let pipes = (|| -> io::Result<_> {
            Ok((
                ChildStdin::from_std(child.stdin.take().unwrap())?,
                ChildStdout::from_std(child.stdout.take().unwrap())?,
                ChildStderr::from_std(child.stderr.take().unwrap())?,
            ))
        })();
        let (stdin, stdout, stderr) = match pipes {
            Ok(pipes) => pipes,
            Err(_) => {
                drop(owned);
                return self
                    .launch_failed(launch_id, McpStdioError::SpawnFailed)
                    .await;
            }
        };
        let control = Arc::new(Mutex::new(Control {
            pgid: Some(owned.pid()),
            termination_started: false,
            intentional: false,
            error: None,
        }));
        let (stop, _) = watch::channel(false);
        let (exited, exit_rx) = watch::channel(None);
        let (finished, finish_rx) = watch::channel(false);
        let (input, messages) = mpsc::channel(64);
        let handle = Arc::new(RunningChild {
            launch_id,
            stdin: input,
            stdout: tokio::sync::Mutex::new(Some(stdout)),
            control,
            stop,
            exited: exit_rx,
            finished: finish_rx,
        });
        let stderr_tail = Arc::new(Mutex::new(Tail::default()));
        let stderr_task = tokio::spawn(drain_stderr(
            stderr,
            self.config.env.values().cloned().collect(),
            stderr_tail.clone(),
        ));
        tokio::spawn(write_stdin(
            stdin,
            messages,
            handle.stop.subscribe(),
            Arc::downgrade(&handle),
        ));
        let supervisor_handle = handle.clone();
        let supervisor_route = self.clone();
        tokio::spawn(async move {
            supervisor_route
                .supervise(
                    owned,
                    supervisor_handle,
                    started,
                    StderrCapture {
                        task: stderr_task,
                        tail: stderr_tail,
                    },
                    CompletionChannels { exited, finished },
                    exit_events,
                )
                .await;
        });
        {
            let mut state = self.state.lock().unwrap();
            if state.retired || self.context.snapshot().is_none() {
                handle.stop();
                return Err(LaunchError::Unavailable);
            }
            state.active = Some(handle.clone());
        }
        Ok(handle)
    }
    async fn launch_failed(
        &self,
        launch_id: Uuid,
        error: McpStdioError,
    ) -> Result<Arc<RunningChild>, LaunchError> {
        let should_emit = {
            let mut state = self.state.lock().unwrap();
            state.crashes.exited(Duration::ZERO, false, Instant::now());
            !state.retired && self.context.snapshot().is_some()
        };
        if should_emit {
            self.emit(
                launch_id,
                ChildExit {
                    exit_code: None,
                    signal: None,
                    intentional: false,
                    error: Some(error),
                },
                String::new(),
            )
            .await;
        }
        Err(LaunchError::Failed(error))
    }
    async fn supervise(
        self: Arc<Self>,
        mut owned: OwnedChild,
        handle: Arc<RunningChild>,
        started: Instant,
        stderr: StderrCapture,
        completion: CompletionChannels,
        mut exit_events: tokio::signal::unix::Signal,
    ) {
        let CompletionChannels { exited, finished } = completion;
        let mut stop = handle.stop.subscribe();
        let pid = owned.pid();
        let mut owns_leader = true;
        let observed = loop {
            match observe_exit(pid) {
                Ok(Some(exit)) => break Some(exit),
                Ok(None) => {}
                Err(error) if error.raw_os_error() == Some(libc::EINTR) => continue,
                Err(_) => {
                    // Without an owned waitable child, group signals are unsafe.
                    handle.control.lock().unwrap().pgid = None;
                    owned.0.take();
                    owns_leader = false;
                    break Some(ChildExit {
                        exit_code: None,
                        signal: None,
                        error: Some(McpStdioError::SpawnFailed),
                        intentional: false,
                    });
                }
            }
            if *stop.borrow() {
                break None;
            }
            tokio::select! { _ = tokio::time::sleep(EXIT_POLL) => {}, _ = stop.changed() => {}, _ = exit_events.recv() => {} }
        };
        let uptime = started.elapsed();
        let (intentional, error) = {
            let mut control = handle.control.lock().unwrap();
            control.termination_started = true;
            (control.intentional, control.error)
        };
        let mut exit = observed.unwrap_or(ChildExit {
            exit_code: None,
            signal: None,
            error: None,
            intentional,
        });
        exit.intentional = intentional;
        exit.error = error.or(exit.error);
        exited.send_replace(Some(exit));
        // Keep the unreaped leader as the pgid ownership fence until the final
        // signal. No wait()/try_wait() may run before this group kill.
        if owns_leader {
            signal_group(pid, libc::SIGTERM);
            tokio::time::sleep(GRACE).await;
            {
                let mut control = handle.control.lock().unwrap();
                signal_group(pid, libc::SIGKILL);
                control.pgid = None;
            }
            if let Ok(Some(status)) = observe_exit(pid) {
                if observed.is_none() {
                    exit.exit_code = status.exit_code;
                    exit.signal = status.signal;
                }
            }
            if let Ok(Ok(status)) = crate::blocking::run_blocking(move || owned.reap()).await {
                if observed.is_none() {
                    use std::os::unix::process::ExitStatusExt;
                    exit.exit_code = status.code();
                    exit.signal = status.signal();
                }
            }
        }
        handle.stop.send_replace(true);
        let tail = stderr.finish().await;
        let emit = {
            let mut state = self.state.lock().unwrap();
            let control = handle.control.lock().unwrap();
            exit.intentional = control.intentional;
            exit.error = control.error.or(exit.error);
            state
                .crashes
                .exited(uptime, exit.intentional, Instant::now());
            if state
                .active
                .as_ref()
                .is_some_and(|active| active.launch_id == handle.launch_id)
            {
                state.active = None;
            }
            !exit.intentional
        };
        // Pipe users unblock before durable publication, which can await outbox capacity.
        finished.send_replace(true);
        if emit {
            self.emit(handle.launch_id, exit, tail).await;
        }
    }
    async fn emit(&self, launch_id: Uuid, exit: ChildExit, stderr_tail: String) {
        let alias = self.state.lock().unwrap().alias.clone();
        let signal = Signal::McpStdioExited {
            agent_id: self.producer.agent_id.clone(),
            execution_generation: self.producer.execution_generation,
            spawn_incarnation_id: self.producer.spawn_incarnation_id,
            alias,
            integration_id: self.config.integration_id.clone(),
            launch_id,
            command: self.config.command,
            package: self.config.package.clone(),
            exit_code: exit.exit_code,
            signal: exit.signal,
            error: exit.error,
            stderr_tail,
        };
        if self.signals.send(signal).await.is_err() {
            tracing::warn!("MCP stdio exit signal publication failed");
        }
    }
}

/// Private registry of the route's env values, the same set its stderr drain
/// masks. `None` when any value cannot be registered.
fn env_redactor(config: &McpStdioUpstreamServer) -> Option<Redactor> {
    let redactor = Redactor::default();
    config
        .env
        .values()
        .all(|secret| redactor.register(secret.as_bytes()).is_ok())
        .then_some(redactor)
}
fn launch_args(config: &McpStdioUpstreamServer) -> Vec<String> {
    let mut args = match config.command {
        McpStdioCommand::Npx => vec!["--yes".into(), "--".into()],
        McpStdioCommand::Uvx => vec![],
    };
    args.push(config.package.clone());
    args.extend(config.args.iter().cloned());
    args
}
/// Production spawn path; the test-only launcher selection never bypasses this
/// sandbox check, environment assembly, priority or process-group ownership.
fn spawn_child(
    program: &std::path::Path,
    config: &McpStdioUpstreamServer,
    context: &LaunchContext,
    sandbox: &Restriction,
) -> io::Result<OwnedChild> {
    config
        .validate()
        .map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    if !matches!(sandbox, Restriction::Ruleset(_)) || !program.is_absolute() {
        return Err(io::Error::from_raw_os_error(libc::EACCES));
    }
    let mut command = Command::new(program);
    command
        .args(launch_args(config))
        .current_dir(&context.working_dir)
        .env_clear()
        .envs(crate::agent_env::agent_base_env(&[]))
        .envs(config.env.iter())
        .env_remove(crate::agent_env::MISE_TRUSTED_CONFIG_PATHS)
        .envs(crate::agent_env::mise_ignore(context.repos_dir.as_deref()))
        .env("XDG_CACHE_HOME", &context.cache_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // SAFETY: setsid is async-signal-safe and changes only the child.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    crate::priority::Tier::Workload.apply_std(&mut command);
    sandbox.apply_std(&mut command);
    command.spawn().map(|child| OwnedChild(Some(child)))
}
/// Notifications completed by the child supervisor after exit and cleanup.
struct CompletionChannels {
    exited: watch::Sender<Option<ChildExit>>,
    finished: watch::Sender<bool>,
}
struct OwnedChild(Option<Child>);
impl OwnedChild {
    fn pid(&self) -> i32 {
        self.0.as_ref().unwrap().id() as i32
    }
    fn reap(&mut self) -> io::Result<std::process::ExitStatus> {
        let result = self.0.as_mut().unwrap().wait();
        if result.is_ok()
            || result
                .as_ref()
                .is_err_and(|error| error.raw_os_error() == Some(libc::ECHILD))
        {
            self.0 = None;
        }
        result
    }
}
impl Drop for OwnedChild {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            signal_group(child.id() as i32, libc::SIGKILL);
            // Panic/cancellation cleanup must not block a Tokio worker on waitpid.
            let _ = std::thread::Builder::new()
                .name("mcp-stdio-reap".into())
                .spawn(move || {
                    let _ = child.wait();
                });
        }
    }
}
fn signal_group(pgid: i32, signal: i32) {
    // SAFETY: pgid names a setsid leader owned and not reaped by this supervisor.
    unsafe {
        libc::kill(-pgid, signal);
    }
}
#[cfg(target_os = "linux")]
fn observe_exit(pid: i32) -> io::Result<Option<ChildExit>> {
    // SAFETY: siginfo is zero-initialized output storage; WNOWAIT preserves our
    // unreaped child as the process-group identity fence.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        if libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        ) < 0
        {
            return Err(io::Error::last_os_error());
        }
        if info.si_pid() == 0 {
            return Ok(None);
        }
        Ok(Some(ChildExit {
            exit_code: (info.si_code == libc::CLD_EXITED).then(|| info.si_status()),
            signal: (info.si_code != libc::CLD_EXITED).then(|| info.si_status()),
            error: None,
            intentional: false,
        }))
    }
}
#[cfg(not(target_os = "linux"))]
fn observe_exit(_: i32) -> io::Result<Option<ChildExit>> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}

async fn write_stdin(
    mut stdin: ChildStdin,
    mut messages: mpsc::Receiver<Vec<u8>>,
    mut stop: watch::Receiver<bool>,
    child: std::sync::Weak<RunningChild>,
) {
    loop {
        let message = tokio::select! {
            _ = stop.wait_for(|stop| *stop) => break,
            message = messages.recv() => message,
        };
        let Some(mut message) = message else {
            break;
        };
        if message.last() != Some(&b'\n') {
            message.push(b'\n');
        }
        tokio::select! {
            _ = stop.wait_for(|stop| *stop) => break,
            result = tokio::time::timeout(STDIO_WRITE_TIMEOUT, stdin.write_all(&message)) => {
                if !matches!(result, Ok(Ok(()))) {
                    tracing::warn!("MCP stdio pipe write failed or timed out");
                    if let Some(child) = child.upgrade() { child.request_stop(false, None); }
                    break;
                }
            },
        }
    }
}

#[derive(Default)]
struct Tail(Vec<u8>);
impl Tail {
    fn push(&mut self, bytes: &[u8]) {
        self.0.extend_from_slice(bytes);
        if self.0.len() > 4096 {
            self.0.drain(..self.0.len() - 4096);
        }
    }
    fn text(&self) -> String {
        let text = String::from_utf8_lossy(&self.0);
        let mut start = text.len().saturating_sub(4096);
        while !text.is_char_boundary(start) {
            start += 1;
        }
        text[start..].to_string()
    }
}
struct StderrCapture {
    task: tokio::task::JoinHandle<()>,
    tail: Arc<Mutex<Tail>>,
}
impl StderrCapture {
    async fn finish(mut self) -> String {
        if tokio::time::timeout(Duration::from_secs(1), &mut self.task)
            .await
            .is_err()
        {
            self.task.abort();
        }
        self.tail.lock().unwrap().text()
    }
}
async fn drain_stderr(
    mut stderr: ChildStderr,
    secrets: Vec<crate::kbs::SecretString>,
    tail: Arc<Mutex<Tail>>,
) {
    let redactor = Redactor::default();
    for secret in secrets {
        if redactor.register(secret.as_bytes()).is_err() {
            return;
        }
    }
    let mut redaction = StreamRedactor::with_redactor(redactor);
    let key = StreamKey::new("mcp", "launch", "stderr");
    let mut bytes = [0; 8192];
    loop {
        match stderr.read(&mut bytes).await {
            Ok(0) | Err(_) => break,
            Ok(size) => tail.lock().unwrap().push(&redaction.push(
                &key,
                &bytes[..size],
                Instant::now().into_std(),
            )),
        }
    }
    tail.lock().unwrap().push(&redaction.finish(&key));
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::{collections::HashMap, os::unix::fs::PermissionsExt, path::Path};
    use tokio::io::{AsyncBufReadExt, BufReader};

    pub(crate) struct Fixture {
        pub root: tempfile::TempDir,
        pub context: Arc<LaunchContextSlot>,
        pub sandbox: Arc<crate::sandbox::Sandbox>,
        pub launchers: StdioMcpLaunchers,
        pub config: McpStdioUpstreamServer,
        pub signals: SignalSender,
    }
    impl Fixture {
        pub fn new(script: &str) -> Option<Self> {
            if crate::sandbox::kernel_abi().is_none_or(|abi| abi < crate::sandbox::MIN_ABI) {
                eprintln!("skipping stdio child test: Landlock unavailable");
                return None;
            }
            let root = tempfile::tempdir_in(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .unwrap()
                    .join("target"),
            )
            .unwrap();
            let repos = root.path().join("repos");
            let cwd = repos.join("worktrees/42");
            let cache = repos.join("runtime/42/playwright-cache");
            std::fs::create_dir_all(&cwd).unwrap();
            std::fs::create_dir_all(&cache).unwrap();
            let layout =
                crate::sandbox::Layout::prepare(&repos, &root.path().join("home")).unwrap();
            let sandbox = Arc::new(crate::sandbox::Sandbox::new(layout));
            let program = cwd.join("launcher");
            std::fs::write(&program, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
            let context = Arc::new(LaunchContextSlot::default());
            context.set(LaunchContext {
                agent_id: AgentId::new("42"),
                working_dir: cwd,
                cache_dir: cache,
                repos_dir: Some(repos),
            });
            Some(Self {
                root,
                sandbox,
                context,
                launchers: StdioMcpLaunchers {
                    npx: Some(program.clone()),
                    uvx: Some(program),
                },
                config: McpStdioUpstreamServer {
                    integration_id: "integration".into(),
                    command: McpStdioCommand::Npx,
                    package: "fixture-package".into(),
                    args: vec!["--flag".into(), "two words".into()],
                    env: HashMap::new(),
                },
                signals: crate::engine::RuntimeEngine::new().signal_sender(),
            })
        }
        pub fn route(&self) -> Arc<StdioRoute> {
            let route = StdioRoute::new(
                self.config.clone(),
                "custom".into(),
                Producer {
                    agent_id: AgentId::new("42"),
                    execution_generation: 3,
                    spawn_incarnation_id: Uuid::new_v4(),
                },
                self.context.clone(),
                self.launchers.clone(),
                self.signals.clone(),
            );
            route.set_test_sandbox(self.sandbox.clone());
            route
        }
    }
    async fn line(stdout: &mut BufReader<ChildStdout>) -> String {
        let mut line = String::new();
        stdout.read_line(&mut line).await.unwrap();
        line.trim_end().into()
    }
    pub(crate) async fn finish(child: &RunningChild) {
        child.stop();
        let mut exit = child.exited();
        let _ = exit.wait_for(|exit| exit.is_some()).await;
        tokio::time::advance(GRACE + Duration::from_millis(1)).await;
        child.wait_finished().await;
    }
    #[test]
    fn crash_guard_has_a_cooldown_and_does_not_penalize_intentional_stops() {
        let mut guard = CrashGuard::default();
        let now = Instant::now();
        for _ in 0..3 {
            assert!(guard.admit(now));
            guard.exited(Duration::ZERO, true, now);
        }
        assert_eq!(guard.failures, 0);
        for _ in 0..3 {
            assert!(guard.admit(now));
            guard.exited(Duration::ZERO, false, now);
        }
        assert!(!guard.admit(now + Duration::from_secs(59)));
        assert!(guard.admit(now + HEALTHY_UPTIME));
        guard.exited(Duration::ZERO, false, now + HEALTHY_UPTIME);
        assert!(!guard.admit(now + HEALTHY_UPTIME));
        guard.exited(HEALTHY_UPTIME, false, now + HEALTHY_UPTIME);
        assert!(guard.admit(now + HEALTHY_UPTIME));
        assert_eq!(guard.failures, 0);
    }
    #[test]
    fn launch_arguments_keep_package_and_flags_separate() {
        let config = McpStdioUpstreamServer {
            integration_id: "id".into(),
            command: McpStdioCommand::Npx,
            package: "@scope/pkg@1.2.3".into(),
            args: vec!["--flag".into(), "two words".into()],
            env: HashMap::new(),
        };
        assert_eq!(
            launch_args(&config),
            ["--yes", "--", "@scope/pkg@1.2.3", "--flag", "two words"]
        );
        let uvx = McpStdioUpstreamServer {
            command: McpStdioCommand::Uvx,
            ..config
        };
        assert_eq!(
            launch_args(&uvx),
            ["@scope/pkg@1.2.3", "--flag", "two words"]
        );
    }
    #[test]
    fn stderr_redaction_precedes_tail_cut_and_handles_chunk_boundaries_and_overlap() {
        let secret = format!("{}end", "秘密".repeat(1000));
        let redactor = Redactor::default().with_min_secret_bytes(1);
        for value in [&secret, "abcdef", "cdefgh", ""] {
            redactor.register(value.as_bytes()).unwrap();
        }
        let key = StreamKey::new("42", "launch", "stderr");
        let mut stream = StreamRedactor::with_redactor(redactor);
        let mut tail = Tail::default();
        let input = format!(
            "{}{} abcdefgh {}",
            "日".repeat(3000),
            secret,
            "🙂".repeat(5)
        );
        for chunk in input.as_bytes().chunks(17) {
            tail.push(&stream.push(&key, chunk, std::time::Instant::now()));
        }
        tail.push(&stream.finish(&key));
        let text = tail.text();
        assert!(text.len() <= 4096);
        assert!(!text.contains("秘密"));
        assert!(!text.contains("end"));
        assert!(!text.contains("abcdef"));
        assert!(text.contains("[redacted]"));
        assert!(text.ends_with(&"🙂".repeat(5)));
        assert!(!text.contains('\u{fffd}'));
    }
    #[tokio::test]
    async fn child_lifecycle_keeps_env_private_and_stdin_stdout_owned() {
        crate::test_clock::frozen(async {
            let Some(mut fx) = Fixture::new("printf '%s\\n' \"$@\"; pwd; printf '%s\\n' \"$XDG_CACHE_HOME\"; env | cut -d= -f1 | sort; printf 'READY\\n'; cat") else {return};
            fx.config.env.insert("PRIVATE_TEST_KEY".into(), "secret-value".into());
            let route = fx.route(); let child = route.ensure_started().await.unwrap();
            assert_eq!(route.ensure_started().await.unwrap().launch_id, child.launch_id);
            let mut stdout = BufReader::new(child.take_stdout().await.unwrap());
            for arg in ["--yes", "--", "fixture-package", "--flag", "two words"] { assert_eq!(line(&mut stdout).await,arg); }
            assert_eq!(line(&mut stdout).await, fx.context.snapshot().unwrap().working_dir.display().to_string());
            assert_eq!(line(&mut stdout).await, fx.context.snapshot().unwrap().cache_dir.display().to_string());
            let mut env = vec![]; loop { let name = line(&mut stdout).await; if name == "READY" {break} env.push(name); }
            assert!(env.iter().any(|name| name == "PRIVATE_TEST_KEY"));
            for name in ["UNC_MCP_SESSION_TOKEN", "UNC_MCP_PROXY_TOKEN", "UNC_RUNTIME_API_KEY", "DATABASE_URL"] { assert!(!env.iter().any(|key| key == name)); }
            child.stdin.send(br#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#.to_vec()).await.unwrap();
            assert!(line(&mut stdout).await.contains("initialize"));
            let pid = child.pid().unwrap();
            assert_eq!(unsafe { libc::getpgid(pid as i32) }, pid as i32);
            assert_eq!(unsafe { libc::getpriority(libc::PRIO_PROCESS,pid) }, crate::priority::WORKLOAD_NICE);
            finish(&child).await; assert!(child.pid().is_none());
            assert!(route.ensure_started().await.is_ok());
            route.retire();
            // A retired route never creates another child.
            assert!(matches!(route.ensure_started().await,Err(LaunchError::Unavailable)));
        }).await;
    }
    #[tokio::test]
    async fn launch_context_and_retirement_gate_spawns_and_refuse_unconfined_children() {
        crate::test_clock::frozen(async {
            let Some(fx) = Fixture::new("cat") else {
                return;
            };
            let unset = Arc::new(LaunchContextSlot::default());
            let route = StdioRoute::new(
                fx.config.clone(),
                "custom".into(),
                Producer {
                    agent_id: AgentId::new("42"),
                    execution_generation: 1,
                    spawn_incarnation_id: Uuid::new_v4(),
                },
                unset.clone(),
                fx.launchers.clone(),
                fx.signals.clone(),
            );
            assert!(matches!(
                route.ensure_started().await,
                Err(LaunchError::Unavailable)
            ));
            unset.retire();
            assert!(!unset.set(fx.context.snapshot().unwrap()));
            let context = fx.context.snapshot().unwrap();
            for restriction in [Restriction::None, Restriction::Failed] {
                assert!(spawn_child(
                    fx.launchers.npx.as_ref().unwrap(),
                    &fx.config,
                    &context,
                    &restriction
                )
                .is_err());
            }
            let route = fx.route();
            route.retire();
            assert!(matches!(
                route.ensure_started().await,
                Err(LaunchError::Unavailable)
            ));
            assert!(!fx.root.path().join("unexpected").exists());
        })
        .await;
    }
    #[tokio::test]
    async fn unexpected_exit_emits_once_and_missing_launcher_hits_cooldown() {
        crate::test_clock::frozen(async {
            let Some(mut fx) = Fixture::new("printf 'secret-value\\n' >&2; exit 23") else {
                return;
            };
            fx.config.env.insert("KEY".into(), "secret-value".into());
            let mut signals = fx.signals.subscribe();
            let route = fx.route();
            let child = route.ensure_started().await.unwrap();
            let mut exit = child.exited();
            let observed = *exit.wait_for(|exit| exit.is_some()).await.unwrap();
            assert_eq!(observed.unwrap().exit_code, Some(23));
            route.retire();
            tokio::time::advance(GRACE + Duration::from_millis(1)).await;
            child.wait_finished().await;
            let Signal::McpStdioExited {
                launch_id,
                exit_code,
                stderr_tail,
                command,
                package,
                ..
            } = signals.recv().await.unwrap()
            else {
                panic!()
            };
            assert_eq!(launch_id, child.launch_id);
            assert_eq!(exit_code, Some(23));
            assert_eq!(command, McpStdioCommand::Npx);
            assert_eq!(package, "fixture-package");
            assert!(stderr_tail.contains("[redacted]"));
            assert!(!stderr_tail.contains("secret-value"));
            assert!(signals.try_recv().is_err());
            fx.launchers.npx = None;
            let failed = fx.route();
            for _ in 0..3 {
                assert!(matches!(
                    failed.ensure_started().await,
                    Err(LaunchError::Failed(McpStdioError::LauncherNotFound))
                ));
                let _ = signals.recv().await.unwrap();
            }
            failed.update_alias("renamed".into());
            assert!(matches!(
                failed.ensure_started().await,
                Err(LaunchError::Cooldown)
            ));
            assert!(signals.try_recv().is_err());
            tokio::time::advance(HEALTHY_UPTIME).await;
            assert!(matches!(
                failed.ensure_started().await,
                Err(LaunchError::Failed(McpStdioError::LauncherNotFound))
            ));
        })
        .await;
    }
    #[tokio::test]
    async fn teardown_kills_descendants_after_the_leader_exits_without_reusing_pgid() {
        crate::test_clock::frozen(async {
            let Some(fx) = Fixture::new(
                r#"sh -c 'trap "" TERM; : > descendant-ready; while :; do sleep 1; done' &
                descendant=$!
                while [ ! -e descendant-ready ]; do sleep 0.01; done
                printf '%s\n' "$descendant"
                exit 7"#,
            ) else {
                return;
            };
            let route = fx.route();
            let child = route.ensure_started().await.unwrap();
            let mut stdout = BufReader::new(child.take_stdout().await.unwrap());
            let descendant: i32 = line(&mut stdout).await.parse().unwrap();
            let mut exit = child.exited();
            let observed = *exit.wait_for(|exit| exit.is_some()).await.unwrap();
            assert_eq!(observed.unwrap().exit_code, Some(7));
            let pgid = child.pid().unwrap();
            assert_eq!(crate::engine::process_tree::read_pgid(descendant as u32), Some(pgid));
            // Readiness confirms TERM is ignored before the leader exits. The
            // live descendant must survive until the supervisor escalates.
            assert!(crate::engine::process_tree::process_is_running(descendant as u32));
            tokio::time::advance(GRACE + Duration::from_millis(1)).await;
            child.wait_finished().await;
            assert!(child.pid().is_none());
            // SIGKILL and stderr EOF do not synchronously finish every group
            // member's kernel exit. Leader reaping is not a descendant barrier.
            // Use wall time: this test's Tokio clock is deliberately stationary.
            tokio::task::spawn_blocking(move || {
                let deadline = std::time::Instant::now() + Duration::from_secs(5);
                let initial = std::fs::read_to_string(format!("/proc/{descendant}/stat")).ok();
                let mut observed_running = false;
                loop {
                    let descendant_running = crate::engine::process_tree::process_is_running(descendant as u32);
                    let group_running = crate::engine::process_tree::process_group_has_running_members(pgid);
                    if !descendant_running && !group_running { break; }
                    observed_running = true;
                    assert!(std::time::Instant::now() < deadline,
                        "SIGKILLed group {pgid} retains executable members; descendant /proc stat: {:?}",
                        std::fs::read_to_string(format!("/proc/{descendant}/stat")));
                    std::thread::sleep(Duration::from_millis(5));
                }
                if observed_running { eprintln!("descendant group exit completed after leader reap; initial descendant stat: {initial:?}"); }
            }).await.unwrap();
            // Authority is revoked before any subsequent stop can signal a
            // recycled process group, independently of descendant observation.
            child.stop();
            assert!(child.pid().is_none());
        })
        .await;
    }
    #[tokio::test]
    async fn real_npx_preserves_package_binary_and_leading_dash_arguments() {
        let launchers = StdioMcpLaunchers::discover();
        let Some(npx) = launchers.npx else {
            eprintln!("skipping: npx unavailable");
            return;
        };
        let Some(mut fx) = Fixture::new("cat") else {
            return;
        };
        let cwd = fx.context.snapshot().unwrap().working_dir;
        let package = cwd.join("package");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("package.json"), r#"{"name":"stdio-argv-fixture","version":"1.0.0","bin":{"stdio-argv-fixture":"cli.js"}}"#).unwrap();
        std::fs::write(package.join("cli.js"), "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2))+'\\n');process.stdin.resume();\n").unwrap();
        std::fs::set_permissions(
            package.join("cli.js"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        fx.launchers.npx = Some(npx);
        fx.config.package = format!("file:{}", package.display());
        fx.config
            .env
            .insert("NPM_CONFIG_OFFLINE".into(), "true".into());
        fx.config.env.insert(
            "NPM_CONFIG_CACHE".into(),
            cwd.join("npm-cache").display().to_string().into(),
        );
        let route = fx.route();
        let child = route.ensure_started().await.unwrap();
        let mut stdout = BufReader::new(child.take_stdout().await.unwrap());
        let output = tokio::time::timeout(Duration::from_secs(20), line(&mut stdout))
            .await
            .unwrap();
        route.retire();
        tokio::time::timeout(Duration::from_secs(8), child.wait_finished())
            .await
            .unwrap();
        assert_eq!(output, r#"["--flag","two words"]"#);
    }
    #[tokio::test]
    async fn caller_cancellation_and_retirement_during_exec_keep_the_supervisor_owner() {
        for retire_during_spawn in [true, false] {
            let Some(fx) = Fixture::new("cat") else {
                return;
            };
            let route = fx.route();
            let gate = Arc::new(SpawnGate::default());
            *route.spawn_gate.lock().unwrap() = Some(gate.clone());
            let owner = tokio::spawn({
                let route = route.clone();
                async move { route.ensure_started().await }
            });
            gate.arrived.notified().await;
            let pid = gate.pid.load(std::sync::atomic::Ordering::SeqCst);
            owner.abort();
            if retire_during_spawn {
                let now = std::time::Instant::now();
                route.retire();
                assert!(now.elapsed() < Duration::from_millis(100));
            }
            gate.release();
            if !retire_during_spawn {
                let child = route.ensure_started().await.unwrap();
                assert_eq!(child.pid(), Some(pid as u32));
                route.retire();
                tokio::time::timeout(Duration::from_secs(8), child.wait_finished())
                    .await
                    .unwrap();
            }
            tokio::time::timeout(Duration::from_secs(8), async {
                while std::path::Path::new(&format!("/proc/{pid}")).exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("spawned leader was not reaped");
            assert!(matches!(
                route.ensure_started().await,
                Err(LaunchError::Unavailable)
            ));
        }
    }
}
