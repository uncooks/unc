//! Integration tests for `engine::http_supervisor::run_http_supervisor`.
//!
//! Tests drive the supervisor directly (bypassing engine command dispatch),
//! pointing the `HttpStubAdapter` at the in-repo `http_test_server` binary
//! that ships with the runtime crate.

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::timeout;

use async_trait::async_trait;
use unc_runtime::adapter::{
    mock::SimpleScreenParser, Adapter, AdapterCapabilities, InterruptMethod, ScreenParser,
    SpawnMode, StopMethod,
};
use unc_runtime::engine::agent_supervisor::SupervisorMsg;
use unc_runtime::engine::http_supervisor::{run_http_supervisor, spawn_http_child};
use unc_runtime::engine::{RuntimeEngine, SignalSender};
use unc_runtime::types::{AgentId, AgentRecord, AgentState, ExitReason, Signal};
use unc_runtime::types::{McpConfig, Result, SpawnConfig};

/// HTTP-mode stub adapter used by the http_supervisor integration tests.
/// Builds whichever command the test injects via `program` / `args` and
/// declares the listen-URL pattern + health path the supervisor will probe.
///
/// Not registered in `adapter_by_name` — test-only.
#[derive(Debug, Clone)]
struct HttpStubAdapter {
    program: String,
    args: Vec<String>,
}

#[async_trait]
impl Adapter for HttpStubAdapter {
    fn name(&self) -> &str {
        "http-stub"
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities::default()
    }

    fn spawn_mode(&self) -> SpawnMode {
        SpawnMode::Http {
            listen_url_pattern: r"test server listening on (http://[\d.]+:\d+)",
            health_path: "/health",
        }
    }

    async fn configure_mcp(&self, _scratch_dir: &Path, _config: &McpConfig) -> Result<()> {
        Ok(())
    }

    fn build_command(
        &self,
        _config: &SpawnConfig,
        _scratch_dir: &Path,
        _session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        (self.program.clone(), self.args.clone())
    }

    // PTY-shaped stubs — unreachable in Http mode.
    fn format_input(&self, text: &str) -> String {
        text.to_string()
    }
    fn interrupt_method(&self) -> InterruptMethod {
        InterruptMethod::PtyInterrupt
    }
    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
    }
    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(SimpleScreenParser {
            prompt: String::new(),
            response_marker: String::new(),
        })
    }
}

const TEST_BIN: &str = env!("CARGO_BIN_EXE_http_test_server");

/// `setup`'s return: agent id, stub adapter, supervisor cmd channel
/// (sender + receiver), signal broadcast (sender + receiver), and the
/// status watch sender.
type SetupResult = (
    AgentId,
    Arc<HttpStubAdapter>,
    mpsc::UnboundedSender<SupervisorMsg>,
    mpsc::UnboundedReceiver<SupervisorMsg>,
    SignalSender,
    broadcast::Receiver<Signal>,
    watch::Sender<AgentRecord>,
);

fn setup(args: Vec<String>) -> SetupResult {
    let adapter = Arc::new(HttpStubAdapter {
        program: TEST_BIN.to_string(),
        args,
    });
    let agent_id = AgentId::new("http-test");
    let (tx, rx) = mpsc::unbounded_channel();
    let engine = RuntimeEngine::new();
    let sig_rx = engine.subscribe_signals();
    let sig_tx = engine.signal_sender();
    let (status_tx, _status_rx) = watch::channel(AgentRecord {
        id: agent_id.clone(),
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: Vec::new(),
        delivery_dispositions: Vec::new(),
        adapter: adapter.as_ref().program.clone(),
        state: AgentState::Starting,
        pid: None,
        worktree_name: None,
        worktree_path: None,
        last_activity: SystemTime::now(),
    });
    (agent_id, adapter, tx, rx, sig_tx, sig_rx, status_tx)
}

