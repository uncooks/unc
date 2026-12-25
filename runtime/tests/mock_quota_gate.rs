//! Quota reporting and control-plane-directed recovery in the PTY supervisor.
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{broadcast, watch};

use unc_runtime::adapter::{
    Adapter, AdapterCapabilities, InterruptMethod, PromptPattern, ScreenParser, SessionTailer,
    StopMethod, TailerEntry,
};
use unc_runtime::engine::agent_supervisor::{run_supervisor, StallPolicy, SupervisorMsg};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::PtySession;
use unc_runtime::types::{
    AgentError, AgentErrorKind, AgentId, AgentRecord, AgentState, McpConfig,
    Result as RuntimeResult, Signal, SpawnConfig, WorkingActivity,
};

// ---------------------------------------------------------------------------
// Test-only adapter
// ---------------------------------------------------------------------------

/// Unique marker written by the test script to trigger QuotaExceeded detection.
const QUOTA_MARKER: &str = "QUOTA_GATE_TEST_MARKER";

/// Bash script that:
/// 1. Outputs the quota marker with a past reset time.
/// 2. Waits briefly and outputs an idle prompt → `is_idle` returns true.
/// 3. Echoes any stdin line back as `"working: <line>"` then a fresh prompt
///    → detectable as a `Responding` preview if "continue" was written.
const QUOTA_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'QUOTA_GATE_TEST_MARKER\n'
sleep 0.15
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
  sleep 0.05
  printf 'ready> \n'
done
"#;

/// Bash script for the resume warm-up suppression test:
/// 1. Outputs the quota marker (simulating the pre-restart quota line repainted
///    from the resumed transcript) → must be SUPPRESSED during warm-up.
/// 2. Outputs an idle prompt and stays quiet long enough (> idle_threshold) for
///    the detector to settle Errored → Idle, ending resume warm-up.
/// 3. Outputs the quota marker AGAIN (a genuinely-new quota error after warm-up)
///    → must EMIT an `Errored(QuotaExceeded)` signal.
const RESUME_QUOTA_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'QUOTA_GATE_TEST_MARKER replayed\n'
sleep 0.15
printf 'ready> \n'
sleep 3.5
printf 'QUOTA_GATE_TEST_MARKER genuine\n'
sleep 0.15
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
  sleep 0.05
  printf 'ready> \n'
done
"#;

struct QuotaTestScreenParser;

impl ScreenParser for QuotaTestScreenParser {
    fn is_idle(&self, content: &str) -> bool {
        content.lines().any(|l| l.trim().starts_with("ready>"))
    }

    fn classify_error(&self, line: &str) -> Option<AgentError> {
        if line.contains(QUOTA_MARKER) {
            // A due reset is reported without an autonomous recovery prompt.
            let past = chrono::Utc::now() - chrono::Duration::hours(1);
            Some(AgentError::kind_only(AgentErrorKind::QuotaExceeded(Some(
                past,
            ))))
        } else {
            None
        }
    }

    fn live_quota_banner(&self, content: &str) -> Option<(AgentError, String)> {
        let line = content.lines().find(|line| line.trim() == QUOTA_MARKER)?;
        Some((self.classify_error(line)?, line.to_string()))
    }

    fn extract_responses(&self, content: &str) -> Vec<String> {
        // Lines that start with "working: " are treated as response blocks.
        // This is what surfaces the "continue" echo as a Responding preview.
        content
            .lines()
            .filter_map(|l| l.trim().strip_prefix("working: "))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect()
    }

    fn clean_content_lines(&self, content: &str) -> Vec<String> {
        content
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    }
}

struct QuotaTestAdapter;

#[async_trait]
impl Adapter for QuotaTestAdapter {
    fn name(&self) -> &str {
        "quota-test"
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
            vec!["-c".to_string(), QUOTA_SCRIPT.to_string()],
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
        Box::new(QuotaTestScreenParser)
    }
}

/// Same as `QuotaTestAdapter` but runs `RESUME_QUOTA_SCRIPT` (two quota lines
/// separated by an idle gap) for the resume warm-up suppression test.
struct ResumeQuotaTestAdapter;

