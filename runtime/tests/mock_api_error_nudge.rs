//! Integration tests for the mid-response connection-drop auto-nudge in the
//! agent supervisor.
//!
//! When the detector reports `Errored(Other("api_error"))` (Claude Code dropped
//! its connection mid-turn) and the agent then settles Idle *without the harness
//! resuming on its own*, the supervisor writes "continue" to the PTY to nudge
//! the abandoned turn forward.
//!
//! Detection strategy (mirrors `mock_quota_gate.rs`): the mock script echoes any
//! stdin line back as "working: <line>", which the mock parser surfaces as a
//! response block → the agent reports `Working(Responding("continue"))`.
//!
//! * Positive: the agent goes Errored → Idle directly, so the supervisor sends
//!   "continue" and the echo preview IS observed.
//! * Negative: the harness resumes on its own (a "working: …" line flips
//!   Errored → Working before idle), so the nudge is disarmed and NO "continue"
//!   preview is observed.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{broadcast, watch};

use unc_runtime::adapter::{
    Adapter, AdapterCapabilities, InterruptMethod, PromptPattern, ScreenParser, StopMethod,
};
use unc_runtime::engine::agent_supervisor::{run_supervisor, SupervisorMsg};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::PtySession;
use unc_runtime::types::{
    AgentError, AgentErrorKind, AgentId, AgentRecord, AgentState, McpConfig,
    Result as RuntimeResult, Signal, SpawnConfig, WorkingActivity,
};

/// Unique marker the mock script prints to trigger an `api_error` frame.
const API_ERROR_MARKER: &str = "API_ERROR_NUDGE_MARKER";

/// Marker for an `API Error:` frame whose detail names a credential failure.
const AUTH_API_ERROR_MARKER: &str = "API_ERROR_AUTH_MARKER";

/// The error and the idle prompt in ONE write: the held `Unknown` line can
/// only settle from a tick, since no later read arrives to settle it.
const SINGLE_FRAME_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'API_ERROR_NUDGE_MARKER\nready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
  sleep 0.05
  printf 'ready> \n'
done
"#;

/// A credential failure reported through the `API Error:` frame, then idle:
/// `continue` would only repeat it, so no nudge.
const AUTH_THEN_IDLE_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'API_ERROR_AUTH_MARKER\n'
sleep 0.15
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
  sleep 0.05
  printf 'ready> \n'
done
"#;

/// Script that errors then sits idle: the supervisor should nudge "continue".
///   1. print the api-error marker → supervisor arms the nudge.
///   2. print an idle prompt → after idle_threshold, Errored → Idle → nudge.
///   3. echo any stdin line back as "working: <line>" → surfaces the "continue"
///      nudge as a `Responding` preview.
const IDLE_THEN_NUDGE_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'API_ERROR_NUDGE_MARKER\n'
sleep 0.15
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
  sleep 0.05
  printf 'ready> \n'
done
"#;

/// Script where the harness recovers on its own after the error: the nudge must
/// be disarmed and NO "continue" written.
///   1. print the api-error marker → it settles (held `Unknown` lines wait
///      `DELTA_SETTLE`, published by the next 200 ms tick) and arms the nudge.
///   2. print a "working: …" line → new response block → Errored → Working →
///      supervisor DISARMS the nudge.
///   3. print an idle prompt → Working → Idle, but with the nudge disarmed.
const SELF_RECOVER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'API_ERROR_NUDGE_MARKER\n'
sleep 0.5
printf 'working: recovered on its own\n'
sleep 0.15
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
  sleep 0.05
  printf 'ready> \n'
done
"#;

/// A connection drop answering a typed `/compact`. The supervisor publishes
/// `Working` for the command and then sits in its enter confirmation (a nested
/// drain that blocks the main loop for its whole window), so the error settles
/// there.
///   1. idle prompt; the first stdin line is the `/compact` the test sends.
///   2. it answers with an api-error frame and an idle prompt, no response.
///   3. later lines echo as `working: <line>` on a cleared screen, surfacing
///      the `continue` nudge. The nudge has its own enter confirmation, which
///      reads the echo but adopts no preview; with no prompt left on screen the
///      turn stays working until the main loop adopts it.
const NESTED_DRAIN_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  break
done
printf 'API_ERROR_NUDGE_MARKER\n'
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf '\033[2J\033[Hworking: %s\n' "$line"
done
"#;

