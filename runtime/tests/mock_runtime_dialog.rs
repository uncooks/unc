/// Integration tests for runtime-dialog auto-answering in the agent supervisor.
///
/// A dialog that stays on screen after an answer must not trigger the
/// supervisor to resend its response on every output frame.
/// If the keystroke lands in the composer as text instead of dismissing the
/// dialog, repeated answers can flood the input field (thousands of
/// `1`s). The fix answers once per on-screen appearance and, as a hardening,
/// clears the composer if the answer leaks into it.
///
/// The mock CLI is a bash script driving a real PTY. Two adapters exercise the
/// two behaviors:
///   * `OnceAdapter` / `ONCE_SCRIPT` — the dialog persists across many frames
///     and the script counts how many response bytes the supervisor writes.
///     Expected: exactly 1.
///   * `LeakAdapter` / `LEAK_SCRIPT` — the script echoes the response into a
///     rendered composer line (simulating a leak) and clears it when it receives
///     the adapter's clear sequence (Ctrl-U). Expected: the composer ends empty.
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{broadcast, watch};

use unc_runtime::adapter::{
    Adapter, AdapterCapabilities, ComposerGeometry, ComposerState, DialogHandler, InterruptMethod,
    PromptPattern, ScreenParser, SessionTailer, StopMethod, TailerEntry,
};
use unc_runtime::engine::agent_supervisor::{run_supervisor, SupervisorMsg};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::PtySession;
use unc_runtime::types::{
    AgentError, AgentErrorKind, AgentId, AgentRecord, AgentState, McpConfig,
    Result as RuntimeResult, Signal, SpawnConfig, WorkingActivity,
};

// ---------------------------------------------------------------------------
// Once-per-appearance: the dialog persists; the script counts response bytes.
// ---------------------------------------------------------------------------

/// Puts the tty in raw mode, repaints the rate-limit dialog across many frames
/// (never consuming the `1`), then drains every byte the supervisor wrote and
/// reports the count via a `count: N` line (surfaced as a `Responding` preview).
const ONCE_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
# Repaint the dialog many times so the supervisor sees it across many output
# chunks. Buggy code answers once per chunk; fixed code answers once total.
for i in $(seq 1 12); do
  printf 'What do you want to do?\r\n1. Stop and wait for limit to reset\r\n'
  sleep 0.08
done
# Drain whatever the supervisor typed and count the '1' bytes.
# Integer timeout only: macOS ships bash 3.2, whose `read` rejects a fractional
# `-t` outright ("invalid timeout specification"), which skips the loop entirely
# and reports a count of 0 no matter what the supervisor wrote.
buf=""
while IFS= read -r -n1 -t 1 ch; do
  buf="${buf}${ch}"
done
printf 'count: %s\r\n' "${#buf}"
printf 'ready> \r\n'
sleep 2
"#;

/// Echoes each received response byte into a rendered composer line
/// (`compose> 111…`) to simulate the leak, and clears that line when it receives
/// Ctrl-U (0x15). Keeps the dialog text on screen the whole time.
const LEAK_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
compose=""
render() {
  printf '\r\nWhat do you want to do?\r\n1. Stop and wait for limit to reset\r\n'
  printf 'compose> %s\r\n' "$compose"
}
render
# React to bytes the supervisor writes: '1' appends to the composer (leak),
# Ctrl-U (0x15) clears it. Redraw after each so the screen reflects state.
while IFS= read -r -n1 -t 4 ch; do
  code=$(printf '%d' "'$ch" 2>/dev/null || echo 0)
  if [[ "$ch" == "1" ]]; then
    compose="${compose}1"
    render
  elif [[ "$code" == "21" ]]; then
    compose=""
    render
    printf 'CLEARED\r\n'
  fi
done
printf 'ready> \r\n'
sleep 2
"#;

/// Screen parser: idle at a `ready>` prompt; composer content is the text after
/// `compose>`; errors never fire; previews are `count:`/`CLEARED` lines.
struct DialogTestScreenParser;

