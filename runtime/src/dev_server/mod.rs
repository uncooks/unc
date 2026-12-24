//! Per-agent dev-server supervisor.
//!
//! Spawns a shell command in its own process group (via `setsid`), injects
//! `PORT=<port>` into its environment, and probes for readiness by attempting
//! a TCP connection to `127.0.0.1:<port>`. Request setup failures reject the
//! command ACK. The supervisor emits `DevServerStarted` on readiness and
//! `DevServerFailed { phase: boot }` on a readiness timeout or early exit.
//! After readiness, a clean exit emits `DevServerStopped`; an abnormal exit
//! or wait error emits `DevServerFailed { phase: post_ready }`.
//!
//! Engine-forced teardown (StopAgent, StopDevServer, stop_all_agents, AgentExited)
//! is handled by `RuntimeEngine::stop_dev_server_for_agent`, which sets the
//! `stopped` flag, emits `DevServerStopped`, drops the handle (signalling the
//! background task), and spawns `kill_pgroup_graceful`.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, RwLock};

use crate::engine::SignalSender;
use crate::types::{AgentId, Signal};

/// Maximum time to wait for the dev server to accept connections.
const BOOT_TIMEOUT: Duration = Duration::from_secs(30);
/// Poll interval during readiness probe.
const POLL_INTERVAL: Duration = Duration::from_millis(250);
/// Grace period between SIGTERM and SIGKILL when killing the process group.
const SIGTERM_GRACE: Duration = Duration::from_secs(5);

// ── Handle ───────────────────────────────────────────────────────────────────

/// A running dev server attached to one agent.
///
/// Stored in `RuntimeEngine::dev_servers` keyed by `AgentId`.
pub struct DevServerHandle {
    pub dev_server_id: String,
    pub execution_generation: Option<u64>,
    pub spawn_incarnation_id: Option<uuid::Uuid>,
    /// The loopback port the dev server is listening on (or will listen on).
    /// Allocated before spawn and injected as `PORT=<port>` into the process
    /// environment.  Readable by the preview-tunnel proxy before the server
    /// has finished its readiness probe.
    pub port: u16,
    /// Linux/macOS process-group id == pid because `setsid` makes the child
    /// the session/group leader.
    pub pgid: i32,
    /// Set to `true` by the engine *before* dropping the handle so the
    /// background task knows the engine already emitted `DevServerStopped`
    /// and skips its own emission.
    pub stopped: Arc<AtomicBool>,
    /// Dropping this token wakes the background task's `stop_rx`.
    pub(crate) _stop_token: oneshot::Sender<()>,
    /// Completes after the supervisor has reaped the shell child.
    pub(crate) reaped: Option<tokio::sync::watch::Receiver<bool>>,
    pub(crate) removal_capacity: tokio_util::sync::CancellationToken,
}

// ── PlaywrightDashboardHandle ────────────────────────────────────────────────

/// A running `playwright-cli show` dashboard attached to one agent.
///
/// Stored in `RuntimeEngine::playwright_dashboards` keyed by `AgentId`.
/// The process is spawned lazily on the first `StartPreviewTunnel` command
/// with `service: Playwright` for this agent.
pub struct PlaywrightDashboardHandle {
    /// The loopback port the dashboard HTTP server is listening on, as the
    /// dashboard printed it after binding `--port=0`.
    pub port: u16,
    /// Linux/macOS process-group id == pid because `setsid` makes the child
    /// the session/group leader.
    pub pgid: i32,
    pub(crate) reaped: Option<tokio::sync::watch::Receiver<bool>>,
}

// ── Process-group helpers ────────────────────────────────────────────────────

/// Send `sig` to every process in the group `pgid`.  Returns `false` if the
/// group no longer exists (ESRCH), which is harmless.
pub fn send_pgroup_signal(pgid: i32, sig: nix::sys::signal::Signal) -> bool {
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(-pgid), sig).is_ok()
}

/// SIGTERM → 5 s grace → SIGKILL for the entire process group.
pub async fn kill_pgroup_graceful(pgid: i32) {
    send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGTERM);
    tokio::time::sleep(SIGTERM_GRACE).await;
    send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
}

const REAP_TIMEOUT: Duration = Duration::from_secs(5);

