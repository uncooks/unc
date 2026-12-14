//! Background-shell veto on `Idle`, driven through the production supervisor.
//!
//! In a recorded session, a test suite ran with `run_in_background` and the
//! screen read idle with the shell still alive. The runtime emitted `Idle`, and
//! the control plane's idle rest killed the process along with the test run.
//! The supervisor now asks the process tree: while the CLI has a direct child
//! carrying the adapter's background-shell marker, it neither emits `Idle` nor
//! publishes it in the `AgentRecord` that reconnect `ActiveAgents` snapshots
//! read.
//!
//! The mock CLI paints an idle prompt with no footer, starts a marked child and
//! keeps repainting the same idle prompt while the child lives. Repaints go
//! through the output path that publishes the detector's raw state.
#![cfg(target_os = "linux")]

use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::FutureExt;
use tokio::sync::{broadcast, watch};

use unc_runtime::adapter::{
    Adapter, AdapterCapabilities, ComposerState, DialogHandler, InterruptMethod, PromptPattern,
    ScreenParser, StopMethod,
};
use unc_runtime::engine::agent_supervisor::StallPolicy;
use unc_runtime::engine::process_tree::{children_with_cmdline, has_child_with_cmdline};
use unc_runtime::types::{
    AgentError, AgentErrorKind, AgentRecord, AgentState, McpConfig, Result as RuntimeResult,
    Signal, SpawnConfig, WorkingActivity,
};

#[path = "support/startup_dialog_harness.rs"]
mod harness;

use harness::completion::{checkpoint, observe, ReleaseGate};
use harness::{
    spawn_supervisor_owned, spawn_supervisor_owned_with_heartbeat, ScriptedAdapter,
    StartupTestScreenParser,
};

const MARKER: &str = "shell-snapshots/snapshot-mock";
/// [`MARKER`] as a shell word split by quotes. The mock CLI runs as
/// `bash -c <script>`, so a literal marker in the script would mark the CLI's
/// own cmdline and every child it forks (`stty`, `sleep`) until that child
/// execs; the background-shell scan would then see those transient PIDs.
const MARKER_WORD: &str = "'shell-snapshots/snapshot-''mock'";

/// Idle prompt, a marked background child, identical idle repaints every
/// 200ms while it lives, then silence. The marked bash blocks on a FIFO
/// until the fixture releases it.
fn script(gate: &ReleaseGate) -> String {
    format!(
        r#"#!/usr/bin/env bash
set -uo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
bash -c 'read -r _ < "$1"; :' {MARKER_WORD} '{}' &
shell=$!
while kill -0 "$shell" 2>/dev/null; do
  printf '\r\033[Kready> '
  sleep 0.2
done
wait "$shell" 2>/dev/null || true
read -r _
"#,
        gate.path().display()
    )
}

/// [`script`], except the idle repaints stop once `quiet` exists: from then
/// on the PTY is silent while the marked child keeps running, a turn waiting
/// on a background command.
fn silent_script(gate: &ReleaseGate, quiet: &std::path::Path) -> String {
    format!(
        r#"#!/usr/bin/env bash
set -uo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
bash -c 'read -r _ < "$1"; :' {MARKER_WORD} '{}' &
shell=$!
while [ ! -e '{}' ]; do
  printf '\r\033[Kready> '
  sleep 0.2
done
wait "$shell" 2>/dev/null || true
read -r _
"#,
        gate.path().display(),
        quiet.display()
    )
}

/// [`ScriptedAdapter`] with a chosen background-shell marker.
struct MarkedAdapter {
    inner: ScriptedAdapter,
    marker: Option<&'static str>,
    /// Read the screen with [`QuotaScreenParser`].
    quota: bool,
}

/// The quota cap's reset time, as the mock CLI's `QUOTA` line reports it.
fn quota_reset() -> chrono::DateTime<chrono::Utc> {
    chrono::DateTime::from_timestamp(1_900_000_000, 0).expect("valid timestamp")
}

/// [`StartupTestScreenParser`], plus Claude's `↓ to manage` background-tasks
/// footer and a `QUOTA` banner line classified as a cap resetting at
/// [`quota_reset`].
struct QuotaScreenParser;