impl ScreenParser for DialogTestScreenParser {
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
                t.strip_prefix("count: ")
                    .map(|c| format!("count:{}", c.trim()))
                    .or_else(|| (t == "CLEARED").then(|| "CLEARED".to_string()))
            })
            .collect()
    }

    fn composer_state(&self, screen: &vt100::Screen) -> ComposerState {
        let content = screen.contents();
        // The mock composer line is `compose> <text>`; return <text> (or None
        // when empty), mirroring how the real parser reads the `❯` prompt.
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

fn dialog_handler(error: Option<AgentErrorKind>) -> DialogHandler {
    DialogHandler {
        detect: vec!["what do you want to do?", "stop and wait"],
        live_lines: vec![],
        last_line: None,
        response: b"1",
        label: "rate limit options dialog",
        error,
    }
}

/// Paints the rate-limit modal once and then goes silent — the incident's
/// shape. The real CLI parks after option 1 is taken, so the quota banner never
/// reaches the PTY as a line and the classifier is never given anything to
/// classify. Nothing here ever prints a banner either, on purpose: if the state
/// still arrives, it can only have come from the handler.
const QUOTA_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'What do you want to do?\r\n1. Stop and wait for limit to reset\r\n'
# Consume the supervisor's answer and record that it landed. The supervisor
# arms its pending error in the same breath as writing that byte, so this file
# appearing means "the dialog has been answered and the grace is running" —
# which is the ordering `ScriptedTailer` waits for. Nothing is printed: the
# real CLI parks silently after option 1, which is the whole point.
read -r -n1 -t 10 _ans || true
: > answered
# Parked. No further output, ever.
sleep 20
"#;

/// Adapter for the once-per-appearance test.
struct OnceAdapter;
/// Adapter for the leak-recovery test (advertises a Ctrl-U clear sequence).
struct LeakAdapter;
/// Adapter for the dialog-raises-the-error tests. The modal carries a
/// `QuotaExceeded` the way the real Claude handler does.
struct QuotaDialogAdapter {
    /// Entries the session tailer hands back on its first poll. Empty models a
    /// session log that never records the banner; one `ErrorBanner` models the
    /// real thing, where the provider writes it the moment it draws the modal.
    tailer_entries: Vec<TailerEntry>,
}

/// One-shot session tailer, released by the mock CLI rather than by the clock.
///
/// It withholds its entries until `gate` exists, which `QUOTA_SCRIPT` creates
/// only after it has read the supervisor's answer to the modal. Without that
/// the entries come back on the very first poll, and every supervisor path
/// drains the tailer before it looks at runtime dialogs — so the banner would
/// land before `arm_dialog_error` ever ran, the same-kind guard would skip
/// arming, and the test would pass whether or not the `ErrorBanner` arm still
/// cancels a pending dialog error. The gate is what makes the banner arrive
/// second, which is the only order in which the cancellation is exercised.
struct ScriptedTailer {
    entries: Vec<TailerEntry>,
    gate: std::path::PathBuf,
}

impl ScriptedTailer {
    fn release(&mut self) -> Vec<TailerEntry> {
        if self.entries.is_empty() || !self.gate.exists() {
            return Vec::new();
        }
        std::mem::take(&mut self.entries)
    }
}

impl SessionTailer for ScriptedTailer {
    fn poll(&mut self) -> Vec<TailerEntry> {
        self.release()
    }
    fn flush(&mut self) -> Vec<TailerEntry> {
        self.release()
    }
    fn session_id(&mut self) -> Option<String> {
        None
    }
}

macro_rules! impl_dialog_adapter {
    ($name:ty, $script:expr, $clear:expr) => {
        #[async_trait]
        impl Adapter for $name {
            fn name(&self) -> &str {
                "dialog-test"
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
                    vec!["-c".to_string(), $script.to_string()],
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
                Box::new(DialogTestScreenParser)
            }
            fn runtime_dialogs(&self) -> Vec<DialogHandler> {
                vec![dialog_handler(None)]
            }
            fn clear_prompt_sequence(&self) -> Option<&'static [u8]> {
                $clear
            }
        }
    };
}

impl_dialog_adapter!(OnceAdapter, ONCE_SCRIPT, None);
impl_dialog_adapter!(LeakAdapter, LEAK_SCRIPT, Some(&[0x15u8]));