fn launch(
    agent_id: AgentId,
    adapter: Arc<HttpStubAdapter>,
    rx: mpsc::UnboundedReceiver<SupervisorMsg>,
    sig_tx: SignalSender,
    status_tx: watch::Sender<AgentRecord>,
    working_dir: &Path,
) -> (tokio::task::JoinHandle<()>, PgroupGuard) {
    let (program, args) = match adapter.spawn_mode() {
        SpawnMode::Http {
            listen_url_pattern: _,
            health_path: _,
        } => (adapter.program.clone(), adapter.args.clone()),
        _ => panic!("stub must be Http mode"),
    };
    let (child, pgid) = spawn_http_child(
        &program,
        &args,
        working_dir,
        &[],
        &unc_runtime::sandbox::Restriction::None,
    )
    .expect("spawn");
    let guard = PgroupGuard(pgid);

    let (pattern, health_path) = match adapter.spawn_mode() {
        SpawnMode::Http {
            listen_url_pattern,
            health_path,
        } => (listen_url_pattern, health_path),
        _ => unreachable!(),
    };

    let ad: Arc<dyn unc_runtime::adapter::Adapter> = adapter;
    let wd = working_dir.to_path_buf();
    let claim_agent_id = agent_id.clone();
    let handle = tokio::spawn(async move {
        // Empty registry — http_supervisor tests don't exercise proxy teardown.
        let proxy_claim = unc_runtime::mcp_proxy::McpProxyClaim::capture(
            std::sync::Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
            claim_agent_id,
        )
        .await;
        run_http_supervisor(
            agent_id,
            None,
            None,
            ad,
            child,
            pgid,
            "stub-model".to_string(),
            None, // spawn_effort
            None, // context_length
            300_000,
            rx,
            sig_tx,
            status_tx,
            Duration::from_secs(3600), // heartbeat_idle (test cap)
            None,                      // worktree_path
            false,                     // git_backed (no repo — HTTP stub test)
            None,                      // worktree_name
            None,                      // parent_branch
            None,                      // checked_out_head_sha
            wd,
            std::env::temp_dir(), // scratch_dir (unused in this stub test)
            None,                 // resume_session_id
            unc_runtime::types::SessionResumePolicy::Required,
            None, // codex_root
            None, // fork_from
            pattern,
            health_path,
            proxy_claim,
            // No docker in these tests: an inert claim reaps nothing.
            unc_runtime::docker::DockerClaim::none(),
            std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
            None,
            tokio::sync::mpsc::unbounded_channel().1,
        )
        .await;
    });
    (handle, guard)
}

async fn collect_until<P>(
    rx: &mut broadcast::Receiver<Signal>,
    deadline: Duration,
    mut done: P,
) -> Vec<Signal>
where
    P: FnMut(&[Signal]) -> bool,
{
    let mut acc = Vec::new();
    let end = tokio::time::Instant::now() + deadline;
    while tokio::time::Instant::now() < end {
        match timeout(Duration::from_millis(200), rx.recv()).await {
            Ok(Ok(sig)) => acc.push(sig),
            Ok(Err(_)) => break,
            Err(_) => {}
        }
        if done(&acc) {
            break;
        }
    }
    acc
}

/// RAII guard that SIGKILLs a spawned child's process group on drop. Ensures a
/// panicking assertion (or an early return) never leaks the `http_test_server`
/// child, which `setsid`s into its own session and would otherwise outlive the
/// test process forever. Best-effort — ESRCH (already reaped) is ignored.
struct PgroupGuard(i32);

impl Drop for PgroupGuard {
    fn drop(&mut self) {
        use nix::sys::signal::{kill, Signal};
        use nix::unistd::Pid;
        let _ = kill(Pid::from_raw(-self.0), Signal::SIGKILL);
    }
}

fn has_state(signals: &[Signal], want: &AgentState) -> bool {
    signals.iter().any(|s| match s {
        Signal::AgentStateChanged { new_state, .. } => {
            std::mem::discriminant(new_state) == std::mem::discriminant(want)
        }
        _ => false,
    })
}

fn has_spawned(signals: &[Signal]) -> bool {
    signals
        .iter()
        .any(|s| matches!(s, Signal::AgentSpawned { .. }))
}

fn has_spawn_failed(signals: &[Signal]) -> Option<String> {
    signals.iter().find_map(|s| match s {
        Signal::SpawnFailed { error, .. } => Some(error.clone()),
        _ => None,
    })
}