#[async_trait]
impl Adapter for ResumeQuotaTestAdapter {
    fn name(&self) -> &str {
        "quota-test"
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
            vec!["-c".to_string(), RESUME_QUOTA_SCRIPT.to_string()],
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
        Box::new(QuotaTestScreenParser)
    }
}

/// A line only a human can answer (sign-in), as a resumed CLI repaints it
/// from the old transcript.
const HELD_BANNER_MARKER: &str = "HELD_BANNER_TEST_MARKER";

/// A resumed CLI that repaints a human-gated banner above its prompt, then
/// stays quiet.
const HELD_BANNER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'HELD_BANNER_TEST_MARKER\n'
printf 'ready> \n'
cat > /dev/null
"#;

/// Holds `is_idle` false while the banner is on screen, as Claude does for a
/// sign-in banner; the prompt below it still reads past the hold.
struct HeldBannerScreenParser;

impl ScreenParser for HeldBannerScreenParser {
    fn is_idle(&self, content: &str) -> bool {
        !content.contains(HELD_BANNER_MARKER) && self.is_idle_past_error_hold(content)
    }

    fn is_idle_past_error_hold(&self, content: &str) -> bool {
        content.lines().any(|l| l.trim().starts_with("ready>"))
    }

    fn classify_error(&self, line: &str) -> Option<AgentError> {
        line.contains(HELD_BANNER_MARKER)
            .then(|| AgentError::kind_only(AgentErrorKind::AuthFailure))
    }

    fn extract_responses(&self, _content: &str) -> Vec<String> {
        Vec::new()
    }

    fn clean_content_lines(&self, content: &str) -> Vec<String> {
        content
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    }
}

struct HeldBannerTestAdapter {
    /// The CLI has a session log that reports human-gated errors, as Claude's
    /// does. This one reports nothing.
    logs_errors: bool,
}

struct SilentTailer;

impl SessionTailer for SilentTailer {
    fn poll(&mut self) -> Vec<TailerEntry> {
        Vec::new()
    }
    fn flush(&mut self) -> Vec<TailerEntry> {
        Vec::new()
    }
    fn session_id(&mut self) -> Option<String> {
        None
    }
}

#[async_trait]
impl Adapter for HeldBannerTestAdapter {
    fn name(&self) -> &str {
        "held-banner-test"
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
            vec!["-c".to_string(), HELD_BANNER_SCRIPT.to_string()],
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
        Box::new(HeldBannerScreenParser)
    }

    fn create_session_tailer(
        &self,
        _working_dir: &std::path::Path,
        _resume_session_id: Option<&str>,
    ) -> Option<Box<dyn SessionTailer>> {
        self.logs_errors.then(|| Box::new(SilentTailer) as _)
    }

    fn session_log_reports_human_gated_errors(&self) -> bool {
        self.logs_errors
    }
}

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

/// Spawn `run_supervisor` with the quota-test adapter and return the signal
/// receiver.  The working dir `TempDir` is returned so the caller can keep it
/// alive for the duration of the test.
async fn spawn_quota_supervisor() -> (
    AgentId,
    broadcast::Receiver<Signal>,
    tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
    tempfile::TempDir,
) {
    let engine = RuntimeEngine::new();
    let signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();

    let agent_id = AgentId::new("quota-gate");

    let dir = tempfile::tempdir().unwrap();
    let adapter: Arc<dyn Adapter> = Arc::new(QuotaTestAdapter);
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
        adapter: "quota-test".to_string(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: std::time::SystemTime::now(),
    };
    let (status_tx, _status_rx) = watch::channel(initial_record);

    let id = agent_id.clone();
    let wd = dir.path().to_path_buf();
    let ad = adapter.clone();
    // Empty registry — these tests don't exercise MCP proxy teardown.
    let proxy_claim = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        std::sync::Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        agent_id.clone(),
    )
    .await;
    tokio::spawn(run_supervisor(
        id,
        None,
        None,
        ad,
        session,
        output_rx,
        cmd_rx,
        signal_tx,
        status_tx,
        Duration::from_secs(3600), // heartbeat — won't fire in the test window
        unc_runtime::engine::agent_supervisor::StallPolicy::default(),
        None,  // worktree_path
        false, // git_backed (no repo — plain PTY test harness)
        None,  // worktree_name
        None,
        None, // parent_branch
        wd,
        None, // resume_session_id
        None, // playwright_cache_dir
        proxy_claim,
        // No docker in these tests: an inert claim reaps nothing.
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));

    // scratch dir only needed for build_command; safe to drop now.
    drop(scratch);

    (agent_id, signal_rx, cmd_tx, dir)
}

