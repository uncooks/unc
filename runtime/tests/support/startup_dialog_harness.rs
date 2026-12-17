#![allow(dead_code)]

//! Shared mock-PTY harness for the startup-dialog tests.
//!
//! The mock CLI is a bash script on a real PTY, driven by the production
//! `run_supervisor`. Both tests here need a CLI that paints something and then
//! stops talking, which is the one shape the older dialog tests never covered:
//! they all repaint, and a repaint is what the output-driven code path needs to
//! do any work at all.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{broadcast, watch};

use unc_runtime::adapter::{
    Adapter, AdapterCapabilities, ComposerGeometry, ComposerState, DialogHandler, InterruptMethod,
    PromptPattern, ScreenParser, StopMethod,
};
use unc_runtime::engine::agent_supervisor::{run_supervisor, StallPolicy};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::PtySession;
use unc_runtime::types::{
    AgentError, AgentId, AgentRecord, AgentState, McpConfig, Result as RuntimeResult, Signal,
    SpawnConfig,
};

/// Idle at `ready>`; the composer is whatever follows `compose>`; `count: N`
/// lines surface as `Responding` previews so a test can read them off the signal bus.
pub struct StartupTestScreenParser;

impl ScreenParser for StartupTestScreenParser {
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
                l.trim()
                    .strip_prefix("count: ")
                    .map(|c| format!("count:{}", c.trim()))
            })
            .collect()
    }

    fn composer_state(&self, screen: &vt100::Screen) -> ComposerState {
        let content = screen.contents();
        let Some(line) = content
            .lines()
            .rev()
            .find_map(|l| l.trim().strip_prefix("compose>"))
        else {
            return ComposerState::Absent;
        };
        let text = line.trim();
        if text.is_empty() {
            ComposerState::Empty
        } else {
            ComposerState::Text(text.to_string(), ComposerGeometry::unmeasured())
        }
    }

    fn clean_content_lines(&self, content: &str) -> Vec<String> {
        content
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    }
}

/// An adapter whose script and startup handlers the test supplies.
pub struct ScriptedAdapter {
    pub script: String,
    pub startup: Vec<DialogHandler>,
}

#[async_trait]
impl Adapter for ScriptedAdapter {
    fn name(&self) -> &str {
        "startup-dialog-test"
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
            vec!["-c".to_string(), self.script.clone()],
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
        Box::new(StartupTestScreenParser)
    }
    fn startup_dialogs(&self, _git_backed: bool) -> Vec<DialogHandler> {
        self.startup.clone()
    }
}

/// Start the production supervisor over a PTY running `adapter`'s script.
pub async fn spawn_supervisor(
    adapter: Arc<dyn Adapter>,
    id: &str,
    stall: StallPolicy,
) -> (AgentId, broadcast::Receiver<Signal>, tempfile::TempDir) {
    let (agent_id, signal_rx, _status_rx, dir) =
        spawn_supervisor_with_status(adapter, id, stall).await;
    (agent_id, signal_rx, dir)
}

/// [`spawn_supervisor`], also returning the supervisor's published
/// `AgentRecord`, the record reconnect `ActiveAgents` snapshots read.
pub async fn spawn_supervisor_with_status(
    adapter: Arc<dyn Adapter>,
    id: &str,
    stall: StallPolicy,
) -> (
    AgentId,
    broadcast::Receiver<Signal>,
    watch::Receiver<AgentRecord>,
    tempfile::TempDir,
) {
    let engine = RuntimeEngine::new();
    let signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (_cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();

    let agent_id = AgentId::new(id);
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
        adapter: "startup-dialog-test".to_string(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: std::time::SystemTime::now(),
    };
    let (status_tx, status_rx) = watch::channel(initial_record);

    let proxy_claim = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        std::sync::Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        agent_id.clone(),
    )
    .await;
    tokio::spawn(run_supervisor(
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
        stall,
        None,  // worktree_path
        false, // git_backed (no repo — plain PTY test harness)
        None,  // worktree_name
        None,
        None, // parent_branch
        dir.path().to_path_buf(),
        None,
        None,
        proxy_claim,
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));
    drop(scratch);
    (agent_id, signal_rx, status_rx, dir)
}

#[path = "completion.rs"]
pub mod completion;
pub async fn spawn_supervisor_owned(
    adapter: Arc<dyn Adapter>,
    id: &str,
    stall: StallPolicy,
) -> (
    AgentId,
    broadcast::Receiver<Signal>,
    watch::Receiver<AgentRecord>,
    completion::Fixture,
) {
    spawn_supervisor_owned_with_heartbeat(adapter, id, stall, Duration::from_secs(3600)).await
}

/// [`spawn_supervisor_owned`] with the supervisor's PTY-silence window
/// (`heartbeat_idle`), after which it reports `AgentInactivityObserved`.
pub async fn spawn_supervisor_owned_with_heartbeat(
    adapter: Arc<dyn Adapter>,
    id: &str,
    stall: StallPolicy,
    heartbeat_idle: Duration,
) -> (
    AgentId,
    broadcast::Receiver<Signal>,
    watch::Receiver<AgentRecord>,
    completion::Fixture,
) {
    let engine = RuntimeEngine::new();
    let signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();

    let agent_id = AgentId::new(id);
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
        adapter: "startup-dialog-test".to_string(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: std::time::SystemTime::now(),
    };
    let (status_tx, status_rx) = watch::channel(initial_record);

    let proxy_claim = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        std::sync::Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        agent_id.clone(),
    )
    .await;
    let pid = session.child.id().unwrap();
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
        heartbeat_idle,
        stall,
        None,  // worktree_path
        false, // git_backed (no repo — plain PTY test harness)
        None,  // worktree_name
        None,
        None, // parent_branch
        dir.path().to_path_buf(),
        None,
        None,
        proxy_claim,
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));
    drop(scratch);
    (
        agent_id,
        signal_rx,
        status_rx,
        completion::Fixture {
            dir,
            tx: cmd_tx,
            task,
            pid,
        },
    )
}