fn has_exited(signals: &[Signal]) -> Option<ExitReason> {
    signals.iter().find_map(|s| match s {
        Signal::AgentExited { exit_reason, .. } => Some(exit_reason.clone()),
        _ => None,
    })
}

#[tokio::test]
async fn spawn_and_health_ok() {
    let wd = tempfile::tempdir().unwrap();
    let (id, adapter, tx, rx, sig_tx, mut sig_rx, status_tx) = setup(vec![]);
    let (handle, _guard) = launch(id, adapter, rx, sig_tx, status_tx, wd.path());

    let signals = collect_until(&mut sig_rx, Duration::from_secs(10), |s| {
        has_spawned(s) && has_state(s, &AgentState::Idle)
    })
    .await;

    assert!(
        has_spawned(&signals),
        "expected AgentSpawned. got: {signals:?}"
    );
    assert!(
        has_state(&signals, &AgentState::Starting),
        "expected Starting state. got: {signals:?}"
    );
    assert!(
        has_state(&signals, &AgentState::Idle),
        "expected Idle state after health. got: {signals:?}"
    );

    // Tear down gracefully: dropping the cmd sender closes the channel, so the
    // supervisor's idle loop breaks and runs `shutdown_child`, which SIGKILLs
    // the child's process group. Aborting the task instead would cancel it
    // before teardown and leak the `http_test_server` child.
    drop(tx);
    let _ = timeout(Duration::from_secs(10), handle).await;
}

#[tokio::test]
async fn stop_kills_process_group() {
    let wd = tempfile::tempdir().unwrap();
    let (id, adapter, tx, rx, sig_tx, mut sig_rx, status_tx) = setup(vec![]);
    let (handle, _guard) = launch(id, adapter, rx, sig_tx, status_tx, wd.path());

    // Wait for Idle so we know health passed.
    let _ = collect_until(&mut sig_rx, Duration::from_secs(10), |s| {
        has_state(s, &AgentState::Idle)
    })
    .await;

    tx.send(SupervisorMsg::Stop { reason: None }).expect("stop");

    let signals = collect_until(&mut sig_rx, Duration::from_secs(10), |s| {
        has_exited(s).is_some()
    })
    .await;
    let reason = has_exited(&signals).expect("expected AgentExited");
    assert_eq!(reason, ExitReason::Stopped);

    let _ = handle.await;
}

#[tokio::test]
async fn listen_url_timeout_fails() {
    // Test binary with --no-url never prints the listen URL; supervisor
    // should give up at its 15s deadline. We override the deadline behavior
    // implicitly: bound this test at 20s and assert SpawnFailed appears.
    let wd = tempfile::tempdir().unwrap();
    let (id, adapter, _tx, rx, sig_tx, mut sig_rx, status_tx) = setup(vec!["--no-url".into()]);
    let (handle, _guard) = launch(id, adapter, rx, sig_tx, status_tx, wd.path());

    let signals = collect_until(&mut sig_rx, Duration::from_secs(20), |s| {
        has_spawn_failed(s).is_some()
    })
    .await;

    let err = has_spawn_failed(&signals).expect("expected SpawnFailed");
    assert!(
        err.contains("listen URL"),
        "expected listen-URL error, got: {err}"
    );

    let _ = handle.await;
}

#[tokio::test]
async fn health_failure_kills_child() {
    // Test binary prints the URL but doesn't serve HTTP. Supervisor's
    // health probe should time out.
    let wd = tempfile::tempdir().unwrap();
    let (id, adapter, _tx, rx, sig_tx, mut sig_rx, status_tx) = setup(vec!["--no-health".into()]);
    let (handle, _guard) = launch(id, adapter, rx, sig_tx, status_tx, wd.path());

    let signals = collect_until(&mut sig_rx, Duration::from_secs(25), |s| {
        has_spawn_failed(s).is_some()
    })
    .await;

    let err = has_spawn_failed(&signals).expect("expected SpawnFailed");
    assert!(err.contains("health"), "expected health error, got: {err}");

    let _ = handle.await;
}