impl ScreenParser for QuotaScreenParser {
    fn is_idle(&self, content: &str) -> bool {
        StartupTestScreenParser.is_idle(content)
    }
    fn classify_error(&self, line: &str) -> Option<AgentError> {
        line.trim().starts_with("QUOTA").then(|| AgentError {
            kind: AgentErrorKind::QuotaExceeded(Some(quota_reset())),
            provider_code: None,
            message: Some(line.trim().to_string()),
        })
    }
    fn extract_responses(&self, content: &str) -> Vec<String> {
        StartupTestScreenParser.extract_responses(content)
    }
    fn composer_state(&self, screen: &vt100::Screen) -> ComposerState {
        StartupTestScreenParser.composer_state(screen)
    }
    fn clean_content_lines(&self, content: &str) -> Vec<String> {
        StartupTestScreenParser.clean_content_lines(content)
    }
    fn detect_background_tasks(&self, screen: &str) -> bool {
        screen.contains("to manage")
    }
}

#[async_trait]
impl Adapter for MarkedAdapter {
    fn name(&self) -> &str {
        self.inner.name()
    }
    fn capabilities(&self) -> AdapterCapabilities {
        self.inner.capabilities()
    }
    async fn configure_mcp(
        &self,
        worktree: &std::path::Path,
        config: &McpConfig,
    ) -> RuntimeResult<()> {
        self.inner.configure_mcp(worktree, config).await
    }
    fn build_command(
        &self,
        config: &SpawnConfig,
        scratch_dir: &std::path::Path,
        session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        self.inner.build_command(config, scratch_dir, session_id)
    }
    fn prompt_patterns(&self) -> Vec<PromptPattern> {
        self.inner.prompt_patterns()
    }
    fn format_input(&self, text: &str) -> String {
        self.inner.format_input(text)
    }
    fn interrupt_method(&self) -> InterruptMethod {
        self.inner.interrupt_method()
    }
    fn stop_method(&self) -> StopMethod {
        self.inner.stop_method()
    }
    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        if self.quota {
            Box::new(QuotaScreenParser)
        } else {
            self.inner.screen_parser()
        }
    }
    fn startup_dialogs(&self, git_backed: bool) -> Vec<DialogHandler> {
        self.inner.startup_dialogs(git_backed)
    }
    fn background_shell_marker(&self) -> Option<&'static str> {
        self.marker
    }
}

/// Idle prompt and a long-lived marked child, then a quiet PTY with no
/// footer. The nudge's opening line is answered with `count: 1`, which
/// surfaces as a `Responding` preview. The nudge spans several lines and
/// names background tasks more than once, so only its opening line counts.
fn nudge_script(gate: &ReleaseGate) -> String {
    format!(
        r#"#!/usr/bin/env bash
set -uo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
bash -c 'read -r _ < "$1"; :' {MARKER_WORD} '{}' &
while IFS= read -r line; do
  case "$line" in
    "You have background tasks"*) printf 'count: 1\r\n' ;;
  esac
done
"#,
        gate.path().display()
    )
}

/// A marked child released by `first`, then, once it has exited and 1.5 s
/// have passed with no marked child, a second one released by `second`. Every
/// input line naming the PIDs is answered with `count: <n> <line>`; the
/// sequence number keeps repeated receipts distinct.
///
/// Reads poll with a timeout so the script can start the second child while
/// waiting for input; a timed-out partial line is kept and completed by the
/// next read.
fn backoff_script(first: &ReleaseGate, second: &ReleaseGate) -> String {
    format!(
        r#"#!/usr/bin/env bash
set -uo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
bash -c 'read -r _ < "$1"; :' {MARKER_WORD} '{}' &
first=$!
second=
buf=
n=0
while true; do
  if [ -z "$second" ] && ! kill -0 "$first" 2>/dev/null; then
    sleep 1.5
    bash -c 'read -r _ < "$1"; :' {MARKER_WORD} '{}' &
    second=$!
  fi
  IFS= read -r -t 0.2 part
  status=$?
  if [ "$status" -gt 128 ]; then buf="$buf$part"; continue; fi
  [ "$status" -eq 0 ] || exit 0
  line="$buf$part"
  buf=
  case "$line" in
    *"PIDs still running"*) n=$((n + 1)); printf 'count: %s %s\r\n' "$n" "$line" ;;
  esac
done
"#,
        first.path().display(),
        second.path().display()
    )
}