#[async_trait]
impl Adapter for QuotaDialogAdapter {
    fn name(&self) -> &str {
        "dialog-test"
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
        Box::new(DialogTestScreenParser)
    }
    fn runtime_dialogs(&self) -> Vec<DialogHandler> {
        vec![dialog_handler(Some(AgentErrorKind::QuotaExceeded(None)))]
    }
    fn create_session_tailer(
        &self,
        working_dir: &std::path::Path,
        _resume_session_id: Option<&str>,
    ) -> Option<Box<dyn SessionTailer>> {
        Some(Box::new(ScriptedTailer {
            entries: self.tailer_entries.iter().map(clone_entry).collect(),
            // The mock CLI runs with this as its cwd.
            gate: working_dir.join("answered"),
        }))
    }
}

/// `TailerEntry` is deliberately not `Clone` (most variants own large payloads
/// that nothing needs twice). The one shape these tests replay is small.
fn clone_entry(entry: &TailerEntry) -> TailerEntry {
    match entry {
        TailerEntry::ErrorBanner { error, .. } => TailerEntry::ErrorBanner {
            error: error.clone(),
            logged_at: None,
        },
        other => unreachable!("scripted tailer only replays quota banners, got {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

async fn spawn_dialog_supervisor(
    adapter: Arc<dyn Adapter>,
    id: &str,
) -> (AgentId, broadcast::Receiver<Signal>, tempfile::TempDir) {
    let (agent_id, sig, dir, _cmd_tx) = spawn_dialog_supervisor_with_cmd(adapter, id).await;
    (agent_id, sig, dir)
}

/// Same harness, keeping the command sender alive so a test can deliver input
/// to the running supervisor.
async fn spawn_dialog_supervisor_with_cmd(
    adapter: Arc<dyn Adapter>,
    id: &str,
) -> (
    AgentId,
    broadcast::Receiver<Signal>,
    tempfile::TempDir,
    tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
) {
    let (agent_id, sig, dir, cmd_tx, _status_rx) =
        spawn_dialog_supervisor_with_status(adapter, id).await;
    (agent_id, sig, dir, cmd_tx)
}

/// Same harness, also returning the supervisor's published `AgentRecord`,
/// the record reconnect `ActiveAgents` snapshots read.
async fn spawn_dialog_supervisor_with_status(
    adapter: Arc<dyn Adapter>,
    id: &str,
) -> (
    AgentId,
    broadcast::Receiver<Signal>,
    tempfile::TempDir,
    tokio::sync::mpsc::UnboundedSender<SupervisorMsg>,
    watch::Receiver<AgentRecord>,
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
        adapter: "dialog-test".to_string(),
        state: AgentState::Starting,
        pid: session.child.id(),
        worktree_name: None,
        worktree_path: None,
        last_activity: std::time::SystemTime::now(),
    };
    let (status_tx, status_rx) = watch::channel(initial_record);

    let id_c = agent_id.clone();
    let wd = dir.path().to_path_buf();
    // Empty registry — these tests don't exercise MCP proxy teardown.
    let proxy_claim = unc_runtime::mcp_proxy::McpProxyClaim::capture(
        std::sync::Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
        agent_id.clone(),
    )
    .await;
    tokio::spawn(run_supervisor(
        id_c,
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
        None,  // worktree_path
        false, // git_backed (no repo — plain PTY test harness)
        None,  // worktree_name
        None,
        None, // parent_branch
        wd,
        None,
        None,
        proxy_claim,
        // No docker in these tests: an inert claim reaps nothing.
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));
    drop(scratch);
    (agent_id, signal_rx, dir, cmd_tx, status_rx)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// The runtime dialog response must be written exactly once even though the
/// dialog stays on screen across many repaint frames. The mock counts the `1`
/// bytes it received and reports `count:1`. Pre-fix this count was ~12.
#[tokio::test]
async fn runtime_dialog_answer_sent_once() {
    let adapter: Arc<dyn Adapter> = Arc::new(OnceAdapter);
    let (agent_id, mut sig, _dir) = spawn_dialog_supervisor(adapter, "dialog-once").await;

    let mut count: Option<u32> = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if a == agent_id && preview.starts_with("count:") => {
                let digits: String = preview.chars().filter(|c| c.is_ascii_digit()).collect();
                if let Ok(n) = digits.parse::<u32>() {
                    count = Some(n);
                    break;
                }
            }
            _ => {}
        }
    }

    assert_eq!(
        count,
        Some(1),
        "supervisor must answer the runtime dialog exactly once per appearance \
         (pre-fix it re-sent the response on every repaint frame)"
    );
}

/// When the auto-answer leaks into the composer as text, the supervisor must
/// send the adapter's clear-prompt sequence (Ctrl-U) so the input field is
/// wiped. The mock emits `CLEARED` when it receives Ctrl-U; the final composer
/// must be empty.
#[tokio::test]
async fn leaked_dialog_answer_is_cleared() {
    let adapter: Arc<dyn Adapter> = Arc::new(LeakAdapter);
    let (agent_id, mut sig, _dir) = spawn_dialog_supervisor(adapter, "dialog-leak").await;

    let mut saw_cleared = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                agent_id: a,
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if a == agent_id && preview.starts_with("CLEARED") => {
                saw_cleared = true;
                break;
            }
            _ => {}
        }
    }

    assert!(
        saw_cleared,
        "supervisor must send the clear-prompt sequence when the dialog answer \
         leaks into the composer"
    );
}

