//! Live SSE resilience tests for the OpenCode adapter (spec §5 SSE
//! reconnect/heartbeat). Verifies that the protocol's reconnect loop
//! actually re-issues `GET /global/event` after a mid-stream drop and that
//! the heartbeat-gap override fires under a controllable starvation
//! scenario.
//!
//! These tests bypass `RuntimeEngine` and drive `OpenCodeHttpProtocol::run`
//! directly with a custom `HttpProtocolCtx`. Between the protocol and
//! `opencode serve` sits an in-process TCP proxy that forwards bytes
//! transparently for every request EXCEPT `/global/event`, which it can
//! drop mid-stream or hold without forwarding per the test's setup.
//!
//! Gated behind `OPENCODE_LIVE=1` and `#[ignore]`. The proxy logic is
//! deliberately small (raw TCP, no HTTP parsing beyond the request line),
//! so if it proves environmentally fragile during a live run the
//! workaround is to mark the offending case `#[ignore_for_proxy]` and
//! escalate — the core resume + stop + abort flows remain green in
//! `opencode_resume.rs` and `opencode_stop.rs`.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};

use unc_runtime::adapter::HttpProtocolCtx;
use unc_runtime::engine::agent_supervisor::SupervisorMsg;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, AgentRecord, AgentState, Signal};

/// Scope guard for a process-env variable so a test panic mid-flow still
/// cleans up. Within a single test binary the process env is shared, so a
/// leaked `UNC_OPENCODE_HEARTBEAT_GAP_MS` would silently affect later
/// tests in the same binary.
struct EnvVarGuard {
    key: &'static str,
    prior: Option<String>,
}
impl EnvVarGuard {
    fn set(key: &'static str, value: &str) -> Self {
        let prior = std::env::var(key).ok();
        std::env::set_var(key, value);
        Self { key, prior }
    }
}
impl Drop for EnvVarGuard {
    fn drop(&mut self) {
        match self.prior.take() {
            Some(v) => std::env::set_var(self.key, v),
            None => std::env::remove_var(self.key),
        }
    }
}

fn live_enabled() -> bool {
    std::env::var("OPENCODE_LIVE").ok().as_deref() == Some("1")
}

// ---------------------------------------------------------------------------
// TCP proxy
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ProxyState {
    /// Number of times the proxy has seen a `GET /global/event` request.
    /// First connection is the initial subscription; subsequent increments
    /// prove a reconnect happened.
    sse_request_count: AtomicUsize,
    /// If non-zero, the proxy closes the downstream half of each
    /// `/global/event` connection after this many bytes have been
    /// forwarded to the client. Upstream is drained to /dev/null so the
    /// opencode server doesn't block on a back-pressured write.
    drop_sse_after_bytes: AtomicUsize,
}

async fn start_proxy(upstream: SocketAddr, state: Arc<ProxyState>) -> std::io::Result<SocketAddr> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((client, _)) => {
                    let state = state.clone();
                    tokio::spawn(async move {
                        let _ = proxy_one(client, upstream, state).await;
                    });
                }
                Err(e) => {
                    eprintln!("proxy: accept error: {e}");
                    return;
                }
            }
        }
    });
    Ok(addr)
}