fn adapter_with(script: String, marker: Option<&'static str>) -> Arc<dyn Adapter> {
    Arc::new(MarkedAdapter {
        inner: ScriptedAdapter {
            script,
            startup: Vec::new(),
        },
        marker,
        quota: false,
    })
}

/// No marker: the background-tasks footer alone admits the nudge.
fn quota_adapter(script: String) -> Arc<dyn Adapter> {
    Arc::new(MarkedAdapter {
        inner: ScriptedAdapter {
            script,
            startup: Vec::new(),
        },
        marker: None,
        quota: true,
    })
}

/// The background-tasks footer over an idle prompt, optionally under a quota
/// banner already on screen. Each nudge's opening line is answered with
/// `count: <n>` and, with `answer_with_quota`, a fresh quota banner: the
/// nudge's turn re-hit the cap.
fn quota_nudge_script(banner_first: bool, answer_with_quota: bool) -> String {
    let banner = if banner_first {
        r"printf 'QUOTA weekly limit reached\r\n'"
    } else {
        ":"
    };
    let answer = if answer_with_quota {
        r"printf 'QUOTA weekly limit reached\r\n'"
    } else {
        ":"
    };
    format!(
        r#"#!/usr/bin/env bash
set -uo pipefail
stty raw -echo 2>/dev/null || true
{banner}
printf '1 shell · ↓ to manage\r\nready> \r\n'
n=0
while IFS= read -r line; do
  case "$line" in
    "You have background tasks"*)
      n=$((n + 1))
      printf 'count: %s\r\n' "$n"
      {answer}
      printf '1 shell · ↓ to manage\r\nready> \r\n'
      ;;
  esac
done
"#
    )
}

fn adapter(gate: &ReleaseGate, marker: Option<&'static str>) -> Arc<dyn Adapter> {
    adapter_with(script(gate), marker)
}

fn stall() -> StallPolicy {
    StallPolicy {
        after_spawn: Duration::from_secs(3600),
        quiet: Duration::from_secs(3600),
        turn_quiet: Duration::from_secs(3600),
        ..StallPolicy::default()
    }
}

/// Short background-nudge window so the nudge can fire inside a test.
const NUDGE_QUIET: Duration = Duration::from_secs(3);

fn nudge_stall() -> StallPolicy {
    StallPolicy {
        background_nudge_quiet: NUDGE_QUIET,
        ..stall()
    }
}

/// Whether a `count:` preview (the script's nudge receipt) arrives
/// before `deadline`.
async fn nudge_received(signals: &mut broadcast::Receiver<Signal>, deadline: Instant) -> bool {
    loop {
        let Some(left) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        match tokio::time::timeout(left, signals.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if preview.starts_with("count:") => return true,
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(_)) | Err(_) => return false,
        }
    }
}

/// The next preview echoing a nudge's PID line before `deadline`,
/// with the instant it arrived.
async fn next_pids_receipt(
    signals: &mut broadcast::Receiver<Signal>,
    deadline: Instant,
) -> Option<(Instant, String)> {
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        match tokio::time::timeout(left, signals.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                ..
            })) if preview.starts_with("count:") && preview.contains("PIDs still running") => {
                return Some((Instant::now(), preview))
            }
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(_)) | Err(_) => return None,
        }
    }
}

