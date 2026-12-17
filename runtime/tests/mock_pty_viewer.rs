//! Viewer geometry is measured by the PTY child after ordered supervisor commands.
//! Each request produces one stable report so the detector can settle its preview.
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{broadcast, watch};

use unc_runtime::adapter::{
    Adapter, AdapterCapabilities, ComposerGeometry, ComposerState, InterruptMethod, PromptPattern,
    ScreenParser, StopMethod,
};
use unc_runtime::engine::agent_supervisor::{run_supervisor, SupervisorMsg};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::{PtySession, PTY_COLS, PTY_ROWS};
use unc_runtime::types::{
    AgentError, AgentId, AgentRecord, AgentState, McpConfig, Result as RuntimeResult, Signal,
    SpawnConfig, WorkingActivity,
};

/// A request token identifies a fresh measurement, including repeated sizes.
/// The child waits for the next request after printing, leaving the first line
/// unchanged for the detector's preview settle interval.
const WINCH_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo
printf 'ready> \r\n'
while IFS= read -r request; do
  printf 'size: %s@%s\r\n' "$request" "$(stty size | tr ' ' 'x')"
done
"#;

struct WinchSupervisor {
    commands: tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
    task: tokio::task::JoinHandle<()>,
}

impl WinchSupervisor {
    async fn shutdown(mut self) {
        self.commands
            .send(SupervisorMsg::Stop { reason: None })
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), &mut self.task)
            .await
            .expect("geometry supervisor did not stop")
            .expect("geometry supervisor panicked");
    }
}

impl Drop for WinchSupervisor {
    fn drop(&mut self) {
        let _ = self.commands.send(SupervisorMsg::Stop { reason: None });
    }
}

struct WinchScreenParser;

impl ScreenParser for WinchScreenParser {
    fn is_idle(&self, content: &str) -> bool {
        content.lines().any(|l| l.trim().starts_with("ready>"))
    }

    fn classify_error(&self, _line: &str) -> Option<AgentError> {
        None
    }

    fn extract_responses(&self, content: &str) -> Vec<String> {
        content
            .lines()
            .filter_map(|l| {
                let t = l.trim();
                t.strip_prefix("size: ")
                    .map(|s| format!("size:{}", s.trim()))
            })
            .collect()
    }

    fn composer_state(&self, _screen: &vt100::Screen) -> ComposerState {
        ComposerState::Text(String::new(), ComposerGeometry::unmeasured())
    }

    fn clean_content_lines(&self, content: &str) -> Vec<String> {
        content
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    }
}

struct WinchAdapter;

#[async_trait]
impl Adapter for WinchAdapter {
    fn name(&self) -> &str {
        "winch-test"
    }
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities::default()
    }
    async fn configure_mcp(
        &self,
        _worktree: &std::path::Path,
        _config: &McpConfig,
    ) -> RuntimeResult<()> {
        Ok(())
    }
    fn build_command(
        &self,
        _config: &SpawnConfig,
        _scratch_dir: &std::path::Path,
        _session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        (
            "/bin/bash".to_string(),
            vec!["-c".to_string(), WINCH_SCRIPT.to_string()],
        )
    }
    fn prompt_patterns(&self) -> Vec<PromptPattern> {
        vec![PromptPattern {
            line_substring: "ready>".to_string(),
        }]
    }
    fn format_input(&self, text: &str) -> String {
        format!("{text}\n")
    }
    fn interrupt_method(&self) -> InterruptMethod {
        InterruptMethod::PtyInterrupt
    }
    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
    }
    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(WinchScreenParser)
    }
}