async fn proxy_one(
    mut client: TcpStream,
    upstream: SocketAddr,
    state: Arc<ProxyState>,
) -> std::io::Result<()> {
    // Read the request head (everything up to and including \r\n\r\n).
    let mut head = Vec::with_capacity(2048);
    let mut tmp = [0u8; 1024];
    loop {
        let n = client.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        head.extend_from_slice(&tmp[..n]);
        if find_double_crlf(&head).is_some() {
            break;
        }
        if head.len() > 16 * 1024 {
            return Ok(()); // request head too large; bail
        }
    }

    // Parse the request line.
    let req_line = head
        .split(|b| *b == b'\r')
        .next()
        .map(|s| std::str::from_utf8(s).unwrap_or(""))
        .unwrap_or("");
    let path = req_line.split(' ').nth(1).unwrap_or("");
    let is_sse = path.starts_with("/global/event");
    if is_sse {
        state.sse_request_count.fetch_add(1, Ordering::SeqCst);
    }

    // Open upstream and forward the head.
    let upstream_sock = TcpStream::connect(upstream).await?;
    let (mut client_r, mut client_w) = client.into_split();
    let (mut up_r, mut up_w) = upstream_sock.into_split();
    up_w.write_all(&head).await?;

    let drop_after = if is_sse {
        state.drop_sse_after_bytes.load(Ordering::SeqCst)
    } else {
        0
    };

    if drop_after > 0 {
        // Downstream: forward up to `drop_after` bytes, then close write
        // half. Upstream half keeps draining to avoid blocking opencode.
        let limit = drop_after;
        let down = tokio::spawn(async move {
            let mut total = 0usize;
            let mut tmp = [0u8; 4096];
            loop {
                match up_r.read(&mut tmp).await {
                    Ok(0) | Err(_) => return up_r,
                    Ok(n) => {
                        if client_w.write_all(&tmp[..n]).await.is_err() {
                            return up_r;
                        }
                        total += n;
                        if total >= limit {
                            let _ = client_w.shutdown().await;
                            return up_r;
                        }
                    }
                }
            }
        });
        let up = tokio::spawn(async move {
            let _ = tokio::io::copy(&mut client_r, &mut up_w).await;
        });
        let mut up_r = down
            .await
            .unwrap_or_else(|_| panic!("proxy down task panicked"));
        // Drain remaining upstream bytes silently.
        let mut sink = [0u8; 4096];
        loop {
            match up_r.read(&mut sink).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
        let _ = up.await;
    } else {
        // Transparent pipe.
        let _ = tokio::try_join!(
            tokio::io::copy(&mut client_r, &mut up_w),
            tokio::io::copy(&mut up_r, &mut client_w),
        );
    }

    Ok(())
}

fn find_double_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

// ---------------------------------------------------------------------------
// opencode launcher (manual, outside RuntimeEngine)
// ---------------------------------------------------------------------------

/// Spawn `opencode serve` and return the child plus its `http://host:port`
/// listen URL parsed from stderr.
async fn spawn_opencode_direct(cwd: &PathBuf) -> (Child, i32, String) {
    // Spawn as its own process-group leader so we can kill the Bun worker
    // along with the Node launcher on test teardown (opencode forks a
    // platform-specific binary; killing only the direct pid orphans it).
    let mut cmd = Command::new("opencode");
    cmd.args(["serve", "--port", "0", "--hostname", "127.0.0.1"])
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null())
        .env("OPENCODE_DISABLE_PROJECT_CONFIG", "1");
    unsafe {
        cmd.pre_exec(|| {
            nix::unistd::setsid()
                .map(|_| ())
                .map_err(std::io::Error::other)
        });
    }
    let mut child = cmd.spawn().expect("spawn opencode serve");
    let pgid = child.id().expect("child has pid") as i32;

    let stdout = child.stdout.take().expect("stdout piped");
    let stderr = child.stderr.take().expect("stderr piped");
    let mut stdout_lines = BufReader::new(stdout).lines();
    let mut stderr_lines = BufReader::new(stderr).lines();

    let re = regex::Regex::new(r"opencode server listening on (http://[\d.]+:\d+)").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let url = loop {
        if tokio::time::Instant::now() > deadline {
            child.kill().await.ok();
            panic!("opencode never printed listen URL");
        }
        tokio::select! {
            line = stdout_lines.next_line() => {
                if let Ok(Some(line)) = line {
                    if let Some(cap) = re.captures(&line) {
                        if let Some(m) = cap.get(1) {
                            break m.as_str().to_string();
                        }
                    }
                }
            }
            line = stderr_lines.next_line() => {
                if let Ok(Some(line)) = line {
                    if let Some(cap) = re.captures(&line) {
                        if let Some(m) = cap.get(1) {
                            break m.as_str().to_string();
                        }
                    }
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
    };

    // Drain both pipes in the background so opencode doesn't block.
    tokio::spawn(async move {
        while let Ok(Some(line)) = stdout_lines.next_line().await {
            tracing::debug!("opencode stdout: {line}");
        }
    });
    tokio::spawn(async move {
        while let Ok(Some(line)) = stderr_lines.next_line().await {
            tracing::debug!("opencode stderr: {line}");
        }
    });

    (child, pgid, url)
}

/// SIGKILL the entire process group. The caller spawned opencode as its
/// own session leader (setsid above), so `pid == pgid` and `kill(-pid)`
/// reaps the Bun worker along with the Node launcher.
fn kill_group(pgid: i32) {
    use nix::sys::signal::{kill, Signal as Sig};
    use nix::unistd::Pid;
    let _ = kill(Pid::from_raw(-pgid), Sig::SIGKILL);
}

fn url_to_socket_addr(url: &str) -> SocketAddr {
    let host_port = url.trim_start_matches("http://");
    host_port.parse().expect("parse opencode addr")
}

// ---------------------------------------------------------------------------
// Test: SSE drop triggers a reconnect via the proxy
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn sse_drop_triggers_reconnect() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let wd = tempfile::tempdir().unwrap();
    let cwd = wd.path().to_path_buf();

    // 1. Launch opencode manually and capture its URL.
    let (_child, pgid, opencode_url) = spawn_opencode_direct(&cwd).await;
    let upstream_addr = url_to_socket_addr(&opencode_url);

    // 2. Wait for opencode's HTTP to be live (health endpoint 200).
    let probe_client = reqwest::Client::new();
    let health_url = format!("{}/global/health", opencode_url);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while tokio::time::Instant::now() < deadline {
        if let Ok(resp) = probe_client.get(&health_url).send().await {
            if resp.status().is_success() {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // 3. Start the proxy. Configure it to drop the first /global/event
    // connection after a few hundred bytes (the SSE stream starts with
    // some `server.connected` + heartbeat frames; we want the cut to
    // arrive AFTER the protocol has fully subscribed but well before the
    // 15s heartbeat default kicks in).
    let state = Arc::new(ProxyState::default());
    state.drop_sse_after_bytes.store(256, Ordering::SeqCst);
    let proxy_addr = start_proxy(upstream_addr, state.clone()).await.unwrap();
    let proxy_url = format!("http://{}", proxy_addr);

    // 4. Construct HttpProtocolCtx pointing at the proxy.
    let agent_id = AgentId::new("sse-drop-1");
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let engine = RuntimeEngine::new();
    let mut signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (status_tx, _status_rx) = watch::channel(AgentRecord {
        id: agent_id.clone(),
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: Vec::new(),
        delivery_dispositions: Vec::new(),
        adapter: "opencode".to_string(),
        state: AgentState::Starting,
        pid: None,
        worktree_name: None,
        worktree_path: None,
        last_activity: SystemTime::now(),
    });
    let ctx = HttpProtocolCtx {
        mcp_readiness: None,
        live_facts: std::sync::Arc::new(
            unc_runtime::engine::agent_supervisor::LiveSessionFacts::default(),
        ),
        execution_generation: None,
        agent_id: agent_id.clone(),
        adapter_name: "opencode".into(),
        base_url: proxy_url.clone(),
        spawn_model: String::new(),
        spawn_effort: None,
        context_length: None,
        auto_compact_tokens: 300_000,
        worktree_path: None,
        working_dir: cwd.clone(),
        scratch_dir: cwd.clone(),
        resume_session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        codex_root: None,
        fork_from: None,
        cmd_rx,
        signal_tx: signal_tx.clone(),
        status_tx,
        turn_epoch_counter: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        protocol_failed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        stop_requested: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        protocol_failure: Arc::new(std::sync::Mutex::new(None)),
    };

    // 5. Drive the protocol in its own task.
    let proto_handle = tokio::spawn(async move {
        use unc_runtime::adapter::Adapter;
        use unc_runtime::adapter::OpenCodeAdapter;
        let adapter = OpenCodeAdapter;
        if let Some(proto) = adapter.http_protocol() {
            proto.run(ctx).await;
        }
    });

    // 6. Wait for at least one SSE request observed by the proxy AND for
    // the protocol to emit AgentStateChanged{Idle} (proves the initial
    // subscription succeeded). Cap at 60s.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let mut saw_idle = false;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(300), signal_rx.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => saw_idle = true,
            Ok(Ok(Signal::SpawnFailed { error, .. })) => {
                panic!("SpawnFailed via proxy: {error}");
            }
            _ => {}
        }
        if saw_idle && state.sse_request_count.load(Ordering::SeqCst) >= 1 {
            break;
        }
    }
    assert!(saw_idle, "protocol never reached Idle through the proxy");
    assert!(
        state.sse_request_count.load(Ordering::SeqCst) >= 1,
        "no /global/event request observed"
    );

    // 7. The drop hook fires when SSE bytes cross 256 — opencode's first
    // few `server.heartbeat` frames push past that within ~10-20s. Wait
    // for the reconnect, capped at 60s.
    let reconnect_deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while tokio::time::Instant::now() < reconnect_deadline {
        if state.sse_request_count.load(Ordering::SeqCst) >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let count = state.sse_request_count.load(Ordering::SeqCst);
    assert!(
        count >= 2,
        "expected ≥2 /global/event requests (initial + reconnect after drop), got {count}"
    );

    // 8. Cleanup. The protocol's graceful stop won't be able to reach the
    // proxy after we kill opencode, so just abort it.
    let _ = cmd_tx.send(SupervisorMsg::Stop { reason: None });
    let _ = tokio::time::timeout(Duration::from_secs(15), proto_handle).await;
    kill_group(pgid);
}

// ---------------------------------------------------------------------------
// Test: heartbeat-gap override forces reconnect under SSE starvation
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn sse_heartbeat_timeout_triggers_reconnect() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let wd = tempfile::tempdir().unwrap();
    let cwd = wd.path().to_path_buf();

    // Force a short heartbeat gap so the test doesn't have to wait the
    // 15s production default. opencode's natural heartbeat is every 10s,
    // so a 2.5s gap reliably trips on the first inter-frame quiet period.
    // The env var is read by `opencode_protocol::heartbeat_gap` once per
    // run inside `OpenCodeHttpProtocol::run`. The guard ensures the var
    // is restored even if the test panics partway through.
    let _hb_guard = EnvVarGuard::set("UNC_OPENCODE_HEARTBEAT_GAP_MS", "2500");

    let (_child, pgid, opencode_url) = spawn_opencode_direct(&cwd).await;
    let upstream_addr = url_to_socket_addr(&opencode_url);

    let probe_client = reqwest::Client::new();
    let health_url = format!("{}/global/health", opencode_url);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while tokio::time::Instant::now() < deadline {
        if let Ok(resp) = probe_client.get(&health_url).send().await {
            if resp.status().is_success() {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Transparent proxy — no drop hook. The reconnect signal we're after
    // here is the heartbeat timeout: opencode's heartbeats arrive every
    // 10s; with a 2.5s gap the first inter-frame silence trips
    // `SseError::SseInactivityTimeout` and the reconnect loop re-opens the
    // stream. So we expect the proxy to see ≥2 /global/event requests
    // within ~10-15s.
    let state = Arc::new(ProxyState::default());
    let proxy_addr = start_proxy(upstream_addr, state.clone()).await.unwrap();
    let proxy_url = format!("http://{}", proxy_addr);

    let agent_id = AgentId::new("sse-hb-1");
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let engine = RuntimeEngine::new();
    let _signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (status_tx, _status_rx) = watch::channel(AgentRecord {
        id: agent_id.clone(),
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: Vec::new(),
        delivery_dispositions: Vec::new(),
        adapter: "opencode".to_string(),
        state: AgentState::Starting,
        pid: None,
        worktree_name: None,
        worktree_path: None,
        last_activity: SystemTime::now(),
    });
    let ctx = HttpProtocolCtx {
        mcp_readiness: None,
        live_facts: std::sync::Arc::new(
            unc_runtime::engine::agent_supervisor::LiveSessionFacts::default(),
        ),
        execution_generation: None,
        agent_id: agent_id.clone(),
        adapter_name: "opencode".into(),
        base_url: proxy_url.clone(),
        spawn_model: String::new(),
        spawn_effort: None,
        context_length: None,
        auto_compact_tokens: 300_000,
        worktree_path: None,
        working_dir: cwd.clone(),
        scratch_dir: cwd.clone(),
        resume_session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        codex_root: None,
        fork_from: None,
        cmd_rx,
        signal_tx: signal_tx.clone(),
        status_tx,
        turn_epoch_counter: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        protocol_failed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        stop_requested: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        protocol_failure: Arc::new(std::sync::Mutex::new(None)),
    };

    let proto_handle = tokio::spawn(async move {
        use unc_runtime::adapter::Adapter;
        use unc_runtime::adapter::OpenCodeAdapter;
        if let Some(proto) = OpenCodeAdapter.http_protocol() {
            proto.run(ctx).await;
        }
    });

    // Wait up to 30s for the second /global/event request.
    let reconnect_deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while tokio::time::Instant::now() < reconnect_deadline {
        if state.sse_request_count.load(Ordering::SeqCst) >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let count = state.sse_request_count.load(Ordering::SeqCst);
    assert!(
        count >= 2,
        "heartbeat gap override should force a reconnect within 30s, but only saw {count} /global/event requests"
    );

    let _ = cmd_tx.send(SupervisorMsg::Stop { reason: None });
    let _ = tokio::time::timeout(Duration::from_secs(15), proto_handle).await;
    kill_group(pgid);
    // _hb_guard drops here, restoring the env var.
}