/// Bounded stop-path reaping. Natural service lifetime waits do not use this.
pub(crate) async fn reap_stopped_child(
    child: &mut Child,
    pgid: i32,
) -> Option<std::process::ExitStatus> {
    match tokio::time::timeout(REAP_TIMEOUT, child.wait()).await {
        Ok(result) => result.ok(),
        Err(_) => {
            tracing::error!(pgid, "child stop: reap deadline exceeded; sending SIGKILL");
            send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
            let _ = child.start_kill();
            match tokio::time::timeout(REAP_TIMEOUT, child.wait()).await {
                Ok(result) => result.ok(),
                Err(_) => {
                    tracing::error!(pgid, "child stop: reap deadline exceeded after SIGKILL; retaining ownership until kernel reap");
                    // Completion releases workspace ownership, so an
                    // uninterruptible kernel wait must not publish a false reap.
                    child.wait().await.ok()
                }
            }
        }
    }
}

// ── Port helpers ─────────────────────────────────────────────────────────────

/// Bind to `127.0.0.1:0`, read the assigned port, and **drop** the listener so
/// the dev server can bind to it.  Another process can bind the freed port
/// before the dev server does, and [`wait_for_port`] then reports that
/// process as ready.  Dev servers run arbitrary commands that take `PORT=<n>`,
/// and Docker-published ports are held by docker-proxy or NAT, so readiness
/// cannot be tied to the spawned process.  The Playwright dashboard binds its
/// own port instead (see [`start_playwright_dashboard_using`]).
async fn allocate_port() -> std::io::Result<u16> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    Ok(listener.local_addr()?.port())
    // listener dropped here — port freed
}

const PORT_CONNECT_TIMEOUT: Duration = Duration::from_secs(1);