async fn spawn_winch_supervisor() -> (
    AgentId,
    broadcast::Receiver<Signal>,
    tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
    tempfile::TempDir,
    WinchSupervisor,
) {
    let engine = RuntimeEngine::new();
    let signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();

    let adapter: Arc<dyn Adapter> = Arc::new(WinchAdapter);
    let agent_id = AgentId::new("pty-geometry");
    let dir = tempfile::tempdir().unwrap();
    let spawn_cfg = SpawnConfig {
        working_dir: dir.path().to_path_buf(),
        inactivity_idle_secs: 3600,
        ..Default::default()
    };
    let scratch = tempfile::TempDir::new().unwrap();
    let (program, args) = adapter.build_command(&spawn_cfg, scratch.path(), None);
    let (session, output_rx) = PtySession::spawn(&program, &args, Some(dir.path()), &[])
        .await
        .unwrap();

    let initial_record = AgentRecord {
        id: agent_id.clone(),
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: Vec::new(),
        delivery_dispositions: Vec::new(),
        adapter: "winch-test".to_string(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: std::time::SystemTime::now(),
    };
    let (status_tx, _status_rx) = watch::channel(initial_record);
    let proxy_claim = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        std::sync::Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        agent_id.clone(),
    )
    .await;
    let task = tokio::spawn(run_supervisor(
        agent_id.clone(),
        None,
        None,
        adapter.clone(),
        session,
        output_rx,
        cmd_rx,
        signal_tx,
        status_tx,
        Duration::from_secs(3600),
        unc_runtime::engine::agent_supervisor::StallPolicy::default(),
        None,
        false,
        None,
        None,
        None,
        dir.path().to_path_buf(),
        None,
        None,
        proxy_claim,
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));
    drop(scratch);
    let supervisor = WinchSupervisor {
        commands: cmd_tx.clone(),
        task,
    };
    (agent_id, signal_rx, cmd_tx, dir, supervisor)
}

/// FIFO command ordering makes this measurement follow the resize or detach.
/// Exact token matching excludes snapshots and reports from earlier requests.
async fn assert_reported_size(
    agent_id: &AgentId,
    sig: &mut broadcast::Receiver<Signal>,
    commands: &tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
    token: &str,
    rows: u16,
    cols: u16,
) {
    commands
        .send(SupervisorMsg::RawInput(format!("{token}\n").into_bytes()))
        .unwrap();
    let expected = format!("size:{token}@{rows}x{cols}");
    let mut observed = Vec::new();
    let result = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match sig.recv().await {
                Ok(Signal::AgentStateChanged {
                    agent_id: a,
                    new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                    ..
                }) if a == *agent_id => {
                    if preview == expected {
                        return;
                    }
                    observed.push(preview);
                }
                Ok(exit @ Signal::AgentExited { .. }) => {
                    panic!("waiting for {expected:?}, observed {observed:?}, child exit: {exit:?}");
                }
                Ok(_) => {}
                Err(error) => panic!("waiting for {expected:?}, observed {observed:?}: {error}"),
            }
        }
    })
    .await;
    assert!(
        result.is_ok(),
        "waiting for {expected:?}, observed {observed:?}"
    );
}

#[tokio::test]
async fn the_last_viewer_leaving_restores_the_agents_own_geometry() {
    let (agent_id, mut sig, cmd_tx, _dir, supervisor) = spawn_winch_supervisor().await;
    assert_reported_size(&agent_id, &mut sig, &cmd_tx, "initial", PTY_ROWS, PTY_COLS).await;

    cmd_tx
        .send(SupervisorMsg::PtyStreamAdd("viewer-1".to_string()))
        .unwrap();
    cmd_tx
        .send(SupervisorMsg::Resize { rows: 48, cols: 46 })
        .unwrap();
    assert_reported_size(&agent_id, &mut sig, &cmd_tx, "attached", 48, 46).await;

    cmd_tx
        .send(SupervisorMsg::PtyStreamAdd("viewer-2".to_string()))
        .unwrap();
    cmd_tx
        .send(SupervisorMsg::PtyStreamRemove("viewer-1".to_string()))
        .unwrap();
    assert_reported_size(&agent_id, &mut sig, &cmd_tx, "remaining", 48, 46).await;

    cmd_tx
        .send(SupervisorMsg::PtyStreamRemove("viewer-2".to_string()))
        .unwrap();
    assert_reported_size(&agent_id, &mut sig, &cmd_tx, "detached", PTY_ROWS, PTY_COLS).await;
    supervisor.shutdown().await;
}