/// Collect the first `Errored` state the agent reports, within `window`.
async fn first_error(
    sig: &mut broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    window: Duration,
) -> Option<AgentError> {
    let deadline = tokio::time::Instant::now() + window;
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(Signal::AgentStateChanged {
            agent_id: a,
            new_state: AgentState::Errored(err),
            ..
        })) = tokio::time::timeout(Duration::from_millis(200), sig.recv()).await
        {
            if a == *agent_id {
                return Some(err);
            }
        }
    }
    None
}

/// The point of the whole exercise: the rate-limit modal must produce the agent
/// state, not just the keystroke.
///
/// The mock paints the modal once and then parks, exactly as the CLI does once
/// option 1 is taken. No quota banner is ever printed, so the screen classifier
/// has nothing to classify — which is what made this silent in production for
/// nine minutes, until a human attached a terminal and the resize repaint handed
/// the classifier a line. If the state still arrives here, the handler raised it.
#[tokio::test]
async fn rate_limit_dialog_reports_the_cap_without_any_banner_on_screen() {
    let adapter: Arc<dyn Adapter> = Arc::new(QuotaDialogAdapter {
        tailer_entries: Vec::new(),
    });
    let (agent_id, mut sig, _dir) = spawn_dialog_supervisor(adapter, "dialog-quota").await;

    let err = first_error(&mut sig, &agent_id, Duration::from_secs(12))
        .await
        .expect("answering the rate-limit modal must report the cap");

    assert!(
        matches!(err.kind, AgentErrorKind::QuotaExceeded(None)),
        "no session log to complete it, so the reset time is honestly absent: {err:?}"
    );
    assert_eq!(
        err.provider_code.as_deref(),
        Some("quota_live"),
        "the modal is chrome the CLI is drawing now, never a repaint — the \
         control plane's resume warm-up guard reads exactly this"
    );
}

/// When the session log records the banner — which is what really happens; the
/// provider writes it the moment it draws the modal — the reset time rides out
/// with the error, and only one error is reported.
///
/// That single-signal property is load-bearing. A reset-less quota error arms no
/// retry marker AND queues Slack copy telling a person to restart the agent, and
/// nothing corrects a notice once it is queued. So the dialog holds its error for
/// `QUOTA_DIALOG_RESET_GRACE` and lets the log complete it.
#[tokio::test]
async fn session_log_completes_the_dialog_error_with_the_reset_time() {
    let reset = chrono::Utc::now() + chrono::Duration::hours(6);
    let adapter: Arc<dyn Adapter> = Arc::new(QuotaDialogAdapter {
        tailer_entries: vec![TailerEntry::ErrorBanner {
            error: AgentError {
                kind: AgentErrorKind::QuotaExceeded(Some(reset)),
                provider_code: Some("quota_live".to_string()),
                message: Some(
                    "You've hit your weekly limit · resets Sep 23, 3pm (UTC)".to_string(),
                ),
            },
            logged_at: None,
        }],
    });
    let (agent_id, mut sig, _dir) = spawn_dialog_supervisor(adapter, "dialog-quota-log").await;

    let err = first_error(&mut sig, &agent_id, Duration::from_secs(12))
        .await
        .expect("the session log's banner must report the cap");

    assert_eq!(
        err.kind,
        AgentErrorKind::QuotaExceeded(Some(reset)),
        "the reset time is what makes the block recoverable without a person: {err:?}"
    );

    // And the dialog's poorer version must not follow it out. Same kind, no
    // reset time — the control plane charges one occurrence per kind, so a
    // second frame would not re-arm anything, but it would report a regression
    // of what we already know.
    let second = first_error(&mut sig, &agent_id, QUOTA_DIALOG_RESET_GRACE_PLUS_SLACK).await;
    assert!(
        second.is_none(),
        "the log's banner cancels the dialog's pending error, got: {second:?}"
    );
}