/// The `continue` nudge meets the same dropped connection again: no response,
/// just the same error frame and the prompt. The retry ended nothing, so the
/// agent must stay `Errored` rather than settle `Idle`.
const SAME_ERROR_AGAIN_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'API_ERROR_NUDGE_MARKER\n'
sleep 0.15
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'API_ERROR_NUDGE_MARKER again\n'
  printf 'ready> \n'
done
"#;

/// How long `confirm_enter_submitted` holds the main loop when the composer
/// never reads empty (this adapter's parser reports it `Absent`).
const ENTER_CONFIRMATION_WINDOW: Duration = Duration::from_secs(5);

struct ApiErrorTestScreenParser;

impl ScreenParser for ApiErrorTestScreenParser {
    fn is_idle(&self, content: &str) -> bool {
        content.lines().any(|l| l.trim().starts_with("ready>"))
    }

    fn classify_error(&self, line: &str) -> Option<AgentError> {
        if line.contains(AUTH_API_ERROR_MARKER) {
            Some(AgentError {
                kind: AgentErrorKind::AuthFailure,
                provider_code: Some(
                    unc_runtime::adapter::claude::CLAUDE_API_ERROR_CODE.to_string(),
                ),
                message: Some(line.to_string()),
            })
        } else if line.contains(API_ERROR_MARKER) {
            // Shaped exactly like Claude's `API Error:` frame: the kind is
            // whatever the detail says (nothing here, so `Unknown`), and the
            // `api_error` PROVIDER CODE is what the supervisor's self-nudge
            // arms on. Arming on a field rather than on the message is what
            // lets the transition dedup ignore prose.
            Some(AgentError {
                kind: AgentErrorKind::Unknown,
                provider_code: Some(
                    unc_runtime::adapter::claude::CLAUDE_API_ERROR_CODE.to_string(),
                ),
                message: Some(line.to_string()),
            })
        } else {
            None
        }
    }

    fn has_live_error_banner(&self, content: &str) -> bool {
        // Like Claude's: an error line with no response below it.
        let lines: Vec<&str> = content.lines().collect();
        lines
            .iter()
            .rposition(|l| self.classify_error(l).is_some())
            .is_some_and(|i| {
                !lines[i + 1..]
                    .iter()
                    .any(|l| l.trim().starts_with("working: "))
            })
    }