/// Poll `127.0.0.1:<port>` until a TCP connection to a listener succeeds
/// (`true`) or `deadline` elapses (`false`).
async fn wait_for_port(port: u16, deadline: Duration) -> bool {
    let start = tokio::time::Instant::now();
    tokio::time::timeout_at(start + deadline, async {
        loop {
            if let Ok(Ok(stream)) = tokio::time::timeout(
                PORT_CONNECT_TIMEOUT,
                TcpStream::connect(("127.0.0.1", port)),
            )
            .await
            {
                if !is_self_connect(&stream) {
                    return true;
                }
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        tracing::warn!(port, "dev server wait_for_port timed out");
        false
    })
}

/// A loopback connect to a port with no listener succeeds when the kernel
/// picks that same port as the source port (TCP simultaneous open).  Such a
/// stream is connected to itself and says nothing about the dev server.
fn is_self_connect(stream: &TcpStream) -> bool {
    match (stream.local_addr(), stream.peer_addr()) {
        (Ok(local), Ok(peer)) => local == peer,
        _ => false,
    }
}

/// Read `stdout` until a line names `http://127.0.0.1:<port>` and return the
/// port.  `None` when the stream ends first.
async fn read_loopback_port(
    lines: &mut tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>,
) -> Option<u16> {
    const PREFIX: &str = "http://127.0.0.1:";
    while let Ok(Some(line)) = lines.next_line().await {
        let Some(at) = line.find(PREFIX) else {
            continue;
        };
        let digits: String = line[at + PREFIX.len()..]
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        if let Ok(port) = digits.parse::<u16>() {
            if port != 0 {
                return Some(port);
            }
        }
    }
    None
}

// ── Path helpers ─────────────────────────────────────────────────────────────

/// Resolve a path string (absolute or relative) and assert it stays inside
/// at least ONE of the given `roots`.  Returns the canonical absolute path or
/// an error string describing why the path was rejected.
///
/// Accepts both absolute and relative paths:
/// - Absolute: used directly as the candidate.
/// - Relative: joined onto the FIRST root.
///
/// Rejects paths that escape ALL roots (including symlink-based escapes, `..`,
/// and absolute paths outside all roots), and paths that don't exist on disk
/// (canonicalize failure).
pub fn resolve_within(roots: &[&Path], path: &str) -> Result<PathBuf, String> {
    if roots.is_empty() {
        return Err("resolve_within: no roots provided".to_string());
    }
    let input = Path::new(path);
    let candidate = if input.is_absolute() {
        input.to_path_buf()
    } else {
        roots[0].join(input)
    };
    let canonical = candidate
        .canonicalize()
        .map_err(|e| format!("path not accessible: {e}"))?;
    // Accept if the canonical path is under ANY root (canonicalize each root
    // too so symlinks in storage paths don't cause false rejections).
    for root in roots {
        if let Ok(canonical_root) = root.canonicalize() {
            if canonical.starts_with(&canonical_root) {
                return Ok(canonical);
            }
        }
    }
    Err(format!("path {path:?} escapes all allowed roots"))
}

/// Convenience wrapper: resolve within a single worktree root.
/// Callers that only have one root can use this to avoid building a slice.
pub fn resolve_within_worktree(worktree: &Path, path: &str) -> Result<PathBuf, String> {
    resolve_within(&[worktree], path)
}

// ── Spawner ───────────────────────────────────────────────────────────────────

fn configure_dev_server_env(
    cmd: &mut Command,
    base_env: Vec<(OsString, OsString)>,
    port: u16,
    docker_host: Option<&str>,
) {
    cmd.env_clear().envs(base_env).env("PORT", port.to_string());

    if let Some(host) = docker_host {
        cmd.env("DOCKER_HOST", host);
        // Match the agent spawn: a non-privileged Testcontainers Ryuk, which
        // the docker proxy filter allows.
        cmd.env("TESTCONTAINERS_RYUK_CONTAINER_PRIVILEGED", "false");
    }

    // Disable unc cloud access for previews even when the host passes it through.
    cmd.env("UNC_CLOUD_ACCESS", "none");
    // Opt out of telemetry in older app builds that honor DO_NOT_TRACK.
    cmd.env("DO_NOT_TRACK", "1");
}

/// Validate `cwd`, allocate a port, spawn `sh -c <command>` in its own
/// process group with `PORT=<port>` in the environment, and return a
/// `DevServerHandle` immediately.
///
/// The background task emits `DevServerStarted` when the port becomes
/// reachable, or `DevServerFailed { phase: boot }` on a readiness timeout or
/// early exit. After readiness, it emits `DevServerStopped` on a clean exit or
/// `DevServerFailed { phase: post_ready }` on an abnormal exit or wait error.
///
/// Invalid `cwd`, port allocation failure, and child spawn failure return
/// `Err(msg)` for the command ACK before the supervisor starts.
// One argument over clippy's threshold, same as its sibling below and the two
// supervisors. Bundling these into a struct would buy nothing but a struct.
#[allow(clippy::too_many_arguments)]
pub async fn start_dev_server(
    agent_id: AgentId,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<uuid::Uuid>,
    dev_server_id: String,
    command: String,
    cwd: String,
    worktree_path: PathBuf,
    signal_tx: SignalSender,
    dev_servers: Arc<RwLock<HashMap<AgentId, DevServerHandle>>>,
    // The owning agent's `DOCKER_HOST`, when the runtime has docker. A dev
    // server is where `docker compose up` actually gets run, and without this
    // those containers would reach the daemon unlabeled and outlive the agent.
    docker_host: Option<String>,
    repos_dir: Option<&Path>,
) -> Result<DevServerHandle, String> {
    // Validate and resolve cwd.
    let abs_cwd = resolve_within_worktree(&worktree_path, &cwd)
        .map_err(|e| format!("RunDevServer: invalid cwd — {e}"))?;

    // Allocate a free port.
    let port = allocate_port()
        .await
        .map_err(|e| format!("RunDevServer: port allocation failed — {e}"))?;

    // Spawn the child in its own process group.
    let mut cmd = Command::new("sh");
    configure_dev_server_env(
        &mut cmd,
        crate::agent_env::agent_base_env(crate::agent_env::configured_passthrough()),
        port,
        docker_host.as_deref(),
    );
    cmd.envs(crate::agent_env::mise_trust(repos_dir));
    cmd.arg("-c")
        .arg(&command)
        .current_dir(&abs_cwd)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null());

    // SAFETY: `setsid` is async-signal-safe and does not touch parent state.
    unsafe {
        cmd.pre_exec(|| {
            nix::unistd::setsid()
                .map(|_| ())
                .map_err(std::io::Error::other)
        });
    }

    crate::priority::Tier::Workload.apply_tokio(&mut cmd);

    // The dev server runs agent-written code, so it gets the agent's domain.
    let sandbox = {
        let id = agent_id.0.clone();
        crate::blocking::run_blocking(move || crate::sandbox::agent(&id))
            .await
            .unwrap_or(crate::sandbox::Restriction::Failed)
    };
    sandbox.apply_tokio(&mut cmd);

    let child = cmd
        .spawn()
        .map_err(|e| format!("RunDevServer: spawn failed — {e}"))?;
    let pid = child
        .id()
        .ok_or_else(|| "RunDevServer: spawned child has no pid".to_string())? as i32;
    // After setsid the child is the session/group leader: pgid == pid.
    let pgid = pid;

    let stopped = Arc::new(AtomicBool::new(false));
    let (stop_tx, stop_rx) = oneshot::channel::<()>();

    let removal_capacity = signal_tx.removal_capacity();
    let signal_tx = signal_tx.with_removal_capacity(removal_capacity.clone());
    let (reaped_tx, reaped_rx) = tokio::sync::watch::channel(false);
    let task = dev_server_task(
        agent_id.clone(),
        execution_generation,
        spawn_incarnation_id,
        dev_server_id.clone(),
        pgid,
        port,
        child,
        stop_rx,
        stopped.clone(),
        removal_capacity.clone(),
        signal_tx,
        dev_servers,
    );
    tokio::spawn(async move {
        task.await;
        let _ = reaped_tx.send(true);
    });

    Ok(DevServerHandle {
        dev_server_id,
        execution_generation,
        spawn_incarnation_id,
        port,
        pgid,
        stopped,
        _stop_token: stop_tx,
        reaped: Some(reaped_rx),
        removal_capacity,
    })
}

// ── Background lifecycle task ─────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
async fn dev_server_task(
    agent_id: AgentId,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<uuid::Uuid>,
    dev_server_id: String,
    pgid: i32,
    port: u16,
    mut child: Child,
    mut stop_rx: oneshot::Receiver<()>,
    stopped: Arc<AtomicBool>,
    removal_capacity: tokio_util::sync::CancellationToken,
    signal_tx: SignalSender,
    dev_servers: Arc<RwLock<HashMap<AgentId, DevServerHandle>>>,
) {
    // ── Phase 1: readiness probe, racing against stop and child death ──────
    enum Phase1 {
        Ready,
        TimedOut,
        Stopped,
        ChildDied,
    }

    let phase1 = tokio::select! {
        biased;
        _ = &mut stop_rx => Phase1::Stopped,
        _ = child.wait() => Phase1::ChildDied,
        ready = wait_for_port(port, BOOT_TIMEOUT) => {
            if ready { Phase1::Ready } else { Phase1::TimedOut }
        }
    };

    match phase1 {
        Phase1::Stopped => {
            // The engine owns group termination; retain the child until reaped.
            let _ = reap_stopped_child(&mut child, pgid).await;
            return;
        }
        Phase1::ChildDied => {
            send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
            if !stopped.load(Ordering::SeqCst) {
                let _ = signal_tx
                    .send(Signal::DevServerFailed {
                        agent_id: agent_id.clone(),
                        execution_generation,
                        spawn_incarnation_id,
                        dev_server_id: dev_server_id.clone(),
                        phase: crate::types::DevServerFailurePhase::Boot,
                        error: "process exited before becoming ready".to_string(),
                    })
                    .await;
                remove_exact_server(
                    &dev_servers,
                    &agent_id,
                    execution_generation,
                    spawn_incarnation_id,
                    &dev_server_id,
                )
                .await;
            }
            return;
        }
        Phase1::TimedOut => {
            tokio::select! {
                biased;
                _ = removal_capacity.cancelled() => {},
                _ = kill_pgroup_graceful(pgid) => {},
            }
            let _ = reap_stopped_child(&mut child, pgid).await;
            if !stopped.load(Ordering::SeqCst) {
                let _ = signal_tx
                    .send(Signal::DevServerFailed {
                        agent_id: agent_id.clone(),
                        execution_generation,
                        spawn_incarnation_id,
                        dev_server_id: dev_server_id.clone(),
                        phase: crate::types::DevServerFailurePhase::Boot,
                        error: format!(
                            "not ready on port {port} within {:.0}s",
                            BOOT_TIMEOUT.as_secs_f32()
                        ),
                    })
                    .await;
                remove_exact_server(
                    &dev_servers,
                    &agent_id,
                    execution_generation,
                    spawn_incarnation_id,
                    &dev_server_id,
                )
                .await;
            }
            return;
        }
        Phase1::Ready => {}
    }

    // ── Phase 2: emit DevServerStarted (unless engine already stopped us) ──
    if stopped.load(Ordering::SeqCst) {
        // The engine owns group termination; retain the child until reaped.
        let _ = reap_stopped_child(&mut child, pgid).await;
        return;
    }
    let url = format!("http://127.0.0.1:{port}");
    let _ = signal_tx
        .send(Signal::DevServerStarted {
            agent_id: agent_id.clone(),
            execution_generation,
            spawn_incarnation_id,
            dev_server_id: dev_server_id.clone(),
            url,
        })
        .await;

    // ── Phase 3: wait for engine stop or natural process death ─────────────
    tokio::select! {
        _ = &mut stop_rx => {
            // The engine owns group termination; retain the child until reaped.
            let _ = reap_stopped_child(&mut child, pgid).await;
        }
        exit = child.wait() => {
            // The shell can exit while members of its process group remain.
            send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
            if !stopped.load(Ordering::SeqCst) {
                let signal = match exit {
                    Ok(status) if status.success() => Signal::DevServerStopped {
                        agent_id: agent_id.clone(),
                        execution_generation,
                        spawn_incarnation_id,
                        dev_server_id: dev_server_id.clone(),
                    },
                    exit => Signal::DevServerFailed {
                        agent_id: agent_id.clone(),
                        execution_generation,
                        spawn_incarnation_id,
                        dev_server_id: dev_server_id.clone(),
                        phase: crate::types::DevServerFailurePhase::PostReady,
                        error: match exit {
                            Ok(status) => format!("dev server exited with {status}"),
                            Err(error) => format!("could not wait on dev server: {error}"),
                        },
                    },
                };
                let _ = signal_tx.send(signal).await;
                remove_exact_server(&dev_servers, &agent_id, execution_generation, spawn_incarnation_id, &dev_server_id).await;
            }
        }
    }
}

async fn remove_exact_server(
    servers: &RwLock<HashMap<AgentId, DevServerHandle>>,
    agent_id: &AgentId,
    generation: Option<u64>,
    incarnation: Option<uuid::Uuid>,
    server_id: &str,
) {
    let mut servers = servers.write().await;
    if servers.get(agent_id).is_some_and(|h| {
        h.execution_generation == generation
            && h.spawn_incarnation_id == incarnation
            && h.dev_server_id == server_id
    }) {
        servers.remove(agent_id);
    }
}

// ── Playwright dashboard spawner ──────────────────────────────────────────────

/// Spawn `playwright-cli show --host=127.0.0.1 --port=0` in its own process
/// group and in the agent's sandbox, read the port it bound from its
/// `Listening on http://127.0.0.1:<port>` line, and return a
/// [`PlaywrightDashboardHandle`].
///
/// `playwright_cache_dir` — the per-agent `XDG_CACHE_HOME` (from
/// `SupervisorHandle.playwright_cache_dir`). The dashboard reads files that
/// the agent's Playwright protocol traffic names, so it gets exactly the
/// agent's file access.
///
/// Returns `Err(msg)` if the process fails to spawn, exits before printing
/// its URL, or prints none within 30 s.
pub async fn start_playwright_dashboard(
    agent_id: &AgentId,
    playwright_cache_dir: &std::path::Path,
) -> Result<PlaywrightDashboardHandle, String> {
    let sandbox = {
        let id = agent_id.0.clone();
        crate::blocking::run_blocking(move || crate::sandbox::agent(&id))
            .await
            .unwrap_or(crate::sandbox::Restriction::Failed)
    };
    start_playwright_dashboard_using(
        std::path::Path::new("playwright-cli"),
        playwright_cache_dir,
        &sandbox,
    )
    .await
}

/// [`start_playwright_dashboard`] with the program and sandbox named.
pub async fn start_playwright_dashboard_using(
    program: &std::path::Path,
    playwright_cache_dir: &std::path::Path,
    sandbox: &crate::sandbox::Restriction,
) -> Result<PlaywrightDashboardHandle, String> {
    // The dashboard binds an ephemeral port and prints it, so the port the
    // handle carries is the one this child is listening on.
    let mut cmd = tokio::process::Command::new(program);
    cmd.env_clear()
        .envs(crate::agent_env::agent_base_env(
            crate::agent_env::configured_passthrough(),
        ))
        .args(["show", "--host=127.0.0.1", "--port=0"])
        .env("XDG_CACHE_HOME", playwright_cache_dir)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null());
    if let Some(browsers) = crate::playwright::browsers_path() {
        cmd.env("PLAYWRIGHT_BROWSERS_PATH", browsers);
    }

    // SAFETY: `setsid` is async-signal-safe and does not touch parent state.
    unsafe {
        cmd.pre_exec(|| {
            nix::unistd::setsid()
                .map(|_| ())
                .map_err(std::io::Error::other)
        });
    }

    crate::priority::Tier::Workload.apply_tokio(&mut cmd);
    sandbox.apply_tokio(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("PlaywrightDashboard: spawn failed — {e}"))?;
    let pid = child
        .id()
        .ok_or_else(|| "PlaywrightDashboard: spawned child has no pid".to_string())?
        as i32;
    // After setsid the child is the session/group leader: pgid == pid.
    let pgid = pid;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "PlaywrightDashboard: spawned child has no stdout".to_string())?;
    let mut lines = tokio::io::AsyncBufReadExt::lines(tokio::io::BufReader::new(stdout));

    let port = match tokio::time::timeout(BOOT_TIMEOUT, read_loopback_port(&mut lines)).await {
        Ok(Some(port)) => port,
        Ok(None) => {
            send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
            let _ = reap_stopped_child(&mut child, pgid).await;
            return Err("PlaywrightDashboard: process exited before becoming ready".to_string());
        }
        Err(_) => {
            send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
            let _ = reap_stopped_child(&mut child, pgid).await;
            return Err(format!(
                "PlaywrightDashboard: no listen URL within {:.0}s",
                BOOT_TIMEOUT.as_secs_f32()
            ));
        }
    };

    // Keep draining stdout so a chatty dashboard never blocks on a full pipe,
    // and reap the child when it exits. Teardown goes through the pgid.
    let (reaped_tx, reaped) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        let drain = async { while let Ok(Some(_)) = lines.next_line().await {} };
        tokio::select! {
            _ = child.wait() => {}
            _ = drain => { let _ = child.wait().await; }
        }
        let _ = reaped_tx.send(true);
    });

    Ok(PlaywrightDashboardHandle {
        port,
        pgid,
        reaped: Some(reaped),
    })
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn stopped_child_reap_deadline_kills_the_group() {
        let mut child = tokio::process::Command::new("sh")
            .args(["-c", "sleep 60 & wait"])
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pgid = child.id().unwrap() as i32;
        let status = crate::test_clock::frozen(async {
            let reap = reap_stopped_child(&mut child, pgid);
            tokio::pin!(reap);
            assert!(futures_util::poll!(&mut reap).is_pending());
            tokio::time::advance(REAP_TIMEOUT * 2).await;
            reap.await.unwrap()
        })
        .await;
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }

    #[tokio::test]
    async fn dev_server_exit_cannot_remove_another_execution_or_server() {
        let id = AgentId::new("background-exact");
        let incarnation = uuid::Uuid::new_v4();
        let (stop_tx, _stop_rx) = oneshot::channel();
        let servers = RwLock::new(HashMap::from([(
            id.clone(),
            DevServerHandle {
                dev_server_id: "new-server".into(),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(incarnation),
                port: 1,
                pgid: i32::MAX,
                stopped: Arc::new(AtomicBool::new(false)),
                _stop_token: stop_tx,
                reaped: None,
                removal_capacity: Default::default(),
            },
        )]));
        remove_exact_server(
            &servers,
            &id,
            Some(1),
            Some(uuid::Uuid::new_v4()),
            "new-server",
        )
        .await;
        assert!(servers.read().await.contains_key(&id));
        remove_exact_server(&servers, &id, Some(1), Some(incarnation), "old-server").await;
        assert!(servers.read().await.contains_key(&id));
        remove_exact_server(&servers, &id, Some(1), Some(incarnation), "new-server").await;
        assert!(!servers.read().await.contains_key(&id));
    }

    #[tokio::test]
    async fn dev_server_failure_is_reported_at_boot_and_after_readiness() {
        use crate::types::DevServerFailurePhase;

        for phase in [
            DevServerFailurePhase::Boot,
            DevServerFailurePhase::PostReady,
        ] {
            let (listener, port) = if phase == DevServerFailurePhase::PostReady {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let port = listener.local_addr().unwrap().port();
                (Some(listener), port)
            } else {
                (None, allocate_port().await.unwrap())
            };
            let dir = tempfile::tempdir().unwrap();
            let release = dir.path().join("release");
            let mut command = tokio::process::Command::new("sh");
            if listener.is_some() {
                command
                    .args([
                        "-c",
                        "while [ ! -f \"$1\" ]; do sleep 0.02; done; exit 3",
                        "sh",
                    ])
                    .arg(&release);
            } else {
                command.args(["-c", "exit 3"]);
            }
            let child = command.process_group(0).kill_on_drop(true).spawn().unwrap();
            let pgid = child.id().unwrap() as i32;
            let sender = SignalSender::new(4);
            let mut signals = sender.subscribe();
            let (_stop_tx, stop_rx) = oneshot::channel();
            let task = tokio::spawn(dev_server_task(
                AgentId::new("1"),
                Some(7),
                Some(uuid::Uuid::new_v4()),
                "test-server".into(),
                pgid,
                port,
                child,
                stop_rx,
                Arc::new(AtomicBool::new(false)),
                tokio_util::sync::CancellationToken::new(),
                sender,
                Arc::new(RwLock::new(HashMap::new())),
            ));
            let error = tokio::time::timeout(Duration::from_secs(5), async {
                if listener.is_some() {
                    assert!(matches!(
                        signals.recv().await.unwrap(),
                        Signal::DevServerStarted { .. }
                    ));
                    std::fs::write(&release, "").unwrap();
                }
                signals.recv().await.unwrap()
            })
            .await
            .unwrap();
            assert!(
                matches!(error, Signal::DevServerFailed { phase: actual, .. } if actual == phase)
            );
            task.await.unwrap();
            assert!(signals.try_recv().is_err());
        }
    }

    use super::*;

    #[test]
    fn dev_server_env_overrides_cloud_access_and_port() {
        for docker_host in [None, Some("unix:///docker-proxy.sock")] {
            let mut cmd = Command::new("sh");
            configure_dev_server_env(
                &mut cmd,
                vec![
                    ("UNC_CLOUD_ACCESS".into(), "all".into()),
                    ("DO_NOT_TRACK".into(), "0".into()),
                    ("PORT".into(), "9999".into()),
                ],
                3000,
                docker_host,
            );
            let env = |name: &str| {
                cmd.as_std()
                    .get_envs()
                    .find(|(key, _)| *key == name)
                    .and_then(|(_, value)| value?.to_str())
            };
            assert_eq!(env("UNC_CLOUD_ACCESS"), Some("none"));
            assert_eq!(env("DO_NOT_TRACK"), Some("1"));
            assert_eq!(env("PORT"), Some("3000"));
            assert_eq!(env("DOCKER_HOST"), docker_host);
        }
    }

    // ── resolve_within_worktree ──────────────────────────────────────────────

    #[test]
    fn resolve_rejects_absolute_path_outside_worktree() {
        // An absolute path that points outside the worktree must be rejected.
        let wt = tempfile::tempdir().unwrap();
        // /etc/passwd is always outside any tempdir.
        let err = resolve_within_worktree(wt.path(), "/etc/passwd").unwrap_err();
        assert!(
            err.contains("escapes") || err.contains("not accessible"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn resolve_accepts_absolute_path_inside_worktree_cwd() {
        // Absolute path pointing at the worktree root itself must succeed
        // (agent tools document "absolute path in the agent worktree").
        let wt = tempfile::tempdir().unwrap();
        let abs = wt.path().canonicalize().unwrap();
        let result = resolve_within_worktree(wt.path(), abs.to_str().unwrap()).unwrap();
        assert_eq!(result, abs);
    }

    #[test]
    fn resolve_accepts_absolute_path_inside_worktree_subdir() {
        // Absolute path pointing at a subdir inside the worktree must succeed.
        let wt = tempfile::tempdir().unwrap();
        let sub = wt.path().join("app");
        std::fs::create_dir_all(&sub).unwrap();
        let abs = sub.canonicalize().unwrap();
        let result = resolve_within_worktree(wt.path(), abs.to_str().unwrap()).unwrap();
        assert_eq!(result, abs);
    }

    #[test]
    fn resolve_rejects_dotdot_escape() {
        let wt = tempfile::tempdir().unwrap();
        let wt_path = wt.path().to_path_buf();
        // The parent of any real tmpdir lives outside it.
        let err = resolve_within_worktree(&wt_path, "../escape").unwrap_err();
        // Either "not accessible" (parent doesn't exist as "escape") or
        // "escapes worktree root" (it exists but is outside).
        assert!(
            err.contains("escapes") || err.contains("not accessible"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn resolve_rejects_deeply_nested_escape() {
        let wt = tempfile::tempdir().unwrap();
        let wt_path = wt.path().to_path_buf();
        // e.g. "app/../../.." escapes upward
        let err = resolve_within_worktree(&wt_path, "../../etc").unwrap_err();
        assert!(
            err.contains("escapes") || err.contains("not accessible"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn resolve_accepts_dot() {
        let wt = tempfile::tempdir().unwrap();
        let wt_path = wt.path().to_path_buf();
        let result = resolve_within_worktree(&wt_path, ".").unwrap();
        assert_eq!(result, wt_path.canonicalize().unwrap());
    }

    #[test]
    fn resolve_accepts_nested_subdir() {
        let wt = tempfile::tempdir().unwrap();
        let sub = wt.path().join("app").join("src");
        std::fs::create_dir_all(&sub).unwrap();
        let result = resolve_within_worktree(wt.path(), "app/src").unwrap();
        assert_eq!(result, sub.canonicalize().unwrap());
    }

    #[test]
    fn resolve_rejects_missing_subdir() {
        let wt = tempfile::tempdir().unwrap();
        let err = resolve_within_worktree(wt.path(), "does_not_exist").unwrap_err();
        assert!(err.contains("not accessible"), "unexpected: {err}");
    }

    // ── wait_for_port ────────────────────────────────────────────────────────

    #[tokio::test]
    async fn port_ready_when_listener_alive() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // Listener kept alive — connection should succeed immediately.
        let ready = wait_for_port(port, Duration::from_secs(2)).await;
        assert!(ready);
        drop(listener);
    }

    #[tokio::test]
    async fn port_times_out_with_no_listener() {
        // Retain ownership of a bound socket without listening.
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let port = socket.local_addr().unwrap().port();
        // Short deadline to keep the test fast.
        let ready = wait_for_port(port, Duration::from_millis(400)).await;
        assert!(!ready);
    }

    #[tokio::test]
    async fn self_connected_stream_is_not_a_listener() {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let addr = socket.local_addr().unwrap();
        // Binding the source to the target address is the state a loopback
        // connect lands in when the kernel picks the target port as source.
        let stream = socket.connect(addr).await.unwrap();
        assert!(is_self_connect(&stream));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        assert!(!is_self_connect(&stream));
    }

    // ── screenshot path guard ────────────────────────────────────────────────
    // Full end-to-end replace tests are integration-level and covered by the
    // engine's command dispatch. Here we verify the traversal guard is
    // correctly applied to both cwd and screenshot paths so a bad path
    // always produces an Err, never a DevServerStarted / AgentArtifact.

    #[test]
    fn screenshot_path_guard_rejects_absolute_outside_worktree() {
        // Absolute path pointing outside the worktree must be rejected.
        let wt = tempfile::tempdir().unwrap();
        // /etc/hostname is always outside any tempdir.
        assert!(resolve_within_worktree(wt.path(), "/etc/hostname").is_err());
    }

    #[test]
    fn screenshot_path_guard_accepts_absolute_inside_worktree() {
        // Absolute path pointing at a file inside the worktree must succeed.
        let wt = tempfile::tempdir().unwrap();
        let png = wt.path().join("shot.png");
        std::fs::write(&png, b"\x89PNG").unwrap();
        let abs = png.canonicalize().unwrap();
        let result = resolve_within_worktree(wt.path(), abs.to_str().unwrap()).unwrap();
        assert_eq!(result, abs);
    }

    #[test]
    fn screenshot_path_guard_rejects_dotdot() {
        let wt = tempfile::tempdir().unwrap();
        assert!(resolve_within_worktree(wt.path(), "../../etc/passwd").is_err());
    }

    #[test]
    fn screenshot_path_guard_accepts_valid_png() {
        let wt = tempfile::tempdir().unwrap();
        let png = wt.path().join("shot.png");
        std::fs::write(&png, b"\x89PNG").unwrap();
        let result = resolve_within_worktree(wt.path(), "shot.png").unwrap();
        assert_eq!(result, png.canonicalize().unwrap());
    }
}