/// Delivering a message to a capped agent must not cancel the cap.
///
/// The grace is three seconds wide and the control plane can push a queued
/// message into any of them. Writing text into a parked CLI is attempted
/// recovery, not observed recovery: it returns no quota, and the modal the
/// supervisor already answered is still the truth about this session. If input
/// dropped the pending error, the agent would sit capped and reported healthy —
/// exactly the silence this whole path exists to end.
#[tokio::test]
async fn input_during_the_grace_does_not_cancel_the_dialog_error() {
    let adapter: Arc<dyn Adapter> = Arc::new(QuotaDialogAdapter {
        tailer_entries: Vec::new(),
    });
    let (agent_id, mut sig, _dir, cmd_tx) =
        spawn_dialog_supervisor_with_cmd(adapter, "dialog-quota-input").await;

    // Land inside the grace: the modal paints immediately, so arming happens
    // within a tick or two, and the deadline is three seconds past that.
    tokio::time::sleep(Duration::from_millis(600)).await;
    cmd_tx
        .send(SupervisorMsg::Input {
            text: "keep going".to_string(),
            triggering_event_id: None,
            delivery_attempt_id: None,
        })
        .expect("supervisor is running");

    let err = first_error(&mut sig, &agent_id, Duration::from_secs(12))
        .await
        .expect("a message delivered to a capped agent must not erase the cap");

    assert!(
        matches!(err.kind, AgentErrorKind::QuotaExceeded(None)),
        "still the dialog's own error, reported once its grace ran out: {err:?}"
    );
}

/// Local copy of the supervisor's grace plus room for the tick, so the second
/// assertion above waits past the moment a pending dialog error would have
/// fired rather than racing it.
const QUOTA_DIALOG_RESET_GRACE_PLUS_SLACK: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------
// One report per cap: the screen and the session log see the same cap.
// ---------------------------------------------------------------------------

/// The reset time the mock CLI's `QUOTA` banner line and the session log
/// both report.
fn quota_reset() -> chrono::DateTime<chrono::Utc> {
    chrono::DateTime::from_timestamp(1_900_000_000, 0).expect("valid timestamp")
}

fn live_quota(reset: Option<chrono::DateTime<chrono::Utc>>) -> AgentError {
    AgentError {
        kind: AgentErrorKind::QuotaExceeded(reset),
        provider_code: Some("quota_live".to_string()),
        message: Some("You've hit your weekly limit".to_string()),
    }
}

/// [`DialogTestScreenParser`], plus a `QUOTA` banner line classified the way
/// Claude's screen classifier reads one: reset time, no provider code.
struct QuotaScreenParser;

impl ScreenParser for QuotaScreenParser {
    fn is_idle(&self, content: &str) -> bool {
        DialogTestScreenParser.is_idle(content)
    }
    fn classify_error(&self, line: &str) -> Option<AgentError> {
        line.trim().starts_with("QUOTA").then(|| AgentError {
            kind: AgentErrorKind::QuotaExceeded(Some(quota_reset())),
            provider_code: None,
            message: Some(line.trim().to_string()),
        })
    }
    fn extract_responses(&self, content: &str) -> Vec<String> {
        DialogTestScreenParser.extract_responses(content)
    }
    fn composer_state(&self, screen: &vt100::Screen) -> ComposerState {
        DialogTestScreenParser.composer_state(screen)
    }
    fn clean_content_lines(&self, content: &str) -> Vec<String> {
        DialogTestScreenParser.clean_content_lines(content)
    }
}