/// The CLI's only marked child once it is visible and differs from `not`.
async fn single_marked_child(cli: u32, not: Option<u32>) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let [pid] = children_with_cmdline(cli, MARKER)[..] {
            if Some(pid) != not {
                return pid;
            }
        }
        assert!(
            Instant::now() < deadline,
            "no single new marked child under CLI pid {cli}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Wait until the CLI's marked child is visible in `/proc`.
async fn wait_for_marked_child(status: &watch::Receiver<AgentRecord>) {
    let pid = status.borrow().pid.expect("CLI pid");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if has_child_with_cmdline(pid, MARKER) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "marked child never appeared under CLI pid {pid}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// First `Idle` signal before `deadline`, with the instant it arrived.
async fn next_idle(
    signals: &mut broadcast::Receiver<Signal>,
    deadline: Instant,
) -> Option<Instant> {
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        match tokio::time::timeout(left, signals.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => return Some(Instant::now()),
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(_)) | Err(_) => return None,
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_background_shell_withholds_idle_signal_and_published_state() {
    let gate = ReleaseGate::new();
    let (_id, mut signals, status, mut fixture) =
        spawn_supervisor_owned(adapter(&gate, Some(MARKER)), "bg-shell-veto", stall()).await;
    let result = std::panic::AssertUnwindSafe(async {
        wait_for_marked_child(&status).await;
        observe(&fixture.tx, |s| {
            s.idle_decision_due && s.shell_withholds_idle
        })
        .await;
        assert!(!matches!(status.borrow().state, AgentState::Idle));
        loop {
            match signals.try_recv() {
                Ok(signal) => assert!(
                    !matches!(
                        signal,
                        Signal::AgentStateChanged {
                            new_state: AgentState::Idle,
                            ..
                        }
                    ),
                    "Idle emitted while child is held"
                ),
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(error) => panic!("signal proof lost: {error}"),
            }
        }
        assert!(has_child_with_cmdline(status.borrow().pid.unwrap(), MARKER));
        gate.release();
        next_idle(&mut signals, Instant::now() + Duration::from_secs(15))
            .await
            .expect("Idle after release");
        checkpoint(&fixture.tx).await;
        assert_eq!(status.borrow().state, AgentState::Idle);
    })
    .catch_unwind()
    .await;
    gate.release();
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// PTY-silence window for [`silent_turn_reports_inactivity_as_working`].
const HEARTBEAT_IDLE: Duration = Duration::from_secs(3);

/// A turn waiting on a background command goes silent past the heartbeat
/// window. The runtime still reports the silence, and says the agent is
/// `Working`, so the control plane can tell it from a lost `Idle`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn silent_turn_reports_inactivity_as_working() {
    let gate = ReleaseGate::new();
    let quiet = tempfile::tempdir().unwrap();
    let quiet_path = quiet.path().join("quiet");
    let (id, mut signals, status, mut fixture) = spawn_supervisor_owned_with_heartbeat(
        adapter_with(silent_script(&gate, &quiet_path), Some(MARKER)),
        "bg-shell-silent-turn",
        stall(),
        HEARTBEAT_IDLE,
    )
    .await;
    let result = std::panic::AssertUnwindSafe(async {
        wait_for_marked_child(&status).await;
        observe(&fixture.tx, |s| {
            s.idle_decision_due && s.shell_withholds_idle
        })
        .await;
        // A repaint after the veto engaged publishes the withheld `Idle` as `Working`.
        let mut published = status.clone();
        tokio::time::timeout(
            Duration::from_secs(10),
            published.wait_for(|record| matches!(record.state, AgentState::Working(_))),
        )
        .await
        .expect("Working published while the child is held")
        .expect("status channel open");
        std::fs::write(&quiet_path, b"").unwrap();

        let deadline = Instant::now() + HEARTBEAT_IDLE + Duration::from_secs(20);
        let observed = loop {
            let left = deadline
                .checked_duration_since(Instant::now())
                .expect("AgentInactivityObserved before the deadline");
            match tokio::time::timeout(left, signals.recv()).await {
                Ok(Ok(Signal::AgentInactivityObserved {
                    agent_id,
                    agent_state,
                    ..
                })) if agent_id == id => break agent_state,
                Ok(Ok(Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                })) => panic!("Idle emitted while child is held"),
                Ok(Ok(_)) => continue,
                Ok(Err(error)) => panic!("signal proof lost: {error}"),
                Err(_) => panic!("no AgentInactivityObserved before the deadline"),
            }
        };
        assert!(
            matches!(observed, AgentState::Working(_)),
            "silent turn reported as {observed:?}"
        );
        assert!(has_child_with_cmdline(status.borrow().pid.unwrap(), MARKER));
        assert!(matches!(status.borrow().state, AgentState::Working(_)));
    })
    .catch_unwind()
    .await;
    gate.release();
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn adapter_without_marker_goes_idle_while_child_runs() {
    let gate = ReleaseGate::new();
    let (_id, mut signals, status, mut fixture) =
        spawn_supervisor_owned(adapter(&gate, None), "bg-shell-no-marker", stall()).await;
    let result = std::panic::AssertUnwindSafe(async {
        wait_for_marked_child(&status).await;
        next_idle(&mut signals, Instant::now() + Duration::from_secs(15))
            .await
            .expect("screen decides Idle without marker");
        assert!(has_child_with_cmdline(status.borrow().pid.unwrap(), MARKER));
    })
    .catch_unwind()
    .await;
    gate.release();
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn footerless_live_shell_gets_background_nudge() {
    let gate = ReleaseGate::new();
    let (_id, mut signals, status, mut fixture) = spawn_supervisor_owned(
        adapter_with(nudge_script(&gate), Some(MARKER)),
        "bg-shell-nudge",
        nudge_stall(),
    )
    .await;
    let result = std::panic::AssertUnwindSafe(async {
        wait_for_marked_child(&status).await;
        assert!(nudge_received(&mut signals, Instant::now() + Duration::from_secs(20)).await);
        assert!(has_child_with_cmdline(status.borrow().pid.unwrap(), MARKER));
    })
    .catch_unwind()
    .await;
    gate.release();
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn footerless_shell_without_marker_gets_no_nudge() {
    let gate = ReleaseGate::new();
    let (_id, mut signals, status, mut fixture) = spawn_supervisor_owned(
        adapter_with(nudge_script(&gate), None),
        "bg-shell-no-nudge",
        nudge_stall(),
    )
    .await;
    let result = std::panic::AssertUnwindSafe(async {
        wait_for_marked_child(&status).await;
        let observation = observe(&fixture.tx, |s| s.nudge_decision == Some(false)).await;
        assert!(
            !observation.screen.contains("count:"),
            "the script answered a nudge:\n{}",
            observation.screen
        );
        loop {
            match signals.try_recv() {
                Ok(signal) => assert!(!matches!(signal, Signal::AgentStateChanged { new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))), .. } if preview.starts_with("count:"))),
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(error) => panic!("signal proof lost: {error}"),
            }
        }
    }).catch_unwind().await;
    gate.release();
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// The nudge names only the CLI's marked shells by PID, backs off
/// (quiet → `second` → `repeat`) within an episode, and starts a new episode
/// once no background shell is alive.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn background_nudge_lists_shell_pids_and_backs_off_until_shells_end() {
    const SECOND: Duration = Duration::from_secs(6);
    const REPEAT: Duration = Duration::from_secs(60);
    let first = ReleaseGate::new();
    let second = ReleaseGate::new();
    let (_id, mut signals, status, mut fixture) = spawn_supervisor_owned(
        adapter_with(backoff_script(&first, &second), Some(MARKER)),
        "bg-shell-nudge-backoff",
        StallPolicy {
            background_nudge_second: SECOND,
            background_nudge_repeat: REPEAT,
            ..nudge_stall()
        },
    )
    .await;
    let result = std::panic::AssertUnwindSafe(async {
        let cli = status.borrow().pid.expect("CLI pid");
        let shell = single_marked_child(cli, None).await;

        let (t1, receipt) =
            next_pids_receipt(&mut signals, Instant::now() + Duration::from_secs(20))
                .await
                .expect("first nudge after the quiet window");
        assert!(
            receipt.contains(&format!(": {shell}.")),
            "receipt: {receipt}"
        );
        assert!(
            !receipt.contains("snapshot") && !receipt.contains("read -r"),
            "no command lines: {receipt}"
        );

        let (t2, _) = next_pids_receipt(&mut signals, t1 + SECOND + Duration::from_secs(10))
            .await
            .expect("second nudge after the `second` gap");
        assert!(
            t2.duration_since(t1) >= SECOND - Duration::from_millis(500),
            "second nudge after {:?}, before the {SECOND:?} gap",
            t2.duration_since(t1)
        );

        first.release();
        let next_shell = single_marked_child(cli, Some(shell)).await;
        let (_, receipt) = next_pids_receipt(&mut signals, t2 + REPEAT - Duration::from_secs(20))
            .await
            .expect("a new episode is nudged after the quiet window, not the repeat gap");
        assert!(
            receipt.contains(&format!(": {next_shell}.")),
            "receipt: {receipt}"
        );
        assert!(!receipt.contains(&shell.to_string()), "receipt: {receipt}");
    })
    .catch_unwind()
    .await;
    second.release();
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// The footer-admitted nudge the quota tests below withhold; without a cap on
/// screen it goes out.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn background_tasks_footer_gets_the_nudge() {
    let (_id, mut signals, _status, mut fixture) = spawn_supervisor_owned(
        quota_adapter(quota_nudge_script(false, false)),
        "bg-footer-nudge",
        nudge_stall(),
    )
    .await;
    let result = std::panic::AssertUnwindSafe(async {
        assert!(nudge_received(&mut signals, Instant::now() + Duration::from_secs(20)).await);
    })
    .catch_unwind()
    .await;
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// A CLI parked on a quota cap is never nudged. Each nudge starts a turn, the
/// turn re-hits the cap, and the cap is reported again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quota_parked_agent_gets_no_background_nudge() {
    let (_id, mut signals, status, mut fixture) = spawn_supervisor_owned(
        quota_adapter(quota_nudge_script(true, false)),
        "bg-quota-parked",
        nudge_stall(),
    )
    .await;
    let result = std::panic::AssertUnwindSafe(async {
        let observation = observe(&fixture.tx, |s| s.nudge_decision == Some(false)).await;
        // The cap outranks a preview, so the screen is the receipt that holds.
        assert!(
            !observation.screen.contains("count:"),
            "a quota-parked agent was nudged:\n{}",
            observation.screen
        );
        assert!(
            matches!(
                &status.borrow().state,
                AgentState::Errored(AgentError { kind: AgentErrorKind::QuotaExceeded(Some(reset)), .. })
                    if *reset == quota_reset()
            ),
            "the cap is published: {:?}",
            status.borrow().state
        );
        loop {
            match signals.try_recv() {
                Ok(signal) => assert!(
                    !matches!(signal, Signal::AgentStateChanged { new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))), .. } if preview.starts_with("count:")),
                    "a quota-parked agent was nudged"
                ),
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(error) => panic!("signal proof lost: {error}"),
            }
        }
    })
    .catch_unwind()
    .await;
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// The first nudge is answered with the cap, and no later nudge follows once the backoff is due again — through
/// neither the tick's admission nor the shell probe's send.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_nudge_answered_with_the_cap_is_not_repeated() {
    const SECOND: Duration = Duration::from_secs(4);
    let (_id, mut signals, _status, mut fixture) = spawn_supervisor_owned(
        quota_adapter(quota_nudge_script(false, true)),
        "bg-quota-answer",
        StallPolicy {
            background_nudge_second: SECOND,
            background_nudge_repeat: SECOND,
            ..nudge_stall()
        },
    )
    .await;
    let result = std::panic::AssertUnwindSafe(async {
        // The nudge's turn re-hits the cap in the same read that answers it,
        // and the cap outranks the `count:` preview: the screen is the receipt.
        observe(&fixture.tx, |s| s.screen.contains("count: 1")).await;
        let first = Instant::now();
        // The backoff is due again, and the gate refuses.
        let observation = observe(&fixture.tx, |s| {
            first.elapsed() >= SECOND + NUDGE_QUIET && s.nudge_decision == Some(false)
        })
        .await;
        assert!(
            observation.screen.contains("to manage"),
            "the footer still admits the nudge but for the cap"
        );
        assert!(
            !observation.screen.contains("count: 2"),
            "a second nudge reached the capped CLI:\n{}",
            observation.screen
        );
        loop {
            match signals.try_recv() {
                Ok(Signal::AgentStateChanged {
                    new_state: AgentState::Working(Some(WorkingActivity::Responding(preview))),
                    ..
                }) if preview.starts_with("count:") => {
                    panic!("a second nudge reached the capped CLI: {preview}")
                }
                Ok(_) => {}
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(error) => panic!("signal proof lost: {error}"),
            }
        }
    })
    .catch_unwind()
    .await;
    fixture.finish().await;
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}