#[tokio::test]
async fn the_stop_all_command_clears_a_stream_whose_stop_was_never_delivered() {
    let (agent_id, mut sig, cmd_tx, _dir, supervisor) = spawn_winch_supervisor().await;
    assert_reported_size(&agent_id, &mut sig, &cmd_tx, "initial", PTY_ROWS, PTY_COLS).await;

    cmd_tx
        .send(SupervisorMsg::PtyStreamAdd("viewer-1".to_string()))
        .unwrap();
    cmd_tx
        .send(SupervisorMsg::Resize { rows: 48, cols: 46 })
        .unwrap();
    assert_reported_size(&agent_id, &mut sig, &cmd_tx, "attached", 48, 46).await;

    // No per-stream detach arrives. Stop-all must restore the child's geometry.
    cmd_tx.send(SupervisorMsg::PtyStreamStopAll).unwrap();
    assert_reported_size(&agent_id, &mut sig, &cmd_tx, "stop-all", PTY_ROWS, PTY_COLS).await;

    cmd_tx.send(SupervisorMsg::PtyStreamStopAll).unwrap();
    assert_reported_size(&agent_id, &mut sig, &cmd_tx, "repeated", PTY_ROWS, PTY_COLS).await;
    supervisor.shutdown().await;
}

// ---------------------------------------------------------------------------
// The production path: wire -> engine -> supervisor
// ---------------------------------------------------------------------------

/// Deserialize a real control-plane envelope and run it the way the WebSocket
/// client does. The tests above drive `SupervisorMsg` straight into a
/// supervisor, which proves the supervisor arm and nothing about the wire
/// variant or the engine's match — a wrong conversion there would leave
/// production unable to clear the set with every other test green.
/// Every engine command this file awaits is bounded: a wedged command fails
/// the test naming its step instead of holding the CI job until its limit.
const ENGINE_STEP_LIMIT: Duration = Duration::from_secs(30);

async fn bounded<T>(step: &str, fut: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(ENGINE_STEP_LIMIT, fut)
        .await
        .unwrap_or_else(|_| panic!("{step} did not finish within {ENGINE_STEP_LIMIT:?}"))
}

async fn dispatch_wire_command(
    engine: &RuntimeEngine,
    command: serde_json::Value,
) -> RuntimeResult<Option<serde_json::Value>> {
    let msg: unc_runtime::wire::ControlPlaneMessage = serde_json::from_value(serde_json::json!({
        "v": unc_runtime::wire::PROTOCOL_VERSION,
        "kind": "command",
        "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "command": command,
    }))
    .expect("control-plane envelope");
    unc_runtime::wire::validate_protocol_compatibility(&msg).expect("protocol compatibility");
    let command = unc_runtime::wire::wire_command_to_command(msg.command).expect("wire conversion");
    bounded("wire command", engine.handle_command(command)).await
}

/// The agent spawns without an explicit execution identity, and
/// `send_exact_agent_command` compares against `unwrap_or` defaults — so the
/// fence this agent answers to is generation 0 and the nil UUID.
fn stop_all_envelope(agent_id: &str, incarnation: uuid::Uuid) -> serde_json::Value {
    serde_json::json!({
        "type": "PtyStreamStopAll",
        "agentId": agent_id,
        "expectedExecutionGeneration": 0,
        "expectedSpawnIncarnationId": incarnation,
    })
}

/// Drain signals for `window`, reporting whether any PTY bytes were streamed
/// and whether the agent answered at all. The second half is what keeps the
/// first honest: silence because the PTY died proves nothing.
async fn observe(
    agent_id: &AgentId,
    sig: &mut broadcast::Receiver<Signal>,
    window: Duration,
) -> (usize, bool) {
    let deadline = tokio::time::Instant::now() + window;
    let mut streamed = 0usize;
    let mut answered = false;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(100), sig.recv()).await {
            Ok(Ok(Signal::PtyOutput { agent_id: a, .. })) if a == *agent_id => streamed += 1,
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if a == *agent_id && preview.contains("echo") => answered = true,
            Ok(Ok(_)) => {}
            Ok(Err(_)) => break,
            Err(_) => {}
        }
    }
    (streamed, answered)
}