/// Spawn `run_supervisor` with `resume_session_id = Some(...)` (so the
/// supervisor enters resume warm-up). Uses
/// `ResumeQuotaTestAdapter` / `RESUME_QUOTA_SCRIPT`.
async fn spawn_resume_quota_supervisor() -> (
    AgentId,
    broadcast::Receiver<Signal>,
    tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
    tempfile::TempDir,
) {
    spawn_resume_supervisor(Arc::new(ResumeQuotaTestAdapter), StallPolicy::default()).await
}

/// [`spawn_resume_quota_supervisor`] with any adapter and stall policy.
async fn spawn_resume_supervisor(
    adapter: Arc<dyn Adapter>,
    stall_policy: StallPolicy,
) -> (
    AgentId,
    broadcast::Receiver<Signal>,
    tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
    tempfile::TempDir,
) {
    let engine = RuntimeEngine::new();
    let signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();

    let agent_id = AgentId::new("quota-resume-warmup");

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
        adapter: "quota-test".to_string(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: std::time::SystemTime::now(),
    };
    let (status_tx, _status_rx) = watch::channel(initial_record);

    let id = agent_id.clone();
    let wd = dir.path().to_path_buf();
    let ad = adapter.clone();
    let proxy_claim_resume = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        std::sync::Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        agent_id.clone(),
    )
    .await;
    tokio::spawn(run_supervisor(
        id,
        None,
        None,
        ad,
        session,
        output_rx,
        cmd_rx,
        signal_tx,
        status_tx,
        Duration::from_secs(3600), // heartbeat — won't fire in the test window
        stall_policy,
        None,  // worktree_path
        false, // git_backed (no repo — plain PTY test harness)
        None,  // worktree_name
        None,
        None, // parent_branch
        wd,
        Some("prev-session".to_string()), // resume_session_id → resume warm-up
        None,                             // playwright_cache_dir
        proxy_claim_resume,
        // No docker in these tests: an inert claim reaps nothing.
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));

    drop(scratch);

    (agent_id, signal_rx, cmd_tx, dir)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async fn stop_quota_supervisor(
    cmd: tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
    signals: &mut broadcast::Receiver<Signal>,
) {
    cmd.send(SupervisorMsg::Stop { reason: None }).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Ok(signal) = signals.recv().await {
            if matches!(signal, Signal::AgentExited { .. }) {
                return;
            }
        }
        panic!("supervisor closed before terminal publication");
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn quota_recovery_requires_control_plane_continue() {
    let (agent_id, mut sig, cmd, _dir) = spawn_quota_supervisor().await;
    let mut saw_quota = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state:
                    AgentState::Errored(AgentError {
                        kind: AgentErrorKind::QuotaExceeded(Some(_)),
                        ..
                    }),
                ..
            })) if a == agent_id => saw_quota = true,
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if a == agent_id => {
                assert!(
                    !preview.starts_with("continue"),
                    "quota recovery must be directed by the control plane"
                );
            }
            _ => {}
        }
    }
    assert!(saw_quota, "the due quota deadline must still be reported");
    stop_quota_supervisor(cmd, &mut sig).await;
}

#[tokio::test]
async fn control_plane_continue_recovers_quota() {
    let (agent_id, mut sig, cmd, _dir) = spawn_quota_supervisor().await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Ok(signal) = sig.recv().await {
            if matches!(
                signal,
                Signal::AgentStateChanged {
                    new_state: AgentState::Errored(AgentError {
                        kind: AgentErrorKind::QuotaExceeded(_),
                        ..
                    }),
                    ..
                }
            ) {
                break;
            }
        }
    })
    .await
    .unwrap();
    cmd.send(SupervisorMsg::Input {
        text: "continue".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
    })
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Ok(signal) = sig.recv().await {
            if matches!(signal, Signal::AgentStateChanged { agent_id: a, new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))), .. } if a == agent_id && preview.starts_with("continue")) { return; }
        }
        panic!("supervisor exited before the directed continue");
    }).await.unwrap();
    stop_quota_supervisor(cmd, &mut sig).await;
}