/// Session-log entries released one by one, each once the test creates its
/// gate file in the agent's working directory.
struct StagedTailer {
    stages: std::collections::VecDeque<(std::path::PathBuf, TailerEntry)>,
}

impl StagedTailer {
    fn release(&mut self) -> Vec<TailerEntry> {
        let mut out = Vec::new();
        while self.stages.front().is_some_and(|(gate, _)| gate.exists()) {
            out.push(self.stages.pop_front().expect("checked above").1);
        }
        out
    }
}

impl SessionTailer for StagedTailer {
    fn poll(&mut self) -> Vec<TailerEntry> {
        self.release()
    }
    fn flush(&mut self) -> Vec<TailerEntry> {
        self.release()
    }
    fn session_id(&mut self) -> Option<String> {
        None
    }
}

/// A CLI with a session log, whose screen classifier reads `QUOTA` lines.
struct ScreenQuotaAdapter {
    script: &'static str,
    /// `(gate file name, entry)` in release order.
    stages: Vec<(&'static str, AgentError)>,
    marker: Option<&'static str>,
}

#[async_trait]
impl Adapter for ScreenQuotaAdapter {
    fn name(&self) -> &str {
        "dialog-test"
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
        Box::new(QuotaScreenParser)
    }
    fn background_shell_marker(&self) -> Option<&'static str> {
        self.marker
    }
    fn create_session_tailer(
        &self,
        working_dir: &std::path::Path,
        _resume_session_id: Option<&str>,
    ) -> Option<Box<dyn SessionTailer>> {
        Some(Box::new(StagedTailer {
            stages: self
                .stages
                .iter()
                .map(|(gate, error)| {
                    (
                        working_dir.join(gate),
                        TailerEntry::ErrorBanner {
                            error: error.clone(),
                            logged_at: None,
                        },
                    )
                })
                .collect(),
        }))
    }
}

/// Paints the quota banner once, then parks silently.
const SCREEN_QUOTA_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'QUOTA weekly limit reached\r\n'
sleep 30
"#;

/// Every `Errored` state the agent reports within `window`.
async fn errors_within(
    sig: &mut broadcast::Receiver<Signal>,
    agent_id: &AgentId,
    window: Duration,
) -> Vec<AgentError> {
    let mut out = Vec::new();
    while let Some(err) = first_error(sig, agent_id, window).await {
        out.push(err);
    }
    out
}

/// Wait until the status watch holds a state matching `pred`.
async fn watch_until(
    status: &mut watch::Receiver<AgentRecord>,
    pred: impl Fn(&AgentState) -> bool,
) {
    tokio::time::timeout(
        Duration::from_secs(15),
        status.wait_for(|record| pred(&record.state)),
    )
    .await
    .expect("the status watch never reached the expected state")
    .expect("supervisor exited");
}

fn is_screen_quota(state: &AgentState) -> bool {
    matches!(
        state,
        AgentState::Errored(AgentError { kind: AgentErrorKind::QuotaExceeded(Some(reset)), provider_code: None, .. })
            if *reset == quota_reset()
    )
}

/// The screen shows the cap first; the session log reports it live a
/// moment later. One report goes out, carrying both the reset and the live
/// code — not the screen's version followed by the log's.
#[tokio::test]
async fn a_screen_first_cap_confirmed_by_the_session_log_is_reported_once() {
    let adapter: Arc<dyn Adapter> = Arc::new(ScreenQuotaAdapter {
        script: SCREEN_QUOTA_SCRIPT,
        stages: vec![("logged", live_quota(Some(quota_reset())))],
        marker: None,
    });
    let (agent_id, mut sig, dir, _cmd_tx, mut status) =
        spawn_dialog_supervisor_with_status(adapter, "screen-quota-log").await;

    watch_until(&mut status, is_screen_quota).await;
    std::fs::write(dir.path().join("logged"), b"").unwrap();

    let errors = errors_within(&mut sig, &agent_id, QUOTA_DIALOG_RESET_GRACE_PLUS_SLACK).await;
    assert_eq!(
        errors,
        vec![live_quota(Some(quota_reset()))],
        "one cap, one report"
    );
}