    fn extract_responses(&self, content: &str) -> Vec<String> {
        // Lines starting with "working: " are response blocks. This surfaces the
        // "continue" echo as a preview AND drives Errored → Working self-recovery.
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

struct ApiErrorTestAdapter {
    script: &'static str,
    confirm_enter: bool,
}

#[async_trait]
impl Adapter for ApiErrorTestAdapter {
    fn name(&self) -> &str {
        "api-error-test"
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
            vec!["-c".to_string(), self.script.to_string()],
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
        Box::new(ApiErrorTestScreenParser)
    }

    fn needs_enter_confirmation(&self) -> bool {
        self.confirm_enter
    }

    fn compact_input(&self) -> Option<&'static str> {
        self.confirm_enter.then_some("/compact")
    }
}

/// Spawn `run_supervisor` with the api-error-test adapter running `script`.
async fn spawn_api_error_supervisor(
    label: &str,
    script: &'static str,
) -> (AgentId, broadcast::Receiver<Signal>, tempfile::TempDir) {
    let (agent_id, signal_rx, dir, _cmd_tx) = spawn_supervisor_with(label, script, false).await;
    (agent_id, signal_rx, dir)
}

async fn spawn_supervisor_with(
    label: &str,
    script: &'static str,
    confirm_enter: bool,
) -> (
    AgentId,
    broadcast::Receiver<Signal>,
    tempfile::TempDir,
    tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
) {
    let engine = RuntimeEngine::new();
    let signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();

    let agent_id = AgentId::new(label);

    let dir = tempfile::tempdir().unwrap();
    let adapter: Arc<dyn Adapter> = Arc::new(ApiErrorTestAdapter {
        script,
        confirm_enter,
    });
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
        adapter: "api-error-test".to_string(),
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

    drop(scratch);

    (agent_id, signal_rx, dir, cmd_tx)
}

/// Positive: agent goes Errored(api_error) → Idle directly, so the supervisor
/// nudges "continue" (echoed back as a preview starting with "continue").
#[tokio::test]
async fn api_error_nudges_continue_when_idle() {
    let (agent_id, mut sig, _dir) =
        spawn_api_error_supervisor("api-error-nudge", IDLE_THEN_NUDGE_SCRIPT).await;

    let mut saw_api_error = false;
    let mut saw_continue_preview = false;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state:
                    AgentState::Errored(AgentError {
                        provider_code: Some(k),
                        ..
                    }),
                ..
            })) if a == agent_id && k == "api_error" => {
                saw_api_error = true;
            }
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if a == agent_id && preview.starts_with("continue") => {
                saw_continue_preview = true;
                break;
            }
            _ => {}
        }
    }

    assert!(
        saw_api_error,
        "expected Errored(Other(\"api_error\")) to be detected"
    );
    assert!(
        saw_continue_preview,
        "expected a Responding preview carrying 'continue' — the supervisor \
         should nudge the idle agent after a mid-response connection drop"
    );
}

/// Negative: the harness resumes on its own (Errored → Working before idle), so
/// the nudge is disarmed and NO "continue" is written.
#[tokio::test]
async fn api_error_no_nudge_when_harness_self_recovers() {
    let (agent_id, mut sig, _dir) =
        spawn_api_error_supervisor("api-error-self-recover", SELF_RECOVER_SCRIPT).await;

    let mut saw_api_error = false;
    let mut saw_working_recovery = false;
    let mut saw_continue_preview = false;

    // 4.5 s comfortably covers the idle_threshold (2 s) + a nudge echo, so a
    // spurious nudge would be observed if the disarm failed.
    let deadline = tokio::time::Instant::now() + Duration::from_millis(4500);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state:
                    AgentState::Errored(AgentError {
                        provider_code: Some(k),
                        ..
                    }),
                ..
            })) if a == agent_id && k == "api_error" => {
                saw_api_error = true;
            }
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(_),
                ..
            })) if a == agent_id => {
                saw_working_recovery = true;
            }
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if a == agent_id && preview.starts_with("continue") => {
                saw_continue_preview = true;
            }
            _ => {}
        }
    }

    assert!(
        saw_api_error,
        "expected Errored(Other(\"api_error\")) to be detected"
    );
    assert!(
        saw_working_recovery,
        "expected the harness to self-recover (Errored → Working)"
    );
    assert!(
        !saw_continue_preview,
        "expected NO 'continue' nudge when the harness resumed on its own"
    );
}

/// Watch `agent_id`'s signals until a `continue` echo arrives or `window`
/// elapses. Returns (saw an `api_error` Errored, saw the `continue` echo).
async fn observe_nudge(
    agent_id: &AgentId,
    sig: &mut broadcast::Receiver<Signal>,
    window: Duration,
) -> (Option<AgentErrorKind>, bool) {
    let mut api_error = None;
    let deadline = tokio::time::Instant::now() + window;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state:
                    AgentState::Errored(AgentError {
                        kind,
                        provider_code: Some(k),
                        ..
                    }),
                ..
            })) if a == *agent_id && k == "api_error" => {
                api_error = Some(kind);
            }
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if a == *agent_id && preview.starts_with("continue") => {
                return (api_error, true);
            }
            _ => {}
        }
    }
    (api_error, false)
}