async fn spawn_mock_agent(engine: &RuntimeEngine, agent_id: &AgentId) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    bounded(
        "spawn mock agent",
        engine.handle_command(unc_runtime::types::Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: "mock".into(),
            spawn: Box::new(SpawnConfig {
                working_dir: dir.path().to_path_buf(),
                inactivity_idle_secs: 3600,
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt: None,
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        }),
    )
    .await
    .expect("spawn mock agent");
    dir
}

async fn send_line(engine: &RuntimeEngine, agent_id: &AgentId, text: &str) {
    bounded(
        "send input",
        engine.handle_command(unc_runtime::types::Command::SendInput {
            agent_id: agent_id.clone(),
            text: text.to_string(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: 0,
            expected_spawn_incarnation_id: uuid::Uuid::nil(),
            review_head_sha: None,
        }),
    )
    .await
    .expect("send input");
}

/// The whole bug, end to end, over the real command path: a browser detach
/// whose `PtyStreamStop` never arrived leaves this runtime encoding and
/// shipping `PtyOutput` nobody reads, for the rest of the agent's life.
#[tokio::test]
async fn an_orphaned_stream_stops_emitting_output_after_the_wire_stop_all() {
    let repos = tempfile::tempdir().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
    let agent_id = AgentId::new("orphan-stream");
    let mut sig = engine.subscribe_signals();
    let _dir = spawn_mock_agent(&engine, &agent_id).await;

    // Let the mock script reach its prompt before anything attaches.
    let _ = observe(&agent_id, &mut sig, Duration::from_secs(2)).await;

    dispatch_wire_command(
        &engine,
        serde_json::json!({
            "type": "PtyStreamStart",
            "agentId": agent_id.to_string(),
            "streamId": "viewer-1",
            "expectedExecutionGeneration": 0,
            "expectedSpawnIncarnationId": uuid::Uuid::nil(),
        }),
    )
    .await
    .expect("stream start accepted");

    send_line(&engine, &agent_id, "echo one").await;
    let (streamed, answered) = observe(&agent_id, &mut sig, Duration::from_secs(6)).await;
    assert!(answered, "the mock agent never answered the first input");
    assert!(streamed > 0, "an attached viewer must receive PTY output");

    // The fence first, while there is still a stream to preserve. Run after the
    // real stop-all this would assert nothing at all.
    let refused = dispatch_wire_command(
        &engine,
        stop_all_envelope(&agent_id.to_string(), uuid::Uuid::from_u128(7)),
    )
    .await;
    assert!(
        refused.is_err(),
        "a stop-all for another incarnation must be refused"
    );
    send_line(&engine, &agent_id, "echo two").await;
    let (streamed, answered) = observe(&agent_id, &mut sig, Duration::from_secs(6)).await;
    assert!(answered, "the mock agent never answered the second input");
    assert!(
        streamed > 0,
        "a refused stop-all must leave the stream alone"
    );

    // No `PtyStreamStop` is sent anywhere in this test. This is the control
    // plane saying nobody is watching, which is all it can say once the stream
    // id died with the registration.
    dispatch_wire_command(
        &engine,
        stop_all_envelope(&agent_id.to_string(), uuid::Uuid::nil()),
    )
    .await
    .expect("stop-all accepted");

    send_line(&engine, &agent_id, "echo three").await;
    let (streamed, answered) = observe(&agent_id, &mut sig, Duration::from_secs(6)).await;
    assert!(
        answered,
        "the agent must still be alive and writing to its PTY"
    );
    assert_eq!(
        streamed, 0,
        "the runtime must go quiet once its last stream id is dropped"
    );

    // Leave no agent behind the engine: an unstopped PTY child outlives the test.
    bounded(
        "stop agent",
        engine.handle_command(unc_runtime::types::Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: None,
            keep_worktree: false,
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        }),
    )
    .await
    .expect("stop agent");
}