/// The screen shows the cap with its reset; the session log reports it live
/// but without one. The one report keeps the screen's reset.
#[tokio::test]
async fn a_reset_less_log_report_keeps_the_screen_reset() {
    let adapter: Arc<dyn Adapter> = Arc::new(ScreenQuotaAdapter {
        script: SCREEN_QUOTA_SCRIPT,
        stages: vec![("logged", live_quota(None))],
        marker: None,
    });
    let (agent_id, mut sig, dir, _cmd_tx, mut status) =
        spawn_dialog_supervisor_with_status(adapter, "screen-quota-reset-less-log").await;

    watch_until(&mut status, is_screen_quota).await;
    std::fs::write(dir.path().join("logged"), b"").unwrap();

    let errors = errors_within(&mut sig, &agent_id, QUOTA_DIALOG_RESET_GRACE_PLUS_SLACK).await;
    assert_eq!(
        errors,
        vec![live_quota(Some(quota_reset()))],
        "one cap, one report, with the screen's reset"
    );
}

/// With no session-log entry inside the grace, the screen's version is the
/// one report.
#[tokio::test]
async fn a_screen_only_cap_is_reported_once_after_the_grace() {
    let adapter: Arc<dyn Adapter> = Arc::new(ScreenQuotaAdapter {
        script: SCREEN_QUOTA_SCRIPT,
        stages: Vec::new(),
        marker: None,
    });
    let (agent_id, mut sig, _dir, _cmd_tx, mut status) =
        spawn_dialog_supervisor_with_status(adapter, "screen-quota-only").await;

    watch_until(&mut status, is_screen_quota).await;
    let errors = errors_within(&mut sig, &agent_id, QUOTA_DIALOG_RESET_GRACE_PLUS_SLACK).await;
    assert_eq!(errors.len(), 1, "one cap, one report: {errors:?}");
    assert!(
        is_screen_quota(&AgentState::Errored(errors[0].clone())),
        "{errors:?}"
    );
}

/// An idle prompt over a live marked background shell: the screen shows no
/// banner, so only the session log knows the agent is capped.
const VETOED_IDLE_SCRIPT: &str = r#"#!/usr/bin/env bash
set -uo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
bash -c 'sleep 60; :' 'shell-snapshots/snapshot-''mock' &
for _ in $(seq 1 300); do
  printf '\r\033[Kready> '
  sleep 0.2
done
"#;

/// A log-only cap, then an idle prompt the background-shell veto maps to
/// `Working(None)` in the status watch without publishing recovery, then a
/// reset-less log report of the same cap. Nothing is reported twice, and the
/// watch, which reconnect reads, keeps the reset time.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_reset_less_log_report_after_a_vetoed_idle_is_not_a_new_cap() {
    let adapter: Arc<dyn Adapter> = Arc::new(ScreenQuotaAdapter {
        script: VETOED_IDLE_SCRIPT,
        stages: vec![
            ("capped", live_quota(Some(quota_reset()))),
            ("reported_again", live_quota(None)),
        ],
        marker: Some("shell-snapshots/snapshot-mock"),
    });
    let (agent_id, mut sig, dir, _cmd_tx, mut status) =
        spawn_dialog_supervisor_with_status(adapter, "vetoed-idle-quota").await;

    std::fs::write(dir.path().join("capped"), b"").unwrap();
    let first = first_error(&mut sig, &agent_id, Duration::from_secs(15))
        .await
        .expect("the session log reports the cap");
    assert_eq!(first, live_quota(Some(quota_reset())));

    watch_until(&mut status, |state| *state == AgentState::Working(None)).await;
    std::fs::write(dir.path().join("reported_again"), b"").unwrap();
    watch_until(&mut status, |state| {
        *state == AgentState::Errored(live_quota(Some(quota_reset())))
    })
    .await;

    let again = errors_within(&mut sig, &agent_id, Duration::from_secs(2)).await;
    assert!(
        again.is_empty(),
        "the same cap was reported again: {again:?}"
    );
}