/// The unclassifiable error and the idle prompt arrive in one read, so the
/// held `Unknown` settles from the tick. Its publication still arms the
/// nudge.
#[tokio::test]
async fn a_tick_settled_api_error_still_nudges_continue() {
    let (agent_id, mut sig, _dir) =
        spawn_api_error_supervisor("api-error-tick-settled", SINGLE_FRAME_SCRIPT).await;
    let (api_error, nudged) = observe_nudge(&agent_id, &mut sig, Duration::from_secs(5)).await;
    assert_eq!(api_error, Some(AgentErrorKind::Unknown));
    assert!(
        nudged,
        "expected the tick-settled api_error to nudge 'continue'"
    );
}

/// `continue` cannot fix a credential failure: the frame is published, and
/// no nudge follows.
#[tokio::test]
async fn an_auth_failure_api_error_does_not_nudge() {
    let (agent_id, mut sig, _dir) =
        spawn_api_error_supervisor("api-error-auth", AUTH_THEN_IDLE_SCRIPT).await;
    // idle_threshold (2 s) plus an echo: a nudge would be visible here.
    let (api_error, nudged) = observe_nudge(&agent_id, &mut sig, Duration::from_millis(4500)).await;
    assert_eq!(api_error, Some(AgentErrorKind::AuthFailure));
    assert!(!nudged, "a credential failure must not be nudged");
}

/// An api error that settles inside a nested drain (the `/compact` enter
/// confirmation) is published through the same path as the main loop's, so it
/// arms the nudge and the next idle writes `continue`.
#[tokio::test]
async fn an_api_error_settled_during_enter_confirmation_nudges_continue() {
    let (agent_id, mut sig, _dir, cmd_tx) =
        spawn_supervisor_with("api-error-nested-drain", NESTED_DRAIN_SCRIPT, true).await;

    let mut sent_at: Option<tokio::time::Instant> = None;
    let mut error_after: Option<Duration> = None;
    let mut nudged = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Idle,
                ..
            })) if a == agent_id && sent_at.is_none() => {
                let (reply, _) = tokio::sync::oneshot::channel();
                cmd_tx.send(SupervisorMsg::Compact { reply }).unwrap();
                sent_at = Some(tokio::time::Instant::now());
            }
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state:
                    AgentState::Errored(AgentError {
                        provider_code: Some(k),
                        ..
                    }),
                ..
            })) if a == agent_id && k == "api_error" => {
                error_after = sent_at.map(|at| at.elapsed());
            }
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if a == agent_id && preview.starts_with("continue") => {
                nudged = true;
                break;
            }
            _ => {}
        }
    }

    let error_after = error_after.expect("the api error answering /compact was published");
    // The main loop is blocked for the whole confirmation window, so only the
    // nested drain can have published the error before it ends.
    assert!(
        error_after < ENTER_CONFIRMATION_WINDOW,
        "the error settled after the confirmation window ({error_after:?})"
    );
    assert!(nudged, "expected 'continue' once the agent settled idle");
}

/// A nudge whose retry hits the same error again is an attempt that failed,
/// not recovery: the agent never publishes `Idle`.
#[tokio::test]
async fn a_nudge_that_meets_the_same_error_never_reports_idle() {
    let (agent_id, mut sig, _dir) =
        spawn_api_error_supervisor("api-error-same-again", SAME_ERROR_AGAIN_SCRIPT).await;

    let mut errored = false;
    let mut idle = false;
    // The first nudge lands after idle_threshold (2 s); a failed retry would
    // settle Idle one idle_threshold plus the 2 s debounce later.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(9);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state,
                ..
            })) if a == agent_id => match new_state {
                AgentState::Errored(AgentError {
                    provider_code: Some(k),
                    ..
                }) if k == "api_error" => errored = true,
                AgentState::Idle => idle = true,
                _ => {}
            },
            _ => {}
        }
    }

    assert!(errored, "expected the api_error to be published");
    assert!(
        !idle,
        "a nudge that met the same error must not report Idle"
    );
}