/// Resume warm-up suppression (root-cause fix for the resume re-error flap):
/// when a session resumes, the CLI repaints the pre-restart transcript which
/// still contains the old quota line. That replayed line must NOT emit a
/// `quota_exceeded` `AgentStateChanged` while the supervisor is in resume
/// warm-up. A genuinely-new quota error after warm-up completes must still
/// emit.
///
/// `RESUME_QUOTA_SCRIPT` prints the quota marker immediately (replay during
/// warm-up → suppressed), settles to an idle prompt long enough for warm-up to
/// end (~2 s idle threshold), then prints the marker again at ~3.65 s (genuine
/// error after warm-up → emitted). The 3 s phase boundary sits between the two.
#[tokio::test]
async fn resume_warmup_suppresses_replayed_quota_then_emits_genuine() {
    let (agent_id, mut sig, cmd, _dir) = spawn_resume_quota_supervisor().await;

    let mut saw_early_quota = false; // before boundary → replayed (should be suppressed)
    let mut saw_late_quota = false; // after boundary → genuine (should emit)

    // Warm-up ends ~2.15 s (idle prompt at ~0.15 s + 2 s idle threshold); the
    // genuine quota line is printed at ~3.65 s. A 3 s boundary cleanly
    // separates the suppressed replay from the genuine post-warm-up error.
    let boundary = tokio::time::Instant::now() + Duration::from_secs(3);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state:
                    AgentState::Errored(AgentError {
                        kind: AgentErrorKind::QuotaExceeded(_),
                        ..
                    }),
                ..
            })) if a == agent_id => {
                if tokio::time::Instant::now() < boundary {
                    saw_early_quota = true;
                } else {
                    saw_late_quota = true;
                }
            }
            _ => {}
        }
    }

    assert!(
        !saw_early_quota,
        "replayed quota line must NOT emit quota_exceeded during resume warm-up"
    );
    assert!(
        saw_late_quota,
        "a genuinely-new quota error after warm-up must still emit quota_exceeded"
    );
    stop_quota_supervisor(cmd, &mut sig).await;
}

/// A resumed session that only repaints a human-gated banner reaches Idle with
/// no input, and the banner is never published.
#[tokio::test]
async fn a_replayed_banner_reaches_idle_without_input() {
    let adapter = Arc::new(HeldBannerTestAdapter { logs_errors: true });
    let (agent_id, mut sig, cmd, _dir) =
        spawn_resume_supervisor(adapter, StallPolicy::default()).await;
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let Signal::AgentStateChanged {
                agent_id: a,
                new_state,
                ..
            } = sig.recv().await.unwrap()
            else {
                continue;
            };
            assert!(
                a != agent_id || !matches!(new_state, AgentState::Errored(_)),
                "{new_state:?}"
            );
            if a == agent_id && new_state == AgentState::Idle {
                return;
            }
        }
    })
    .await
    .expect("the replayed banner holds the session out of Idle");
    stop_quota_supervisor(cmd, &mut sig).await;
}

/// A resumed CLI whose prompt sits below a replayed human-gated banner has
/// started: the startup watchdog stays quiet even though the banner holds the
/// screen out of idle and nothing is ever sent to it. The 3 s window is three
/// times the policy's spawn age, so the watchdog has had every chance to fire.
#[tokio::test]
async fn a_resumed_prompt_behind_a_replayed_banner_is_not_a_startup_stall() {
    let policy = StallPolicy {
        after_spawn: Duration::from_secs(1),
        quiet: Duration::from_millis(500),
        ..StallPolicy::default()
    };
    let (agent_id, mut sig, cmd, _dir) = spawn_resume_supervisor(
        Arc::new(HeldBannerTestAdapter { logs_errors: false }),
        policy,
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while let Ok(Ok(signal)) = tokio::time::timeout_at(deadline, sig.recv()).await {
        if let Signal::AgentStateChanged {
            agent_id: a,
            new_state: AgentState::Errored(error),
            ..
        } = &signal
        {
            assert!(
                *a != agent_id || error.provider_code.as_deref() != Some("startup_stalled"),
                "a prompt behind a replayed banner is not a stalled startup: {error:?}"
            );
        }
    }
    stop_quota_supervisor(cmd, &mut sig).await;
}
