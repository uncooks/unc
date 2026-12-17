//! Integration tests for delivery-attempt correlation and the turn-epoch
//! bookkeeping that hangs off the same boundary stream.
//!
//! Drives the real PTY `run_supervisor` against a scripted bash mock CLI, with
//! a fully test-controlled `SessionTailer` double (`InjectableTailer`) that
//! lets a test inject `TailerEntry::TurnBoundary`/`AgentMessage` entries and
//! native-wait `WaitDecision`s at exactly the moments it wants, without
//! needing a real Claude JSONL file. `claude_jsonl.rs`'s own unit tests cover
//! the *production* boundary-detection logic (edge-triggered push at the four
//! sites); these tests cover what `agent_supervisor.rs` does once boundaries
//! arrive — the push/pop/force-emit/reap machinery — which is adapter-generic.

#[path = "support/completion.rs"]
mod completion;
use completion::{checkpoint, observe};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{broadcast, mpsc, watch};

use unc_runtime::adapter::wait_observer::WaitDecision;
use unc_runtime::adapter::{
    Adapter, AdapterCapabilities, ComposerGeometry, ComposerState, InterruptMethod, PromptPattern,
    ScreenParser, SessionTailer, StopMethod, TailerEntry, TurnBoundary,
};
use unc_runtime::engine::agent_supervisor::{run_supervisor, InterruptResult, SupervisorMsg};
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::PtySession;
use unc_runtime::types::{
    AgentId, AgentRecord, AgentState, DeliveryDisposition, McpConfig, Result as RuntimeResult,
    Signal, SpawnConfig, WorkingActivity,
};

/// Bash mock CLI: prints an idle prompt, then for every stdin line echoes it
/// back as `working: <line>` (a response block, matching the pattern used
/// throughout `tests/mock_*.rs`) before returning to idle. Good enough to
/// drive the real screen detector through Working/Idle transitions; the
/// tailer-derived signals (turn boundaries, forced ids) are injected directly
/// by the test rather than produced by this script.
const SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
  printf 'ready> \n'
done
"#;

/// Same idle/echo shape, but never returns to the idle prompt on its own —
/// stays on-screen "working" indefinitely once triggered. Used by tests that
/// need a stable Working window to inject `TurnBoundary`s into without racing
/// the mock's own auto-recovery back to idle.
const STICKY_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'ready> \n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
done
"#;

const LATE_COMPOSER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf '❯ replayed assignment\n'
while [[ ! -f release ]]; do sleep 0.02; done
printf 'ready> '
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf '\nworking: %s\nready> ' "$line"
done
"#;

/// A resumed CLI still repainting its transcript: it never shows the idle
/// prompt, so the supervisor stays in resume warm-up for the whole test. Every
/// stdin line is echoed as a response block, which the warm-up must keep off
/// the wire as replayed screen content.
const WARM_UP_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'restoring conversation\n'
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf 'working: %s\n' "$line"
done
"#;

const SILENT_SUBMITTED_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'ready> '
IFS= read -r line
printf '\033[2J\033[Hworking: %s\nready> ' "$line"
while IFS= read -r _park; do :; done
"#;

const CLEAR_STRANDED_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
printf 'ready> '
payload=''
while [[ ${#payload} -lt 8 ]]; do
  IFS= read -r -n 1 c
  payload+="$c"
done
printf '\033[2J\033[Hready> vanishes'
while true; do
  IFS= read -r -n 1 c
  if [[ "$c" == $'\025' ]]; then
    printf '\033[2J\033[Hready> '
    while IFS= read -r _park; do :; done
  else
    printf '\033[2J\033[Hready> vanishes'
  fi
done
"#;

const FOREIGN_COMPOSER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
printf 'ready> '
payload=''
while [[ ${#payload} -lt 5 ]]; do
  IFS= read -r -n 1 c
  payload+="$c"
done
printf '\033[2J\033[Hready> manual-draft'
while IFS= read -r _park; do :; done
"#;

/// A message taller than Claude's composer viewport. The composer scrolls to
/// keep the cursor visible, so only `SCROLLED_TAIL` is ever on screen — which
/// is what the three scripts below paint.
const SCROLLED_DELIVERY: &str =
    "preamble scrolled out of the composer viewport and then the visible tail of the delivery text";
const SCROLLED_TAIL: &str = "and then the visible tail of the delivery text";

/// Paints only the visible tail of whatever was written, from the first
/// character on, and submits on Enter.
const CLIPPED_COMPOSER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
tail='and then the visible tail of the delivery text'
printf 'ready> '
submitted=0
while true; do
  IFS= read -r -n 1 c || true
  if [[ -z "$c" ]]; then
    if [[ $submitted -eq 0 ]]; then
      submitted=1
      printf '\033[2J\033[Hworking: clipped\nready> '
    fi
  elif [[ $submitted -eq 0 ]]; then
    printf '\033[2J\033[Hready> %s' "$tail"
  fi
done
"#;

/// An intermediate composer frame stays unchanged until the fixture releases
/// its next repaint. The test observes repeated samples before release.
const SLOW_PAINT_COMPOSER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
tail='and then the visible tail of the delivery text'
printf 'ready> '
phase=0
while true; do
  IFS= read -r -n 1 c || true
  if [[ -z "$c" ]]; then
    if [[ $phase -eq 1 ]]; then
      phase=2
      printf '\033[2J\033[Hworking: slow-paint\nready> '
    fi
    continue
  fi
  if [[ $phase -eq 0 ]]; then
    printf '\033[2J\033[Hready> a frame that belongs to nobody'
    while [[ ! -f release ]]; do sleep 0.02; done
    phase=1
    printf '\033[2J\033[Hready> %s' "$tail"
  fi
done
"#;

/// Holds an unrecognisable composer until the test observes the unconfirmed
/// verdict and releases the clipped tail. Then it echoes a second delivery.
const LATE_CLIPPED_COMPOSER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
tail='and then the visible tail of the delivery text'
printf 'ready> '
phase=0
while true; do
  IFS= read -r -n 1 c || true
  if [[ -z "$c" ]]; then
    if [[ $phase -eq 1 ]]; then
      phase=2
      printf '\033[2J\033[Hworking: late-clipped\nready> '
    elif [[ $phase -eq 3 ]]; then
      phase=4
      printf '\033[2J\033[Hworking: follower\nready> '
    fi
    continue
  fi
  case $phase in
    0)
      printf '\033[2J\033[Hready> a draft nobody wrote'
      while [[ ! -f release ]]; do sleep 0.02; done
      phase=1
      printf '\033[2J\033[Hready> %s' "$tail"
      ;;
    2)
      phase=3
      printf '\033[2J\033[Hready> follower delivery text'
      ;;
    *) ;;
  esac
done
"#;

/// Records every byte after the five-byte delivery; explicit test controls can
/// paint owned text, while human replacement and clearing remain observable.
const GUARDED_COMPOSER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo
printf 'ready> '
IFS= read -r -N 5 payload
printf '%s' "$payload" > written
printf '\033[2J\033[Hready> pending repaint'
while true; do
  if [[ -f paint_owned ]]; then
    rm paint_owned
    printf '\033[2J\033[Hready> owned'
  fi
  # A timed read can assign a byte before reporting timeout when descheduled.
  c=''
  if IFS= read -r -t 0.05 -N 1 c || [[ -n "$c" ]]; then
    printf '%s' "$c" >> keys
    if [[ "$c" == d ]]; then
      printf '\033[2J\033[Hready> human replacement'
    elif [[ "$c" == $'\025' || "$c" == $'\r' || "$c" == $'\n' ]]; then
      printf '\033[2J\033[Hready> '
    fi
  fi
done
"#;

/// Continuous terminal controls leave the composer empty but refresh the
/// inactivity clock. Confirmation expiry must not depend on that clock.
const EMPTY_CHATTER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo
printf 'ready> '
IFS= read -r -N 5 payload
printf '%s' "$payload" > written
while true; do
  printf '\033[?25h'
  if IFS= read -r -t 0.05 -N 1 c; then printf '%s' "$c" >> keys; fi
done
"#;

const HEARTBEAT_RESUBMIT_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
printf 'ready> '
payload=''
while [[ ${#payload} -lt 8 ]]; do
  IFS= read -r -n 1 c
  payload+="$c"
done
printf '\033[2J\033[Hready> stranded'
armed=0
while true; do
  IFS= read -r -n 1 c
  if [[ "$c" == $'\025' ]]; then
    armed=1
    printf '\033[2J\033[Hready> stranded'
  elif [[ $armed -eq 1 ]]; then
    printf '\033[2J\033[Hworking: stranded\nready> '
    while IFS= read -r _park; do :; done
  else
    printf '\033[2J\033[Hready> stranded'
  fi
done
"#;

const FINAL_ENTER_SUBMITS_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
printf 'ready> '
payload=''
while [[ ${#payload} -lt 8 ]]; do
  IFS= read -r -n 1 c
  payload+="$c"
done
printf '\033[2J\033[Hready> last-one'
enters=0
submitted=0
while true; do
  IFS= read -r -n 1 c
  if [[ "$c" == $'\025' ]]; then
    printf '\033[2J\033[Hready> '
    while IFS= read -r _park; do :; done
  elif [[ $submitted -eq 0 ]]; then
    ((enters+=1))
    if [[ $enters -eq 25 ]]; then
      submitted=1
      printf '\033[2J\033[Hworking: last-one\nready> '
    else
      printf '\033[2J\033[Hready> last-one'
    fi
  fi
done
"#;

/// A composer that answers its first Enter with a provider error and an empty
/// prompt within one paint, the way Claude answers a signed-out prompt with
/// `Not logged in` before any request.
const ANSWERS_ENTER_WITH_ERROR_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
printf 'ready> '
payload=''
while [[ ${#payload} -lt 8 ]]; do
  IFS= read -r -n 1 c
  payload+="$c"
done
printf '\033[2J\033[Hready> %s' "$payload"
IFS= read -r -n 1 _enter || true
printf '\033[2J\033[Hprovider-error: not logged in\nready> '
while IFS= read -r _park; do :; done
"#;

/// A raw-mode composer: typed bytes paint `ready> <draft>`, Enter submits the
/// draft (appending it to `lines`) and ESC discards it. Every submission is
/// recorded, so a test can read exactly what reached the CLI and in what order.
/// Ctrl-R paints a `status:` row under the prompt: a repaint that leaves the
/// content area alone.
const REPLAY_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo -icanon min 1 time 0
printf 'ready> '
buf=''
while true; do
  c=''
  IFS= read -r -n 1 c || true
  if [[ -z "$c" ]]; then
    [[ -z "$buf" ]] && continue
    printf '%s\n' "$buf" >> lines
    printf '\033[2J\033[Hworking: %s\nready> ' "$buf"
    buf=''
  elif [[ "$c" == $'\033' || "$c" == $'\025' ]]; then
    buf=''
    printf '\033[2J\033[Hready> '
  elif [[ "$c" == $'\022' ]]; then
    printf '\nstatus: repaint'
  else
    buf+="$c"
    printf '\033[2J\033[Hready> %s' "$buf"
  fi
done
"#;

/// Settles at the idle prompt, then paints a `status:` row and works forever
/// without printing anything else. The content area is frozen from the first
/// frame on, so `StateDetector` latches `Idle` and never leaves it, while the
/// live screen reading goes back to not-idle the moment the status row lands.
const FROZEN_STATUS_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo || true
printf '\033[2J\033[Hready> '
while [[ ! -f release ]]; do sleep 0.02; done
printf '\nstatus: running a long tool call'
while IFS= read -r _park; do :; done
"#;

/// Settles at the idle prompt and never moves again — a screen that really has
/// been continuously idle, which is what the force-idle backstop exists for.
const ALWAYS_IDLE_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty -echo || true
printf '\033[2J\033[Hready> '
while IFS= read -r _park; do :; done
"#;

/// The composer line takes typed text, so a human's keystrokes render as
/// `ready> <text>` and Enter submits what the screen shows.
const INLINE_COMPOSER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'ready> '
while IFS= read -r line || true; do
  [[ -z "${line:-}" ]] && continue
  printf '\nworking: %s\nready> ' "$line"
done
"#;

const NO_COMPOSER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
printf 'booting\n'
while IFS= read -r _park; do :; done
"#;

/// A screen that stays at `ready> ` and can also carry a `status:` row.
///
/// The `status:` row models the difference between the two screen readers:
/// `is_idle` and `extract_content` do not scan the same part of the screen. In
/// Claude's parser the spinner sits below the content cut, so it can appear and
/// disappear without changing the content area at all — which means it never
/// refreshes `StateDetector`'s idle clock, and the detector's `Idle` state
/// outlives the reading that produced it. `status:` behaves the same way here.
struct TestScreenParser {
    samples: Arc<Mutex<Vec<String>>>,
}

impl ScreenParser for TestScreenParser {
    fn extract_content(&self, screen: &str) -> String {
        screen
            .lines()
            .filter(|l| !l.trim_start().starts_with("status:"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn is_idle(&self, content: &str) -> bool {
        // `on_tick` hands this the whole sanitized screen, `status:` row and
        // all — exactly how the Claude parser sees a spinner that
        // `extract_content` has already cut away.
        if content.lines().any(|l| l.trim().starts_with("status:")) {
            return false;
        }
        content.lines().any(|l| l.trim().starts_with("ready>"))
    }

    fn classify_error(&self, line: &str) -> Option<unc_runtime::types::AgentError> {
        let message = line.trim().strip_prefix("provider-error: ")?;
        Some(unc_runtime::types::AgentError {
            kind: unc_runtime::types::AgentErrorKind::AuthFailure,
            provider_code: None,
            message: Some(message.to_string()),
        })
    }

    fn extract_responses(&self, content: &str) -> Vec<String> {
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

    fn composer_state(&self, screen: &vt100::Screen) -> ComposerState {
        let content = screen.contents();
        self.samples.lock().unwrap().push(content.clone());
        let Some(line) = content
            .lines()
            .rev()
            .find_map(|line| line.trim_start().strip_prefix("ready>"))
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
}

/// Holds a poll open: the tailer signals it reached the poll, then waits for release.
type PollGate = (
    tokio::sync::oneshot::Sender<()>,
    std::sync::mpsc::Receiver<()>,
);

/// Fully test-controlled `SessionTailer`. `poll()`/`flush()` drain whatever
/// the test pushed into `entries`; `take_wait_decisions()` drains `waits`.
#[derive(Clone, Default)]
struct InjectableTailer {
    entries: Arc<Mutex<VecDeque<TailerEntry>>>,
    waits: Arc<Mutex<Vec<WaitDecision>>>,
    turn_in_progress: Arc<AtomicBool>,
    samples: Arc<Mutex<Vec<String>>>,
    poll_gate: Arc<Mutex<Option<PollGate>>>,
}

impl InjectableTailer {
    fn hold_poll(
        &self,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        std::sync::mpsc::Sender<()>,
    ) {
        let (entered, entry) = tokio::sync::oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel();
        *self.poll_gate.lock().unwrap() = Some((entered, gate));
        (entry, release)
    }
    async fn sampled(&self, text: &str, count: usize) {
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if self
                    .samples
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|s| s.contains(text))
                    .count()
                    >= count
                {
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("composer sample never observed");
    }

    fn push_start(&self) {
        self.entries
            .lock()
            .unwrap()
            .push_back(TailerEntry::TurnBoundary(TurnBoundary::Start));
    }
    /// The production shape for a turn a prompt opened: `ClaudeJsonlTailer`
    /// names the prompt immediately before the boundary it opened, off the same
    /// user line. A bare `push_start` is the other real shape — a turn resumed
    /// by a `tool_result`, which nobody submitted.
    fn push_start_of(&self, prompt: &str) {
        let mut entries = self.entries.lock().unwrap();
        entries.push_back(TailerEntry::TurnStartPrompt {
            text: prompt.to_string(),
        });
        entries.push_back(TailerEntry::TurnBoundary(TurnBoundary::Start));
    }
    fn push_end(&self) {
        self.entries
            .lock()
            .unwrap()
            .push_back(TailerEntry::TurnBoundary(TurnBoundary::End));
    }
    fn push_message(&self, text: &str) {
        self.entries
            .lock()
            .unwrap()
            .push_back(TailerEntry::AgentMessage {
                text: text.to_string(),
            });
    }
    /// Drive `turn_in_progress` the way the real tailer would: the session log
    /// says a turn is running even when the screen has gone quiet.
    fn set_turn_in_progress(&self, value: bool) {
        self.turn_in_progress.store(value, Ordering::SeqCst);
    }
    /// The mid-turn absorption shape: the CLI took queued text into the turn
    /// already running, so there is no boundary to push alongside it.
    fn push_queued_consumed(&self, text: &str) {
        self.entries
            .lock()
            .unwrap()
            .push_back(TailerEntry::QueuedInputConsumed {
                text: text.to_string(),
            });
    }
    fn push_wait(&self, decision: WaitDecision) {
        self.waits.lock().unwrap().push(decision);
    }
}

impl SessionTailer for InjectableTailer {
    fn poll(&mut self) -> Vec<TailerEntry> {
        let gate = self.poll_gate.lock().unwrap().take();
        if let Some((entered, gate)) = gate {
            let _ = entered.send(());
            let _ = gate.recv();
        }
        self.entries.lock().unwrap().drain(..).collect()
    }
    fn flush(&mut self) -> Vec<TailerEntry> {
        self.entries.lock().unwrap().drain(..).collect()
    }
    fn take_wait_decisions(&mut self) -> Vec<WaitDecision> {
        std::mem::take(&mut *self.waits.lock().unwrap())
    }
    fn turn_in_progress(&self) -> bool {
        self.turn_in_progress.load(Ordering::SeqCst)
    }
    fn reset_turn_state(&mut self) {
        self.turn_in_progress.store(false, Ordering::SeqCst);
    }
}

struct TestAdapter {
    tailer: InjectableTailer,
    interrupt_method: InterruptMethod,
    resubmit_after_interrupt: bool,
    sticky: bool,
    script: Option<String>,
    confirm_enter: bool,
}

#[async_trait]
impl Adapter for TestAdapter {
    fn name(&self) -> &str {
        "delivery-correlation-test"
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
        let script =
            self.script
                .as_deref()
                .unwrap_or(if self.sticky { STICKY_SCRIPT } else { SCRIPT });
        (
            "/bin/bash".to_string(),
            vec!["-c".to_string(), script.to_string()],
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

    fn format_unsubmitted_input(&self, text: &str) -> String {
        text.to_string()
    }

    fn needs_enter_confirmation(&self) -> bool {
        self.confirm_enter
    }

    fn compact_input(&self) -> Option<&'static str> {
        Some("/compact")
    }

    fn clear_prompt_sequence(&self) -> Option<&'static [u8]> {
        Some(&[0x15])
    }

    fn interrupt_method(&self) -> InterruptMethod {
        self.interrupt_method
    }

    fn resubmit_input_after_interrupt(&self) -> bool {
        self.resubmit_after_interrupt
    }

    fn stop_method(&self) -> StopMethod {
        StopMethod::Signal(nix::sys::signal::Signal::SIGTERM)
    }

    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(TestScreenParser {
            samples: self.tailer.samples.clone(),
        })
    }

    fn create_session_tailer(
        &self,
        _working_dir: &std::path::Path,
        _resume_session_id: Option<&str>,
    ) -> Option<Box<dyn SessionTailer>> {
        Some(Box::new(self.tailer.clone()))
    }
}

/// Spawn `run_supervisor` against `TestAdapter`, returning the tailer handle
/// (for injecting boundaries/waits), a command sender (for driving
/// `SupervisorMsg` directly — these are runtime-internal tests, below the
/// `Command`/`RuntimeEngine` layer), the signal receiver, and the live
/// `AgentRecord` watch (for reading `pending_delivery_ids`/dispositions).
async fn spawn_test_supervisor(
    label: &str,
    interrupt_method: InterruptMethod,
    resubmit_after_interrupt: bool,
    sticky: bool,
) -> (
    InjectableTailer,
    mpsc::UnboundedSender<SupervisorMsg>,
    broadcast::Receiver<Signal>,
    watch::Receiver<AgentRecord>,
    std::path::PathBuf,
) {
    spawn_custom_supervisor(
        label,
        interrupt_method,
        resubmit_after_interrupt,
        sticky,
        None,
        false,
        Duration::from_secs(3600),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn spawn_custom_supervisor(
    label: &str,
    interrupt_method: InterruptMethod,
    resubmit_after_interrupt: bool,
    sticky: bool,
    script: Option<&str>,
    confirm_enter: bool,
    heartbeat: Duration,
) -> (
    InjectableTailer,
    mpsc::UnboundedSender<SupervisorMsg>,
    broadcast::Receiver<Signal>,
    watch::Receiver<AgentRecord>,
    std::path::PathBuf,
) {
    spawn_supervisor_with(
        label,
        interrupt_method,
        resubmit_after_interrupt,
        sticky,
        script,
        confirm_enter,
        heartbeat,
        None,
    )
    .await
}

/// A supervisor resuming `session_id`, so it starts in resume warm-up, which
/// lasts until the detector first reads `Idle`.
async fn spawn_resumed_supervisor(
    label: &str,
    script: &'static str,
    session_id: &str,
) -> (
    InjectableTailer,
    mpsc::UnboundedSender<SupervisorMsg>,
    broadcast::Receiver<Signal>,
    watch::Receiver<AgentRecord>,
    std::path::PathBuf,
) {
    spawn_supervisor_with(
        label,
        InterruptMethod::PtyInterrupt,
        false,
        false,
        Some(script),
        false,
        Duration::from_secs(3600),
        Some(session_id.to_string()),
    )
    .await
}

/// The spawn incarnation every harness supervisor runs under, so a
/// `CancelQueuedInput` can name it.
const HARNESS_INCARNATION: uuid::Uuid = uuid::Uuid::nil();

#[allow(clippy::too_many_arguments)]
async fn spawn_supervisor_with(
    label: &str,
    interrupt_method: InterruptMethod,
    resubmit_after_interrupt: bool,
    sticky: bool,
    script: Option<&str>,
    confirm_enter: bool,
    heartbeat: Duration,
    resume_session_id: Option<String>,
) -> (
    InjectableTailer,
    mpsc::UnboundedSender<SupervisorMsg>,
    broadcast::Receiver<Signal>,
    watch::Receiver<AgentRecord>,
    std::path::PathBuf,
) {
    let engine = RuntimeEngine::new();
    let signal_rx = engine.subscribe_signals();
    let signal_tx = engine.signal_sender();
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();

    let agent_id = AgentId::new(label);
    let tailer = InjectableTailer::default();

    let dir = tempfile::tempdir().unwrap();
    let adapter: Arc<dyn Adapter> = Arc::new(TestAdapter {
        tailer: tailer.clone(),
        interrupt_method,
        resubmit_after_interrupt,
        sticky,
        script: script.map(str::to_owned),
        confirm_enter,
    });
    let spawn_cfg = SpawnConfig {
        working_dir: dir.path().to_path_buf(),
        inactivity_idle_secs: heartbeat.as_secs(),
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
        spawn_incarnation_id: Some(HARNESS_INCARNATION),
        turn_epoch: None,
        last_turn_epoch: 0,
        pending_delivery_ids: Vec::new(),
        delivery_dispositions: Vec::new(),
        adapter: "delivery-correlation-test".to_string(),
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
    let wd = dir.path().to_path_buf();
    let pid = session.child.id().unwrap();
    let task = tokio::spawn(run_supervisor(
        agent_id,
        None,
        Some(HARNESS_INCARNATION),
        adapter,
        session,
        output_rx,
        cmd_rx,
        signal_tx,
        status_tx,
        heartbeat,
        unc_runtime::engine::agent_supervisor::StallPolicy::default(),
        None,
        false,
        None,
        None,
        None,
        wd,
        resume_session_id,
        None,
        proxy_claim,
        unc_runtime::docker::DockerClaim::none(),
        tokio::sync::mpsc::unbounded_channel().1,
        std::sync::Arc::new(unc_runtime::engine::agent_supervisor::LiveSessionFacts::default()),
    ));

    drop(scratch);
    let path = dir.path().to_path_buf();
    completion::own(completion::Fixture {
        dir,
        tx: cmd_tx.clone(),
        task,
        pid,
    });
    observe(&cmd_tx, |s| !s.screen.trim().is_empty()).await;
    (tailer, cmd_tx, signal_rx, status_rx, path)
}

async fn no_matching_signal(
    tx: &mpsc::UnboundedSender<SupervisorMsg>,
    sig: &mut broadcast::Receiver<Signal>,
    forbidden: impl Fn(&Signal) -> bool,
) {
    checkpoint(tx).await;
    loop {
        match sig.try_recv() {
            Ok(signal) => assert!(!forbidden(&signal), "unexpected signal: {signal:?}"),
            Err(broadcast::error::TryRecvError::Empty) => break,
            Err(error) => panic!("signal proof lost: {error}"),
        }
    }
}
fn release(path: &std::path::Path) {
    std::fs::write(path.join("release"), b"release").unwrap();
}

/// Drain `sig` until `pred` matches an `AgentStateChanged`, or the deadline
/// elapses. Returns the matched `(new_state debug string, started_delivery_id)`.
async fn next_state_change(
    sig: &mut broadcast::Receiver<Signal>,
    deadline: Duration,
) -> Option<(String, Option<String>)> {
    let end = tokio::time::Instant::now() + deadline;
    loop {
        let remaining = end.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match tokio::time::timeout(remaining, sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state,
                started_delivery_id,
                ..
            })) => return Some((format!("{new_state:?}"), started_delivery_id)),
            Ok(Ok(_)) => continue,
            // A lagged receiver has skipped some signals, not run dry —
            // keep waiting for the next one rather than bailing out.
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return None,
        }
    }
}

/// Drain everything currently buffered on `sig` (non-blocking) so a
/// subsequent `next_state_change` observes only signals produced AFTER this
/// call — needed because `broadcast::Receiver` buffers from subscription
/// time, and every supervisor spawn/priming send produces its own natural
/// (untagged/None) transitions the test must not mistake for the one under
/// test.
///
/// Wait for the detector's first genuine debounced `Idle`, roughly 4s
/// (`DEFAULT_IDLE` plus `idle_debounce`). `note_input_sent()` only flips the
/// detector to
/// `Working` when it was PREVIOUSLY `Idle` — sending input before that first
/// debounce completes (detector still `Starting`) is a silent no-op for the
/// state transition, even though `InputSent`/the delivery-queue push still
/// happen normally. Tests that need a real, observable Working transition
/// (not just a forced tagged-id emit, which works from any prior state) must
/// wait for this first.
async fn wait_for_idle(sig: &mut broadcast::Receiver<Signal>, deadline: Duration) {
    let end = tokio::time::Instant::now() + deadline;
    loop {
        let remaining = end.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for the first debounced Idle"
        );
        match tokio::time::timeout(remaining, sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => return,
            Ok(Err(broadcast::error::RecvError::Lagged(_))) | Ok(Ok(_)) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) => {
                panic!("signal channel closed while waiting for the first debounced Idle")
            }
            Err(_) => panic!("timed out waiting for the first debounced Idle"),
        }
    }
}

fn drain_pending(sig: &mut broadcast::Receiver<Signal>) {
    while sig.try_recv().is_ok() {}
}

async fn next_dropped(
    sig: &mut broadcast::Receiver<Signal>,
    deadline: Duration,
) -> Option<Vec<String>> {
    let end = tokio::time::Instant::now() + deadline;
    loop {
        let remaining = end.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match tokio::time::timeout(remaining, sig.recv()).await {
            Ok(Ok(Signal::InputDeliveryDropped {
                delivery_attempt_ids,
                ..
            })) => return Some(delivery_attempt_ids),
            Ok(Ok(_)) => continue,
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return None,
        }
    }
}

async fn next_input_sent(
    sig: &mut broadcast::Receiver<Signal>,
    deadline: Duration,
) -> Option<String> {
    let end = tokio::time::Instant::now() + deadline;
    loop {
        let remaining = end.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match tokio::time::timeout(remaining, sig.recv()).await {
            Ok(Ok(Signal::InputSent { text, .. })) => return Some(text),
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return None,
        }
    }
}

/// Composer confirmation is submission, not intake: the prompt can wait in the
/// CLI's native queue, so its `InputSent` stays owed. Waits for the script's
/// `working:` echo of `marker`, and proves no receipt went out with it.
async fn submitted_without_receipt(
    tx: &mpsc::UnboundedSender<SupervisorMsg>,
    sig: &mut broadcast::Receiver<Signal>,
    marker: &str,
) {
    let echo = format!("working: {marker}");
    observe(tx, |s| s.screen.contains(&echo)).await;
    no_matching_signal(tx, sig, |s| matches!(s, Signal::InputSent { .. })).await;
}

/// A turn taking the prompt in is what reports it, once.
async fn taken_in_with_receipt(
    tailer: &InjectableTailer,
    sig: &mut broadcast::Receiver<Signal>,
    text: &str,
) {
    tailer.push_start_of(text);
    assert_eq!(
        next_input_sent(sig, Duration::from_secs(3)).await,
        Some(text.to_string())
    );
}

async fn next_heartbeat(sig: &mut broadcast::Receiver<Signal>, deadline: Duration) -> bool {
    let end = tokio::time::Instant::now() + deadline;
    loop {
        let remaining = end.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return false;
        }
        match tokio::time::timeout(remaining, sig.recv()).await {
            Ok(Ok(Signal::AgentInactivityObserved { .. })) => return true,
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return false,
        }
    }
}

async fn next_unconfirmed_error(sig: &mut broadcast::Receiver<Signal>, deadline: Duration) -> bool {
    let end = tokio::time::Instant::now() + deadline;
    loop {
        let remaining = end.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return false;
        }
        match tokio::time::timeout(remaining, sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state:
                    AgentState::Errored(unc_runtime::types::AgentError {
                        provider_code: Some(code),
                        ..
                    }),
                ..
            })) if code == "input_delivery_unconfirmed" => return true,
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return false,
        }
    }
}

/// Whichever of `Idle` or `InputDeliveryDropped` arrives first, or `None` if
/// the window closes with neither.
async fn next_idle_or_dropped(
    sig: &mut broadcast::Receiver<Signal>,
    deadline: Duration,
) -> Option<String> {
    let end = tokio::time::Instant::now() + deadline;
    loop {
        let remaining = end.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match tokio::time::timeout(remaining, sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => return Some("idle".to_string()),
            Ok(Ok(Signal::InputDeliveryDropped {
                delivery_attempt_ids,
                ..
            })) => return Some(format!("dropped {delivery_attempt_ids:?}")),
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return None,
        }
    }
}

/// The backstop window is `heartbeat_idle.max(30s)`, so both backstop tests
/// below spend real wall-clock time. The floor is deliberate — it is what stops
/// a degenerate `heartbeat_idle` causing a spurious mid-turn
/// idle — so there is no way to make these fast without weakening the thing
/// under test.
const BACKSTOP_WINDOW: Duration = Duration::from_secs(30);

/// In a recorded session, one `Bash` call ran for five minutes and printed
/// nothing. The content area froze, `StateDetector` latched `Idle` on a single
/// idle-looking frame, and the spinner repainting five seconds later took the
/// live reading back to not-idle without ever moving the state. Two minutes on,
/// the backstop read that stale state, declared a hung turn, reported `Idle` for
/// a working agent and wiped the tailer's correct turn flag — after which the
/// next `Idle` reaped a prompt that was sitting in Claude's native queue exactly
/// as intended, and the control plane parked the row as lost.
#[tokio::test]
async fn status_repaint_keeps_a_frozen_screen_out_of_the_backstop() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, _status, _dir) = spawn_custom_supervisor(
            "frozen-screen",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(FROZEN_STATUS_SCRIPT),
            false,
            Duration::from_secs(1),
        )
        .await;
        // The session log is right: a tool call really is running for the whole test.
        tailer.set_turn_in_progress(true);

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "worker report".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("report-1".into()),
            })
            .unwrap();

        // Past the backstop window with room to spare. Nothing may fire: the
        // detector's state says `Idle`, but the screen has not agreed since the
        // status row landed.
        observe(&cmd_tx, |s| s.detector_idle).await;
        release(&_dir);
        observe(&cmd_tx, |s| {
            s.screen.contains("status:") && s.backstop_window_elapsed
        })
        .await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                } | Signal::InputDeliveryDropped { .. }
            )
        })
        .await;

        // The tool call ends and the CLI takes the queued prompt — the shape that
        // actually happened at 19:14:20, four minutes after the row was condemned.
        drain_pending(&mut sig);
        tailer.push_queued_consumed("worker report");
        assert_eq!(
            next_state_change(&mut sig, Duration::from_secs(5)).await,
            Some(("Working(None)".to_string(), Some("report-1".to_string()))),
            "the delivery is still there to be attributed"
        );
    })
    .await;
}

/// The backstop still fires on a screen that genuinely has been idle the whole
/// window — but forcing `Idle` past a live turn flag proves nothing about that
/// turn, so it may not license a reap. The queued prompt has to survive until
/// the session log says something of its own, and then be attributed to the turn
/// that actually runs it.
#[tokio::test]
async fn forced_backstop_does_not_condemn_a_queued_prompt() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, _status, _dir) = spawn_custom_supervisor(
            "backstop-retention",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(ALWAYS_IDLE_SCRIPT),
            false,
            Duration::from_secs(1),
        )
        .await;
        tailer.set_turn_in_progress(true);

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "worker report".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("stranded-1".into()),
            })
            .unwrap();

        assert_eq!(
            next_idle_or_dropped(&mut sig, BACKSTOP_WINDOW + Duration::from_secs(12)).await,
            Some("idle".to_string()),
            "a continuously idle screen past the window is what the backstop is for"
        );

        // The 19:13:49 moment. A later prompt settles, the screen goes quiet, and a
        // debounced Idle fires with the turn flag reading false — because the
        // backstop wiped it, not because the log said so. Reaping here is what
        // condemned a prompt that was sitting in Claude's native queue.
        drain_pending(&mut sig);
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "later prompt".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("later-1".into()),
            })
            .unwrap();
        observe(&cmd_tx, |s| s.idle_decision_due).await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::InputDeliveryDropped { .. })
        })
        .await;

        // The hung turn finally ends and the CLI dequeues the stranded prompt as a
        // turn of its own. `ClaudeJsonlTailer` raises the boundary off the user
        // prompt line that also sets `main_turn_in_progress`, so the double has to
        // move both together or the test stops resembling production.
        drain_pending(&mut sig);
        tailer.set_turn_in_progress(true);
        tailer.push_start_of("worker report");
        let mut started = None;
        for _ in 0..6 {
            match next_state_change(&mut sig, Duration::from_secs(3)).await {
                Some((_, Some(id))) => {
                    started = Some(id);
                    break;
                }
                Some(_) => continue,
                None => break,
            }
        }
        assert_eq!(
            started,
            Some("stranded-1".to_string()),
            "the retained prompt is still there to claim the turn that runs it"
        );

        // That same boundary restored the flag's authority. The prompt behind it was
        // never claimed by anything, so the next proven Idle may finally report it.
        tailer.set_turn_in_progress(false);
        drain_pending(&mut sig);
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "third prompt".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("third-1".into()),
            })
            .unwrap();
        let dropped = next_dropped(&mut sig, Duration::from_secs(15))
            .await
            .expect("a proven Idle after the log spoke reaps what nothing ever claimed");
        assert!(
            dropped.contains(&"later-1".to_string()),
            "expected the unclaimed prompt to be reported, got {dropped:?}"
        );
    })
    .await;
}

/// The other half of the retention rule. Keeping an entry past a forced `Idle`
/// only helps if the entry still belongs to whoever wrote it: if the CLI really
/// did lose that prompt, the next turn — a `/compact`, someone typing into the
/// PTY, the next outbox row — must not inherit its id. Reporting it started
/// deletes the outbox row, and the message is gone for good; leaving it for the
/// reap costs one duplicate.
#[tokio::test]
async fn an_unrelated_turn_cannot_claim_a_retained_prompt() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, _status, _dir) = spawn_custom_supervisor(
            "backstop-attribution",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(ALWAYS_IDLE_SCRIPT),
            false,
            Duration::from_secs(1),
        )
        .await;
        tailer.set_turn_in_progress(true);

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "worker report".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("stranded-1".into()),
            })
            .unwrap();
        assert_eq!(
            next_idle_or_dropped(&mut sig, BACKSTOP_WINDOW + Duration::from_secs(12)).await,
            Some("idle".to_string()),
            "the backstop fires and the entry is retained"
        );

        // Somebody else's turn. Same shape as the retained prompt's own would be —
        // a prompt line that opens a turn — and a different prompt.
        drain_pending(&mut sig);
        tailer.set_turn_in_progress(true);
        tailer.push_start_of("/compact");
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    started_delivery_id: Some(_),
                    ..
                }
            )
        })
        .await;

        // And it is not silently stuck either: the log has vouched for the turn
        // state again, so the next proven Idle reports it and the control plane
        // sends it a second time. The write below is what walks the detector off
        // its sticky `Idle` and back, which is what arms the debounce.
        tailer.set_turn_in_progress(false);
        drain_pending(&mut sig);
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "next prompt".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("next-1".into()),
            })
            .unwrap();
        let dropped = next_dropped(&mut sig, Duration::from_secs(15))
            .await
            .expect("the entry nobody claimed is reported, not stranded");
        assert!(
            dropped.contains(&"stranded-1".to_string()),
            "expected the retained prompt to be reported, got {dropped:?}"
        );
    })
    .await;
}

#[tokio::test]
async fn assignment_waits_for_a_late_composer_before_submission() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "late-composer",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(LATE_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(30),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "assignment".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("late-d1".into()),
            })
            .unwrap();

        observe(&cmd_tx, |s| s.screen.contains("replayed assignment")).await;
        no_matching_signal(&cmd_tx, &mut sig, |s| matches!(s, Signal::InputSent { .. })).await;
        release(&_dir);
        submitted_without_receipt(&cmd_tx, &mut sig, "assignment").await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["late-d1"]);
        taken_in_with_receipt(&tailer, &mut sig, "assignment").await;
    })
    .await;
}

#[tokio::test]
async fn submitted_native_queue_delivery_survives_a_silent_heartbeat() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "silent-submitted",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(SILENT_SUBMITTED_SCRIPT),
            true,
            Duration::from_secs(1),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "queued-work".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("silent-d1".into()),
            })
            .unwrap();
        submitted_without_receipt(&cmd_tx, &mut sig, "queued-work").await;
        tailer.set_turn_in_progress(true);
        assert!(next_heartbeat(&mut sig, Duration::from_secs(3)).await);
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::InputDeliveryDropped { .. })
        })
        .await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["silent-d1"]);
        taken_in_with_receipt(&tailer, &mut sig, "queued-work").await;
    })
    .await;
}

#[tokio::test]
async fn exact_stranded_text_is_cleared_before_drop() {
    completion::scoped(async {
        let (_tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "clear-stranded",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(CLEAR_STRANDED_SCRIPT),
            true,
            Duration::from_secs(30),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "vanishes".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("clear-d1".into()),
            })
            .unwrap();
        assert_eq!(
            next_dropped(&mut sig, Duration::from_secs(8)).await,
            Some(vec!["clear-d1".to_string()])
        );
        no_matching_signal(&cmd_tx, &mut sig, |s| matches!(s, Signal::InputSent { .. })).await;
        assert!(status.borrow().pending_delivery_ids.is_empty());
        // The Enter the CLI ignored allocated the prompt's epoch; the proven
        // drop retires it, so no conditional interrupt can target it.
        assert_eq!(status.borrow().turn_epoch, None);
        assert_eq!(status.borrow().last_turn_epoch, 1);
    })
    .await;
}

#[tokio::test]
async fn final_confirmation_enter_can_submit_before_cleanup() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "final-enter",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(FINAL_ENTER_SUBMITS_SCRIPT),
            true,
            Duration::from_secs(30),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "last-one".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("final-enter-d1".into()),
            })
            .unwrap();

        submitted_without_receipt(&cmd_tx, &mut sig, "last-one").await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::InputDeliveryDropped { .. })
        })
        .await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["final-enter-d1"]);
        taken_in_with_receipt(&tailer, &mut sig, "last-one").await;
    })
    .await;
}

/// The CLI answered the prompt with an error before the composer was seen
/// empty. The error is the prompt's answer, so it goes out once, under the
/// epoch the prompt's Enter allocated — not under the previous epoch and then
/// again under the new one.
#[tokio::test]
async fn an_error_answering_the_enter_publishes_once_under_the_prompts_epoch() {
    completion::scoped(async {
        let (_tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "answers-enter-with-error",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(ANSWERS_ENTER_WITH_ERROR_SCRIPT),
            true,
            Duration::from_secs(30),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "answered".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("answered-d1".into()),
            })
            .unwrap();

        observe(&cmd_tx, |s| {
            s.screen.contains("provider-error: not logged in")
        })
        .await;
        checkpoint(&cmd_tx).await;
        let mut errored = Vec::new();
        loop {
            match sig.try_recv() {
                Ok(Signal::AgentStateChanged {
                    new_state: AgentState::Errored(error),
                    turn_epoch,
                    ..
                }) => errored.push((error.kind, turn_epoch)),
                Ok(Signal::InputSent { .. }) => panic!("submission is not intake"),
                Ok(_) => {}
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(error) => panic!("signal proof lost: {error}"),
            }
        }
        assert_eq!(
            errored,
            vec![(unc_runtime::types::AgentErrorKind::AuthFailure, Some(1))]
        );
        assert_eq!(status.borrow().last_turn_epoch, 1);
    })
    .await;
}

#[tokio::test]
async fn queued_input_rearms_an_already_latched_heartbeat() {
    completion::scoped(async {
        let (_tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "heartbeat-rearm",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(NO_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(1),
        )
        .await;
        assert!(next_heartbeat(&mut sig, Duration::from_secs(3)).await);

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "after-timeout".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("heartbeat-rearm-d1".into()),
            })
            .unwrap();

        assert_eq!(
            next_dropped(&mut sig, Duration::from_secs(2)).await,
            Some(vec!["heartbeat-rearm-d1".to_string()])
        );
        assert!(status.borrow().pending_delivery_ids.is_empty());
    })
    .await;
}

#[tokio::test]
async fn unrelated_composer_text_is_never_submitted_or_cleared() {
    completion::scoped(async {
        let (_tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "foreign-composer",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(FOREIGN_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(30),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "owned".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("foreign-owned-d1".into()),
            })
            .unwrap();
        // The confirmation window runs its full budget before condemning an
        // unrecognised composer: nothing is written on that path, so a slow CLI
        // must not be cut off. The verdict lands after it, not at the first sample.
        assert!(next_unconfirmed_error(&mut sig, Duration::from_secs(40)).await);
        no_matching_signal(&cmd_tx, &mut sig, |s| matches!(s, Signal::InputSent { .. })).await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::InputDeliveryDropped { .. })
        })
        .await;
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["foreign-owned-d1"]
        );
    })
    .await;
}

/// In a recorded session, the first line of a twenty-row plan rejection
/// scrolled out of Claude's composer. Exact equality read that as unprovable,
/// so Enter was never sent and the message sat in the composer for nine
/// minutes until a human pressed it.
#[tokio::test]
async fn a_scrolled_composer_confirms_on_its_visible_tail() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "clipped-composer",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(CLIPPED_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(30),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: SCROLLED_DELIVERY.into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("clipped-d1".into()),
            })
            .unwrap();

        submitted_without_receipt(&cmd_tx, &mut sig, "clipped").await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::InputDeliveryDropped { .. })
        })
        .await;
        assert!(!matches!(status.borrow().state, AgentState::Errored(_)));
        assert_eq!(status.borrow().pending_delivery_ids, vec!["clipped-d1"]);
        // The whole delivery is reported, not the fragment the composer showed.
        taken_in_with_receipt(&tailer, &mut sig, SCROLLED_DELIVERY).await;
    })
    .await;
}

/// The same scrolled composer, but a human has just typed at the terminal. The
/// parser cannot read above the viewport, so a visible tail could equally be
/// their unpainted draft with our message under it — and while anyone is
/// typing, that possibility is live. Refuse the shortcut and stay unproven.
#[tokio::test]
async fn a_typed_at_terminal_refuses_the_clipped_shortcut() {
    completion::scoped(async {
        let (_tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "typed-at-composer",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(CLIPPED_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(30),
        )
        .await;
        cmd_tx.send(SupervisorMsg::RawInput(b"d".to_vec())).unwrap();
        cmd_tx
            .send(SupervisorMsg::Input {
                text: SCROLLED_DELIVERY.into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("typed-d1".into()),
            })
            .unwrap();

        assert!(
            next_unconfirmed_error(&mut sig, Duration::from_secs(40)).await,
            "a tail cannot prove ownership while someone is typing"
        );
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::InputDeliveryDropped { .. })
        })
        .await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["typed-d1"]);
    })
    .await;
}

/// A composer mid-repaint belongs to nobody yet. One odd sample must not
/// condemn a delivery that is about to render correctly.
#[tokio::test]
async fn a_repainting_composer_is_not_yet_a_verdict() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "slow-paint-composer",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(SLOW_PAINT_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(1),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: SCROLLED_DELIVERY.into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("slow-paint-d1".into()),
            })
            .unwrap();

        tailer.sampled("a frame that belongs to nobody", 2).await;
        loop {
            match sig.try_recv() {
                Ok(signal) => assert!(
                    !matches!(
                        signal,
                        Signal::InputSent { .. } | Signal::InputDeliveryDropped { .. }
                    ),
                    "delivery changed while repaint is held"
                ),
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(error) => panic!("signal proof lost: {error}"),
            }
        }
        release(&_dir);
        // A frame that sits still is not proof the CLI stopped painting.
        submitted_without_receipt(&cmd_tx, &mut sig, "slow-paint").await;
        assert!(!matches!(status.borrow().state, AgentState::Errored(_)));
        assert_eq!(status.borrow().pending_delivery_ids, vec!["slow-paint-d1"]);
        taken_in_with_receipt(&tailer, &mut sig, SCROLLED_DELIVERY).await;
    })
    .await;
}

/// Late ownership is recovered independently of heartbeat inactivity, and
/// following input stays queued through the confirmation grace period.
#[tokio::test]
async fn late_clipped_composer_unblocks_the_queue_without_a_heartbeat() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, dir) = spawn_custom_supervisor(
            "late-clipped-composer",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(LATE_CLIPPED_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(3600),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: SCROLLED_DELIVERY.into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("late-clipped-d1".into()),
            })
            .unwrap();
        tailer.sampled("a draft nobody wrote", 2).await;
        // ObserveTick cannot complete until the short inline attempt returns.
        checkpoint(&cmd_tx).await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(
                s,
                Signal::InputSent { .. }
                    | Signal::InputDeliveryDropped { .. }
                    | Signal::AgentStateChanged {
                        new_state: AgentState::Errored(_),
                        ..
                    }
            )
        })
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "follower delivery text".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("late-clipped-d2".into()),
            })
            .unwrap();
        cmd_tx
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "late-clipped-d1".into(),
                spawn_incarnation_id: HARNESS_INCARNATION,
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        assert!(status
            .borrow()
            .pending_delivery_ids
            .contains(&"late-clipped-d1".into()));
        release(&dir);
        // The script echoes the follower only after the first submission.
        submitted_without_receipt(&cmd_tx, &mut sig, "follower").await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::InputDeliveryDropped { .. })
        })
        .await;
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["late-clipped-d1", "late-clipped-d2"]
        );
        taken_in_with_receipt(&tailer, &mut sig, SCROLLED_DELIVERY).await;
        taken_in_with_receipt(&tailer, &mut sig, "follower delivery text").await;
    })
    .await;
}

/// The same late composer, with a human keystroke in between. A rendering that
/// recovery would otherwise adopt proves only that the screen has not changed,
/// and an authored newline at a wrap point changes nothing on screen — so once
/// somebody has typed at this terminal, recovery presses no Enter, however
/// settled the screen looks by then.
#[tokio::test]
async fn a_keystroke_takes_the_composer_away_from_heartbeat_recovery() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "touched-late-composer",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(LATE_CLIPPED_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(3),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: SCROLLED_DELIVERY.into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("touched-d1".into()),
            })
            .unwrap();
        tailer.sampled("a draft nobody wrote", 2).await;
        checkpoint(&cmd_tx).await;

        // The mock ignores this byte, so the composer keeps the rendering the
        // heartbeat would have adopted in `late_clipped_composer_unblocks_the_queue…`.
        cmd_tx.send(SupervisorMsg::RawInput(b"d".to_vec())).unwrap();
        release(&_dir);
        observe(&cmd_tx, |s| {
            s.screen.contains(SCROLLED_TAIL)
                && s.recovery
                    .as_ref()
                    .is_some_and(|r| r.human_touched && r.terminal_settled && !r.may_submit)
        })
        .await;
        no_matching_signal(&cmd_tx, &mut sig, |s| matches!(s, Signal::InputSent { .. })).await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["touched-d1"]);
    })
    .await;
}

#[tokio::test]
async fn tick_recovery_submits_only_the_exact_stranded_delivery() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "heartbeat-owned",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(HEARTBEAT_RESUBMIT_SCRIPT),
            true,
            Duration::from_secs(1),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "stranded".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("heartbeat-d1".into()),
            })
            .unwrap();
        // Recovery confirmation is submission too, not intake.
        submitted_without_receipt(&cmd_tx, &mut sig, "stranded").await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::InputDeliveryDropped { .. })
        })
        .await;
        assert!(matches!(status.borrow().state, AgentState::Working(_)));
        let decision = checkpoint(&cmd_tx)
            .await
            .recovery
            .expect("heartbeat recovery decision");
        assert!(
            !decision.heartbeat_emitted,
            "successful recovery resets inactivity before publication"
        );
        assert_eq!(status.borrow().pending_delivery_ids, vec!["heartbeat-d1"]);
        taken_in_with_receipt(&tailer, &mut sig, "stranded").await;
    })
    .await;
}

#[tokio::test]
async fn uncertain_turn_start_requires_matching_prompt_even_after_deadline() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_custom_supervisor(
            "ambiguous-start",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(FOREIGN_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(30),
        )
        .await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "owned".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("ambiguous-start-d1".into()),
            })
            .unwrap();
        // The confirmation window runs its full budget before condemning an
        // unrecognised composer: nothing is written on that path, so a slow CLI
        // must not be cut off. The verdict lands after it, not at the first sample.
        assert!(next_unconfirmed_error(&mut sig, Duration::from_secs(40)).await);
        drain_pending(&mut sig);

        tailer.push_start();
        checkpoint(&cmd_tx).await;
        tailer.push_start_of("unrelated human prompt");
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(
                s,
                Signal::InputSent { .. }
                    | Signal::AgentStateChanged {
                        started_delivery_id: Some(_),
                        ..
                    }
            )
        })
        .await;
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["ambiguous-start-d1"]
        );
        tailer.push_start_of("owned");
        let (state, started_id) = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("turn start must settle the ambiguous delivery");
        assert!(state.starts_with("Working("), "unexpected state: {state}");
        assert_eq!(started_id.as_deref(), Some("ambiguous-start-d1"));
        assert!(matches!(status.borrow().state, AgentState::Working(_)));
        assert!(status.borrow().pending_delivery_ids.is_empty());
    })
    .await;
}

fn captured_keys(dir: &std::path::Path) -> Vec<u8> {
    std::fs::read(dir.join("keys")).unwrap_or_default()
}

async fn send_owned_and_join_attempt(
    tailer: &InjectableTailer,
    cmd: &mpsc::UnboundedSender<SupervisorMsg>,
) {
    cmd.send(SupervisorMsg::Input {
        text: "owned".into(),
        triggering_event_id: Some("owned-event".into()),
        delivery_attempt_id: Some("owned-id".into()),
    })
    .unwrap();
    tailer.sampled("pending repaint", 2).await;
    checkpoint(cmd).await;
}

/// Emulate a scheduler-delayed Bash read: assignment succeeds, but the timed
/// read reports failure. No real scheduling race is needed to cover this path.
#[tokio::test]
async fn guarded_composer_retains_bytes_assigned_by_a_timed_out_read() {
    completion::scoped(async {
        let script = format!(
            r#"
read() {{
  local status=0
  builtin read "$@" || status=$?
  if [[ "${{2:-}}" == -t && -n "${{c:-}}" ]]; then
    printf '%s' "$c" >> timed_out_bytes
    return 142
  fi
  return "$status"
}}
{GUARDED_COMPOSER_SCRIPT}
"#
        );
        let (tailer, cmd, _sig, status, dir) = spawn_custom_supervisor(
            "timed-out-read",
            InterruptMethod::CustomBytes(&[0x1b]),
            true,
            false,
            Some(&script),
            true,
            Duration::from_secs(1),
        )
        .await;
        send_owned_and_join_attempt(&tailer, &cmd).await;
        cmd.send(SupervisorMsg::RawInput(b"d".to_vec())).unwrap();
        tokio::time::timeout(
            Duration::from_secs(15),
            observe(&cmd, |s| s.screen.contains("human replacement")),
        )
        .await
        .expect("assigned byte from timed-out read must repaint the composer");
        let (reply, result) = tokio::sync::oneshot::channel();
        cmd.send(SupervisorMsg::Interrupt {
            expected_spawn_incarnation_id: None,
            expected_turn_epoch: None,
            reply,
        })
        .unwrap();
        tokio::time::timeout(Duration::from_secs(2), result)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(15),
            observe(&cmd, |_| captured_keys(&dir).contains(&0x1b)),
        )
        .await
        .expect("assigned ESC from timed-out read must be recorded");
        assert_eq!(
            std::fs::read(dir.join("timed_out_bytes")).unwrap(),
            b"d\x1b"
        );
        assert_eq!(captured_keys(&dir), b"d\x1b");
        assert_eq!(std::fs::read(dir.join("written")).unwrap(), b"owned");
        assert_eq!(status.borrow().pending_delivery_ids, vec!["owned-id"]);
    })
    .await;
}

#[tokio::test]
async fn human_replacement_and_clearing_cannot_confirm_the_original_delivery() {
    completion::scoped(async {
        let (tailer, cmd, mut sig, status, dir) = spawn_custom_supervisor(
            "human-replacement",
            InterruptMethod::CustomBytes(&[0x1b]),
            true,
            false,
            Some(GUARDED_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(1),
        )
        .await;
        send_owned_and_join_attempt(&tailer, &cmd).await;
        cmd.send(SupervisorMsg::RawInput(b"d".to_vec())).unwrap();
        observe(&cmd, |s| s.screen.contains("human replacement")).await;
        cmd.send(SupervisorMsg::RawInput(b"\r".to_vec())).unwrap();
        observe(&cmd, |s| !s.screen.contains("human replacement")).await;
        tailer.push_start_of("human replacement");
        no_matching_signal(&cmd, &mut sig, |s| {
            matches!(s,
                Signal::InputSent { text, .. } if text == "owned"
            ) || matches!(
                s,
                Signal::AgentStateChanged {
                    started_delivery_id: Some(_),
                    ..
                }
            )
        })
        .await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["owned-id"]);
        // Even an unchanged-looking owned rendering cannot restore the claim.
        std::fs::write(dir.join("paint_owned"), b"paint").unwrap();
        observe(&cmd, |s| s.screen.contains("ready> owned")).await;
        cmd.send(SupervisorMsg::RawInput(vec![0x15])).unwrap();
        observe(&cmd, |s| !s.screen.contains("ready> owned")).await;
        no_matching_signal(&cmd, &mut sig, |s| {
            matches!(s,
                Signal::InputSent { text, .. } if text == "owned"
            ) || matches!(
                s,
                Signal::AgentStateChanged {
                    started_delivery_id: Some(_),
                    ..
                }
            )
        })
        .await;
        let keys = captured_keys(&dir);
        assert_eq!(keys.len(), 3);
        assert_eq!((keys[0], keys[2]), (b'd', 0x15));
        assert!(
            matches!(keys[1], b'\r' | b'\n'),
            "PTY Enter may map CR to LF"
        );
        assert_eq!(status.borrow().pending_delivery_ids, vec!["owned-id"]);
        // Matching provider evidence is still authoritative after revocation.
        tailer.push_queued_consumed("owned");
        assert_eq!(
            next_input_sent(&mut sig, Duration::from_secs(3)).await,
            Some("owned".into())
        );
        observe(&cmd, |_| status.borrow().pending_delivery_ids.is_empty()).await;
    })
    .await;
}

async fn reject_compact_and_wait_correction(
    tailer: &InjectableTailer,
    cmd: &mpsc::UnboundedSender<SupervisorMsg>,
    dir: &std::path::Path,
) {
    let before = captured_keys(dir);
    let (reply, result) = tokio::sync::oneshot::channel();
    cmd.send(SupervisorMsg::Compact { reply }).unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(2), result)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err()
        .contains("unresolved"));
    for decision in [WaitDecision::Steer, WaitDecision::Interrupt] {
        tailer.push_wait(decision);
        checkpoint(cmd).await;
        assert!(tailer.waits.lock().unwrap().is_empty());
        assert_eq!(captured_keys(dir), before, "blocked writer reached PTY");
    }
}

#[tokio::test]
async fn unresolved_composer_isolated_from_compact_wait_and_interrupt_followups() {
    completion::scoped(async {
        let (tailer, cmd, mut sig, status, dir) = spawn_custom_supervisor(
            "writer-isolation",
            InterruptMethod::CustomBytes(&[0x1b]),
            true,
            false,
            Some(GUARDED_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(1),
        )
        .await;
        send_owned_and_join_attempt(&tailer, &cmd).await;
        reject_compact_and_wait_correction(&tailer, &cmd, &dir).await;
        cmd.send(SupervisorMsg::RawInput(b"d".to_vec())).unwrap();
        observe(&cmd, |s| s.screen.contains("human replacement")).await;
        reject_compact_and_wait_correction(&tailer, &cmd, &dir).await;
        let (reply, result) = tokio::sync::oneshot::channel();
        cmd.send(SupervisorMsg::Interrupt {
            expected_spawn_incarnation_id: None,
            expected_turn_epoch: None,
            reply,
        })
        .unwrap();
        tokio::time::timeout(Duration::from_secs(2), result)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        observe(&cmd, |_| captured_keys(&dir).contains(&0x1b)).await;
        assert_eq!(
            captured_keys(&dir),
            b"d\x1b",
            "only explicit user bytes may pass"
        );
        assert!(next_unconfirmed_error(&mut sig, Duration::from_secs(40)).await);
        reject_compact_and_wait_correction(&tailer, &cmd, &dir).await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["owned-id"]);
        tailer.push_queued_consumed("owned");
        observe(&cmd, |_| status.borrow().pending_delivery_ids.is_empty()).await;
        // The gate is released by evidence, not by elapsed time.
        let (reply, result) = tokio::sync::oneshot::channel();
        cmd.send(SupervisorMsg::Compact { reply }).unwrap();
        tokio::time::timeout(Duration::from_secs(8), result)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(captured_keys(&dir)
            .windows(9)
            .any(|bytes| bytes == b"/compact\n"));
    })
    .await;
}

#[tokio::test]
async fn permanent_empty_chatter_expires_once_and_returns_only_unwritten_followers() {
    completion::scoped(async {
        let (_tailer, cmd, mut sig, status, dir) = spawn_custom_supervisor(
            "empty-chatter",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(EMPTY_CHATTER_SCRIPT),
            true,
            Duration::from_secs(1),
        )
        .await;
        let began = std::time::Instant::now();
        for (text, id) in [("owned", "owned-id"), ("follower", "follower-id")] {
            cmd.send(SupervisorMsg::Input {
                text: text.into(),
                triggering_event_id: None,
                delivery_attempt_id: Some(id.into()),
            })
            .unwrap();
        }
        assert_eq!(
            next_dropped(&mut sig, Duration::from_secs(40)).await,
            Some(vec!["follower-id".into()])
        );
        assert!(next_unconfirmed_error(&mut sig, Duration::from_secs(3)).await);
        assert!(began.elapsed() >= Duration::from_secs(30));
        assert!(began.elapsed() < Duration::from_secs(40));
        assert_eq!(std::fs::read(dir.join("written")).unwrap(), b"owned");
        no_matching_signal(&cmd, &mut sig, |s| {
            matches!(
                s,
                Signal::InputSent { .. }
                    | Signal::AgentStateChanged {
                        new_state: AgentState::Errored(_),
                        ..
                    }
            )
        })
        .await;
        assert!(captured_keys(&dir).is_empty());
        cmd.send(SupervisorMsg::Input {
            text: "after expiry".into(),
            triggering_event_id: None,
            delivery_attempt_id: Some("after-expiry-id".into()),
        })
        .unwrap();
        assert_eq!(
            next_dropped(&mut sig, Duration::from_secs(3)).await,
            Some(vec!["after-expiry-id".into()])
        );
        assert!(captured_keys(&dir).is_empty());
        assert_eq!(status.borrow().pending_delivery_ids, vec!["owned-id"]);
    })
    .await;
}

#[tokio::test]
async fn stop_during_late_confirmation_prevents_any_recovery_enter() {
    completion::scoped(async {
        let (tailer, cmd, mut sig, _status, dir) = spawn_custom_supervisor(
            "stop-late",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(GUARDED_COMPOSER_SCRIPT),
            true,
            Duration::from_secs(1),
        )
        .await;
        send_owned_and_join_attempt(&tailer, &cmd).await;
        cmd.send(SupervisorMsg::Stop { reason: None }).unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match sig.recv().await.unwrap() {
                    Signal::AgentExited { .. } => break,
                    Signal::InputSent { .. } => panic!("Stop must not submit pending text"),
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert!(captured_keys(&dir).is_empty());
    })
    .await;
}

/// The flagship case the whole step exists for: a runtime-generated write
/// (native-wait correction) queues AHEAD of a tagged outbox delivery. The
/// correction's `Start` must pop first and name no id; only the outbox
/// delivery's own `Start` names it.
///
/// Verified via `AgentRecord.pending_delivery_ids` rather than signal timing:
/// an untagged pop never touches that list at all (see `pop_delivery_start`),
/// so if the correction's Start were popping the OUTBOX entry instead (the
/// exact bug this step exists to fix), "outbox-d1" would disappear from
/// `pending_delivery_ids` after the FIRST push_start below rather than the
/// second — a direct, timing-independent check of pop order.
#[tokio::test]
async fn runtime_prompt_starts_ahead_of_queued_outbox_input() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "wait-race",
            InterruptMethod::CustomBytes(&[0x1b]),
            false,
            true,
        )
        .await;

        // Join the wait-decision read and its correction before admitting the tagged input.
        tailer.push_wait(WaitDecision::Interrupt);
        checkpoint(&cmd_tx).await;
        assert!(
            status.borrow().pending_delivery_ids.is_empty(),
            "the untagged correction must not appear in pending_delivery_ids"
        );

        // Outbox delivery queues second, tagged.
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "outbox message".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("outbox-d1".into()),
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["outbox-d1"]);

        // Correction's own Start fires first — must pop the untagged entry, NOT
        // "outbox-d1".
        drain_pending(&mut sig);
        tailer.push_start();
        checkpoint(&cmd_tx).await;
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["outbox-d1"],
            "the correction's Start must not consume the outbox delivery's id"
        );
        // No forced signal for this pop — it was untagged.
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::AgentStateChanged { .. })
        })
        .await;

        // Outbox delivery's Start fires second — now it resolves, and forces a
        // signal naming it.
        tailer.push_start();
        let second = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("expected a forced Working transition for the outbox delivery's Start");
        assert_eq!(
            second.1,
            Some("outbox-d1".to_string()),
            "the outbox delivery's own Start must name its id"
        );
        assert!(status.borrow().pending_delivery_ids.is_empty());
        assert!(status
            .borrow()
            .delivery_dispositions
            .iter()
            .any(|e| e.id == "outbox-d1"
                && e.disposition == unc_runtime::types::DeliveryDisposition::Started));
    })
    .await;
}

/// Forced emit: a tagged pop must reach the wire even across a same-looking
/// `Working(None) -> Working(None)` rollover that `emit_state`'s ordinary
/// dedup would otherwise swallow.
#[tokio::test]
async fn forced_emit_survives_working_to_working_rollover() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, _status, _dir) = spawn_test_supervisor(
            "forced-emit",
            InterruptMethod::CustomBytes(&[0x1b]),
            false,
            true,
        )
        .await;
        drain_pending(&mut sig);
        wait_for_idle(&mut sig, Duration::from_secs(6)).await;

        // Drive the detector into Working once (sticky script: it stays there),
        // so the second Start below is a same-state rollover rather than a fresh
        // Idle -> Working transition.
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "prime".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        let primed = next_state_change(&mut sig, Duration::from_secs(3)).await;
        assert!(
            matches!(primed.as_ref(), Some((s, None)) if s.contains("Working")),
            "expected an untagged Working transition to prime the rollover, got {primed:?}"
        );
        // The priming Input itself pushed an untagged delivery-queue entry too
        // (every writer pushes exactly one) — pop it now so it doesn't shadow the
        // tagged entry below.
        tailer.push_start();
        checkpoint(&cmd_tx).await;

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "tagged".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("rollover-d1".into()),
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        drain_pending(&mut sig);
        tailer.push_start();

        let forced = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("forced emit must still reach the wire on a same-state rollover");
        assert_eq!(forced.1, Some("rollover-d1".to_string()));
    })
    .await;
}

/// An untagged pop must never force a redundant frame: two identical
/// untagged Starts in a row should not both appear on the wire.
#[tokio::test]
async fn untagged_pop_does_not_force_redundant_frame() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, _status, _dir) = spawn_test_supervisor(
            "untagged-quiet",
            InterruptMethod::CustomBytes(&[0x1b]),
            false,
            true,
        )
        .await;
        drain_pending(&mut sig);
        wait_for_idle(&mut sig, Duration::from_secs(6)).await;

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "prime".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        let primed = next_state_change(&mut sig, Duration::from_secs(3)).await;
        assert!(
            matches!(primed.as_ref(), Some((s, None)) if s.contains("Working")),
            "expected an untagged Working transition to prime, got {primed:?}"
        );
        checkpoint(&cmd_tx).await;
        drain_pending(&mut sig);

        // A second untagged Start while state is still Working(None): must be a
        // silent no-op (no forced frame), unlike the tagged case above.
        tailer.push_start();
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::AgentStateChanged { .. })
        })
        .await;
    })
    .await;
}

/// Empty-queue Start (e.g. the background nudge's characteristic shape): a
/// Start with nothing queued names no id and is otherwise an ordinary,
/// unremarkable transition.
#[tokio::test]
async fn empty_queue_start_is_inert() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) =
            spawn_test_supervisor("empty-queue", InterruptMethod::PtyInterrupt, false, false).await;
        drain_pending(&mut sig);
        // The detector's own Starting -> Idle debounce lands about 4s after spawn.
        // Settle it first so the only candidate transition is the Start's.
        wait_for_idle(&mut sig, Duration::from_secs(6)).await;
        drain_pending(&mut sig);

        // No writer ran at all — just a bare Start with nothing queued.
        tailer.push_start();
        // The mock's screen stays Idle, so there's nothing to change state to;
        // assert instead, at the record level, that nothing is pending.
        checkpoint(&cmd_tx).await;
        no_matching_signal(&cmd_tx, &mut sig, |s| {
            matches!(s, Signal::AgentStateChanged { .. })
        })
        .await;
        assert!(status.borrow().pending_delivery_ids.is_empty());
        assert!(status.borrow().delivery_dispositions.is_empty());
    })
    .await;
}

/// Orphan reap: a tagged delivery that's queued but never claimed by a
/// `Start` is recorded `Dropped` and advertised once genuine debounced Idle
/// proves nothing is in flight.
#[tokio::test]
async fn queued_but_unclaimed_delivery_is_reaped_as_dropped() {
    completion::scoped(async {
        let (_tailer, cmd_tx, mut sig, status, _dir) =
            spawn_test_supervisor("orphan-reap", InterruptMethod::PtyInterrupt, false, false).await;

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "vanishes".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("ghost-d1".into()),
            })
            .unwrap();
        // Let the priming Working transition pass, then let the mock settle back
        // to idle on its own (it always returns to `ready>` after one echo) —
        // deliberately never pushing a Start for "ghost-d1", so it is still
        // queued when debounced Idle fires.
        let _ = next_state_change(&mut sig, Duration::from_secs(3)).await;

        let dropped = next_dropped(&mut sig, Duration::from_secs(6)).await.expect(
            "expected an InputDeliveryDropped signal once Idle proved nothing was in flight",
        );
        assert_eq!(dropped, vec!["ghost-d1".to_string()]);
        no_matching_signal(&cmd_tx, &mut sig, |s| matches!(s, Signal::InputSent { .. })).await;

        let rec = status.borrow();
        assert!(
            rec.pending_delivery_ids.is_empty(),
            "the dropped id must be removed from pending_delivery_ids"
        );
        assert!(
            rec.delivery_dispositions.iter().any(|e| e.id == "ghost-d1"
                && e.disposition == unc_runtime::types::DeliveryDisposition::Dropped),
            "the ring must record the Dropped disposition"
        );
    })
    .await;
}

/// A message written into an agent that is already mid-turn is absorbed into
/// the turn that is running: Claude Code records it
/// as a `queued_command` attachment and writes no user prompt line, so no
/// `TurnBoundary::Start` ever arrives to claim it. Attribution has to come off
/// the absorption itself, or the entry survives to the next Idle, is reaped as
/// `Dropped`, and the control plane re-sends a message the agent already ran.
#[tokio::test]
async fn absorbed_mid_turn_delivery_is_attributed_without_a_turn_start() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "mid-turn-absorb",
            InterruptMethod::CustomBytes(&[0x1b]),
            false,
            true,
        )
        .await;
        drain_pending(&mut sig);
        wait_for_idle(&mut sig, Duration::from_secs(6)).await;

        // Put the agent mid-turn (sticky script: it stays Working) and consume the
        // priming write's own untagged queue slot, so the delivery below is the
        // only entry left.
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "prime".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        let primed = next_state_change(&mut sig, Duration::from_secs(3)).await;
        assert!(
            matches!(primed.as_ref(), Some((s, None)) if s.contains("Working")),
            "expected an untagged Working transition to prime the turn, got {primed:?}"
        );
        tailer.push_start();
        checkpoint(&cmd_tx).await;

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "Revert that".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("absorbed-d1".into()),
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["absorbed-d1"]);
        drain_pending(&mut sig);

        // The CLI absorbs it into the turn it is already running. No boundary.
        tailer.push_queued_consumed("Revert that");

        let forced = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("the absorption must force a frame carrying the delivery id");
        assert_eq!(
            forced.1,
            Some("absorbed-d1".to_string()),
            "the absorbed delivery's id must reach the control plane"
        );
        let rec = status.borrow();
        assert!(rec.pending_delivery_ids.is_empty());
        assert!(
            rec.delivery_dispositions
                .iter()
                .any(|e| e.id == "absorbed-d1"
                    && e.disposition == unc_runtime::types::DeliveryDisposition::Started),
            "a reconnect must see Started, the same as for a boundary-claimed delivery"
        );
    })
    .await;
}

/// The screen goes quiet during a long generation gap — no output, no spinner
/// — so the detector reads `Idle` while the session log still says the turn is
/// running. That is the reading the debounced-Idle gate already refuses to act
/// on, and an absorption landing in that window must not put the delivery id on
/// an `idle` frame: the control plane reads the id off a `working` frame and
/// nowhere else, and the queue entry is gone by then, so no reap would report
/// it and the outbox row would block its agent's queue for good.
#[tokio::test]
async fn absorption_during_an_idle_looking_gap_still_reports_working() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "idle-gap-absorb",
            InterruptMethod::PtyInterrupt,
            false,
            false,
        )
        .await;

        // The session log holds a turn open; the mock returns to `ready>` on its
        // own, so the detector settles Idle underneath it and the debounced Idle
        // signal stays suppressed.
        tailer.set_turn_in_progress(true);
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "Revert that".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("idle-gap-d1".into()),
            })
            .unwrap();
        // Observe the detector idle decision while the tailer holds the turn open.
        observe(&cmd_tx, |s| s.detector_idle).await;
        drain_pending(&mut sig);
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["idle-gap-d1"],
            "the turn is still in progress, so nothing may have reaped it yet"
        );

        tailer.push_queued_consumed("Revert that");

        let forced = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("the absorption must force a frame carrying the delivery id");
        assert_eq!(forced.1, Some("idle-gap-d1".to_string()));
        assert!(
            forced.0.contains("Working"),
            "an id on an idle frame is discarded by the control plane, and the \
         entry is already gone — expected Working, got {:?}",
            forced.0
        );
        assert!(status.borrow().pending_delivery_ids.is_empty());
    })
    .await;
}

/// Foreign queued text — a harness `<task-notification>`, a cross-session peer
/// message — reaches the tailer in the identical shape. It must consume
/// nothing: acknowledging a delivery the CLI never ran deletes the outbox row
/// and loses the message for good, so the tagged entry stays queued and is
/// still reaped as `Dropped` when Idle proves it never ran.
#[tokio::test]
async fn foreign_queued_text_never_claims_a_delivery() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "foreign-queued",
            InterruptMethod::PtyInterrupt,
            false,
            false,
        )
        .await;

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "the real message".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("foreign-d1".into()),
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        tailer.push_queued_consumed("<task-notification>\nagent done\n</task-notification>");
        checkpoint(&cmd_tx).await;
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["foreign-d1"],
            "queued text this runtime never wrote must not consume a real delivery"
        );

        // The mock returns to idle on its own; the unclaimed entry is reaped there.
        let dropped = next_dropped(&mut sig, Duration::from_secs(8))
            .await
            .expect("the unclaimed delivery must still be reaped at Idle");
        assert_eq!(dropped, vec!["foreign-d1".to_string()]);
    })
    .await;
}

/// Same-poll `[End, Start]`: exactly one pop happens, for the `Start` — the
/// `End` arm touches only epoch state, never the delivery queue.
#[tokio::test]
async fn same_poll_end_then_start_pops_exactly_once() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) =
            spawn_test_supervisor("same-poll", InterruptMethod::PtyInterrupt, false, false).await;
        drain_pending(&mut sig);

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "first".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("same-poll-d1".into()),
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        drain_pending(&mut sig);

        // Queue End immediately followed by Start in the SAME poll batch — both
        // land in the injectable tailer's queue before the supervisor's next
        // `poll()` drains it.
        tailer.push_end();
        tailer.push_start();

        let started = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("expected exactly one Working transition for the Start");
        assert_eq!(started.1, Some("same-poll-d1".to_string()));

        // Confirm the pop actually happened once: the queue is empty afterward.
        checkpoint(&cmd_tx).await;
        assert!(status.borrow().pending_delivery_ids.is_empty());
    })
    .await;
}

/// Both interrupt shapes preserve the queued entry with no second entry
/// pushed: mid-turn text stays in the CLI's own queue across a single ESC,
/// and the resubmit path re-presses Enter without touching the delivery
/// queue.
#[tokio::test]
async fn interrupt_preserves_the_tagged_entry_across_esc() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "interrupt-preserve",
            InterruptMethod::CustomBytes(&[0x1b]),
            true,
            false,
        )
        .await;
        drain_pending(&mut sig);

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "survives interrupt".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("interrupt-d1".into()),
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["interrupt-d1"]);

        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        cmd_tx
            .send(SupervisorMsg::Interrupt {
                expected_spawn_incarnation_id: None,
                expected_turn_epoch: None,
                reply: reply_tx,
            })
            .unwrap();
        let _ = reply_rx.await;
        checkpoint(&cmd_tx).await;

        // The entry must survive the interrupt untouched — still exactly one,
        // same id, not duplicated.
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["interrupt-d1"],
            "reset_turn_state() on interrupt must not flush the delivery queue"
        );

        // Its Start still resolves it correctly afterward.
        drain_pending(&mut sig);
        tailer.push_start();
        let resolved = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("expected the surviving entry's Start to resolve");
        assert_eq!(resolved.1, Some("interrupt-d1".to_string()));
        assert!(status.borrow().pending_delivery_ids.is_empty());
    })
    .await;
}

/// An interrupt flush submits the whole pending prefix before ESC. Each prompt
/// keeps its own correlation id, so successive turn starts resolve the same
/// FIFO entries rather than assigning both receipts to the first turn.
#[tokio::test]
async fn multiple_tagged_inputs_resolve_their_own_turns_in_fifo_order() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "multi-input-fifo",
            InterruptMethod::CustomBytes(&[0x1b]),
            true,
            true,
        )
        .await;
        drain_pending(&mut sig);

        for (text, id) in [("first", "multi-d1"), ("second", "multi-d2")] {
            cmd_tx
                .send(SupervisorMsg::Input {
                    text: text.into(),
                    triggering_event_id: None,
                    delivery_attempt_id: Some(id.into()),
                })
                .unwrap();
        }
        checkpoint(&cmd_tx).await;
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["multi-d1".to_string(), "multi-d2".to_string()]
        );

        drain_pending(&mut sig);
        tailer.push_start();
        let first = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("first tagged input must start");
        assert_eq!(first.1.as_deref(), Some("multi-d1"));
        assert_eq!(status.borrow().pending_delivery_ids, vec!["multi-d2"]);

        tailer.push_start();
        let second = next_state_change(&mut sig, Duration::from_secs(3))
            .await
            .expect("second tagged input must start");
        assert_eq!(second.1.as_deref(), Some("multi-d2"));
        assert!(status.borrow().pending_delivery_ids.is_empty());

        let dispositions = status.borrow().delivery_dispositions.clone();
        assert_eq!(
            dispositions
                .iter()
                .map(|entry| (entry.id.as_str(), entry.disposition.clone()))
                .collect::<Vec<_>>(),
            vec![
                ("multi-d1", DeliveryDisposition::Started),
                ("multi-d2", DeliveryDisposition::Started),
            ]
        );
    })
    .await;
}

/// A turn's `AgentMessage` entries must never precede its own turn-start
/// acknowledgement — interleaved in one ordered stream, not a side vector
/// drained separately (the validator's second finding). Same-poll
/// `[Start, AgentMessage]`: the Working transition must be observed on the
/// signal channel strictly before the message it belongs to.
#[tokio::test]
async fn agent_message_never_precedes_its_turn_start() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, _status, _dir) =
            spawn_test_supervisor("ordering", InterruptMethod::PtyInterrupt, false, false).await;

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "go".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("ordering-d1".into()),
            })
            .unwrap();
        // Let the Input handler's own immediate (untagged, unforced) Working
        // transition happen and clear before injecting the tailer-driven Start —
        // this test cares about ordering relative to THAT Start, not the
        // ordinary note_input_sent() transition every send already produces.
        checkpoint(&cmd_tx).await;
        drain_pending(&mut sig);

        // Same poll batch: Start immediately followed by the turn's message.
        tailer.push_start();
        tailer.push_message("hello from the new turn");

        #[derive(Debug)]
        enum Seen {
            Started(Option<String>),
            Message(String),
        }
        let end = tokio::time::Instant::now() + Duration::from_secs(3);
        let mut order = Vec::new();
        while tokio::time::Instant::now() < end && order.len() < 2 {
            let remaining = end.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, sig.recv()).await {
                Ok(Ok(Signal::AgentStateChanged {
                    new_state: AgentState::Working(_),
                    started_delivery_id,
                    ..
                })) => order.push(Seen::Started(started_delivery_id)),
                Ok(Ok(Signal::AgentMessage { text, .. })) => order.push(Seen::Message(text)),
                Ok(Ok(_)) => {}
                _ => break,
            }
        }
        assert_eq!(
            order.len(),
            2,
            "expected both a Start and a message: {order:?}"
        );
        match (&order[0], &order[1]) {
            (Seen::Started(id), Seen::Message(text)) => {
                assert_eq!(id.as_deref(), Some("ordering-d1"));
                assert_eq!(text, "hello from the new turn");
            }
            other => panic!("Start must be observed before its turn's message, got {other:?}"),
        }
    })
    .await;
}

/// Respawn starts with empty correlation state, including the ring — a fresh
/// `AgentRecord` (what every real respawn constructs) never carries a prior
/// incarnation's pending ids or dispositions forward.
#[tokio::test]
async fn respawn_starts_with_empty_correlation_state() {
    completion::scoped(async {
        let (_tailer, cmd_tx, _sig, status, _dir) =
            spawn_test_supervisor("respawn-a", InterruptMethod::PtyInterrupt, false, false).await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "first incarnation".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("gen1-d1".into()),
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["gen1-d1"]);

        // A respawn is a brand new spawn — a fresh AgentRecord/task, not a reset
        // of the old one. Simulate it the way `engine/mod.rs` does: construct a
        // new record from scratch.
        let (_tailer2, _cmd_tx2, _sig2, status2, _dir2) =
            spawn_test_supervisor("respawn-b", InterruptMethod::PtyInterrupt, false, false).await;
        assert!(status2.borrow().pending_delivery_ids.is_empty());
        assert!(status2.borrow().delivery_dispositions.is_empty());
        // The first incarnation's state is unaffected by the second existing.
        assert_eq!(status.borrow().pending_delivery_ids, vec!["gen1-d1"]);
    })
    .await;
}

/// Ask the supervisor to interrupt, fenced on `expected`.
async fn conditional_interrupt(
    cmd_tx: &mpsc::UnboundedSender<SupervisorMsg>,
    expected: Option<u64>,
) -> InterruptResult {
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    cmd_tx
        .send(SupervisorMsg::Interrupt {
            expected_spawn_incarnation_id: Some(HARNESS_INCARNATION),
            expected_turn_epoch: expected,
            reply: reply_tx,
        })
        .unwrap();
    reply_rx
        .await
        .expect("the supervisor must answer an interrupt")
        .expect("the interrupt itself must not error")
}

/// A turn that rolls into its queued successor faster
/// than the ~4s idle debounce gets its own epoch, and an interrupt still
/// naming the superseded turn is rejected instead of stopping the wrong one.
#[tokio::test]
async fn rollover_inside_the_idle_debounce_fences_the_superseded_epoch() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "epoch-rollover",
            InterruptMethod::CustomBytes(&[0x1b]),
            false,
            true,
        )
        .await;
        drain_pending(&mut sig);
        wait_for_idle(&mut sig, Duration::from_secs(6)).await;

        // Turn one: written from idle, so it allocates epoch 1 straight away.
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "first turn".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().turn_epoch, Some(1));
        tailer.push_start();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().turn_epoch, Some(1));

        // Turn two is written mid-turn, so the CLI queues it behind turn one.
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "second turn".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        assert_eq!(
            status.borrow().turn_epoch,
            Some(1),
            "a queued input must not advance the live epoch"
        );

        // The rollover: same poll batch, no Idle, no interrupt — the only thing
        // that can move the epoch here is the boundary pair itself.
        tailer.push_end();
        tailer.push_start();
        checkpoint(&cmd_tx).await;
        assert_eq!(
            status.borrow().turn_epoch,
            Some(2),
            "the successor turn must run under its own epoch"
        );

        assert_eq!(
            conditional_interrupt(&cmd_tx, Some(1)).await,
            InterruptResult::TurnMismatch,
            "an interrupt naming the turn that already ended must be rejected"
        );
        assert_eq!(
            conditional_interrupt(&cmd_tx, Some(2)).await,
            InterruptResult::Applied,
            "an interrupt naming the live turn must still apply"
        );
    })
    .await;
}

/// Prompt writes and tailer boundaries arrive on independent `select!` arms.
/// A previous turn's `End` queued in the tailer must not retire the epoch a
/// prompt sent before the next poll just allocated — under either
/// interleaving the new turn ends up interruptible under epoch 2.
#[tokio::test]
async fn queued_end_never_strands_the_next_prompts_epoch() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "epoch-stale-end",
            InterruptMethod::CustomBytes(&[0x1b]),
            false,
            true,
        )
        .await;
        drain_pending(&mut sig);
        wait_for_idle(&mut sig, Duration::from_secs(6)).await;

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "first turn".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        tailer.push_start();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().turn_epoch, Some(1));

        // Race the two paths deliberately: the End goes into the tailer and the
        // next prompt is sent with no sleep in between, so whether the supervisor
        // drains the boundary or handles the input first is genuinely undecided.
        tailer.push_end();
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "second turn".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        tailer.push_start();
        checkpoint(&cmd_tx).await;

        assert_eq!(
            status.borrow().turn_epoch,
            Some(2),
            "the new turn must hold an epoch whichever way the race went"
        );
        assert_eq!(
            conditional_interrupt(&cmd_tx, Some(2)).await,
            InterruptResult::Applied
        );
    })
    .await;
}

/// The ordinary shape stays ordinary: a turn that ends with nothing queued
/// behind it leaves no active turn, so a conditional interrupt aimed at it
/// answers `no_active_turn` rather than stopping whatever comes next.
#[tokio::test]
async fn end_with_nothing_queued_leaves_no_active_turn() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) = spawn_test_supervisor(
            "epoch-end-quiet",
            InterruptMethod::CustomBytes(&[0x1b]),
            false,
            true,
        )
        .await;
        drain_pending(&mut sig);
        wait_for_idle(&mut sig, Duration::from_secs(6)).await;

        cmd_tx
            .send(SupervisorMsg::Input {
                text: "only turn".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        checkpoint(&cmd_tx).await;
        tailer.push_start();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().turn_epoch, Some(1));

        tailer.push_end();
        checkpoint(&cmd_tx).await;
        assert_eq!(status.borrow().turn_epoch, None);
        assert_eq!(
            conditional_interrupt(&cmd_tx, Some(1)).await,
            InterruptResult::NoActiveTurn
        );
    })
    .await;
}

/// What a resumed supervisor published while it was still in warm-up.
#[derive(Default, Debug)]
struct WarmUpSignals {
    started_ids: Vec<(String, Option<String>)>,
    messages: Vec<String>,
    input_sent: Vec<String>,
    previews: usize,
    idle: bool,
}

fn collect_warm_up_signals(sig: &mut broadcast::Receiver<Signal>) -> WarmUpSignals {
    let mut out = WarmUpSignals::default();
    loop {
        match sig.try_recv() {
            Ok(Signal::AgentStateChanged {
                new_state,
                started_delivery_id,
                ..
            }) => {
                out.idle |= matches!(new_state, AgentState::Idle);
                out.previews += usize::from(matches!(
                    new_state,
                    AgentState::Working(Some(WorkingActivity::Responding(_)))
                ));
                out.started_ids
                    .push((format!("{new_state:?}"), started_delivery_id));
            }
            Ok(Signal::AgentMessage { text, .. }) => out.messages.push(text),
            Ok(Signal::InputSent { text, .. }) => out.input_sent.push(text),
            Ok(_) => continue,
            Err(broadcast::error::TryRecvError::Empty) => return out,
            Err(error) => panic!("signal proof lost: {error}"),
        }
    }
}

fn tagged_ids(signals: &WarmUpSignals) -> Vec<String> {
    signals
        .started_ids
        .iter()
        .filter_map(|(_, id)| id.clone())
        .collect()
}

/// An idle-TTL respawn resumes the session, and an input that
/// reaches the agent before the detector first reads `Idle` opens its turn
/// inside resume warm-up. The `startedDeliveryId` frame is the only proof of
/// consumption the control plane accepts; withheld, the outbox row stays owed
/// and the next respawn delivers the input a second time. The session log is
/// tailed from its end on resume, so the agent's reply is new too. Only the
/// repainted screen is replay.
#[tokio::test]
async fn a_delivery_started_during_resume_warm_up_is_acknowledged() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) =
            spawn_resumed_supervisor("warm-up-start", WARM_UP_SCRIPT, "resumed-session").await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "[assignment finished] ts_8".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("warm-up-d1".into()),
            })
            .unwrap();
        observe(&cmd_tx, |s| s.screen.contains("working:")).await;
        no_matching_signal(&cmd_tx, &mut sig, |s| matches!(s, Signal::InputSent { .. })).await;
        assert_eq!(status.borrow().pending_delivery_ids, vec!["warm-up-d1"]);

        tailer.push_start_of("[assignment finished] ts_8");
        tailer.push_message("acknowledged, moving on");
        observe(&cmd_tx, |s| s.screen.contains("working:")).await;
        let seen = collect_warm_up_signals(&mut sig);

        assert!(!seen.idle, "the test must run inside warm-up: {seen:?}");
        assert_eq!(
            tagged_ids(&seen),
            vec!["warm-up-d1".to_string()],
            "{seen:?}"
        );
        assert!(
            seen.started_ids
                .iter()
                .any(|(state, id)| id.is_some() && state.starts_with("Working(")),
            "the id must ride a working frame: {seen:?}"
        );
        assert_eq!(seen.messages, vec!["acknowledged, moving on".to_string()]);
        assert_eq!(
            seen.input_sent,
            vec!["[assignment finished] ts_8".to_string()],
            "reported when its turn takes it in"
        );
        assert_eq!(
            seen.previews, 0,
            "repainted screen content stays suppressed"
        );
        let rec = status.borrow();
        assert!(rec.pending_delivery_ids.is_empty());
        assert!(rec
            .delivery_dispositions
            .iter()
            .any(|e| e.id == "warm-up-d1" && e.disposition == DeliveryDisposition::Started));
    })
    .await;
}

/// The same receipt for the native-queue path: the CLI absorbs the input into
/// a turn already running, which has no boundary of its own.
#[tokio::test]
async fn a_delivery_absorbed_during_resume_warm_up_is_acknowledged() {
    completion::scoped(async {
        let (tailer, cmd_tx, mut sig, status, _dir) =
            spawn_resumed_supervisor("warm-up-absorb", WARM_UP_SCRIPT, "resumed-session").await;
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "CI check failed".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("warm-up-absorbed-d1".into()),
            })
            .unwrap();
        observe(&cmd_tx, |s| s.screen.contains("working:")).await;
        no_matching_signal(&cmd_tx, &mut sig, |s| matches!(s, Signal::InputSent { .. })).await;

        tailer.push_queued_consumed("CI check failed");
        checkpoint(&cmd_tx).await;
        let seen = collect_warm_up_signals(&mut sig);
        assert_eq!(seen.input_sent, vec!["CI check failed".to_string()]);

        assert!(!seen.idle, "the test must run inside warm-up: {seen:?}");
        assert_eq!(
            tagged_ids(&seen),
            vec!["warm-up-absorbed-d1".to_string()],
            "{seen:?}"
        );
        assert!(status.borrow().pending_delivery_ids.is_empty());
    })
    .await;
}

#[tokio::test]
async fn checkpoint_waits_for_a_held_tailer_read() {
    completion::scoped(async {
        let (tailer, cmd_tx, _sig, status, _dir) =
            spawn_test_supervisor("held-tailer", InterruptMethod::PtyInterrupt, false, false).await;
        let (entered, release) = tailer.hold_poll();
        let mut pending = Box::pin(checkpoint(&cmd_tx));
        assert!(futures_util::poll!(pending.as_mut()).is_pending());
        tokio::time::timeout(Duration::from_secs(30), entered)
            .await
            .unwrap()
            .unwrap();
        assert!(futures_util::poll!(pending.as_mut()).is_pending());
        release.send(()).unwrap();
        pending.await;
        assert!(status.borrow().pending_delivery_ids.is_empty());
    })
    .await;
}

type ReplayHarness = (
    InjectableTailer,
    mpsc::UnboundedSender<SupervisorMsg>,
    broadcast::Receiver<Signal>,
    watch::Receiver<AgentRecord>,
    std::path::PathBuf,
);

/// Claude's interrupt shape over `REPLAY_SCRIPT`, settled at its first Idle.
async fn spawn_replay_supervisor(label: &str) -> ReplayHarness {
    let mut harness = spawn_custom_supervisor(
        label,
        InterruptMethod::CustomBytes(&[0x1b]),
        false,
        false,
        Some(REPLAY_SCRIPT),
        false,
        Duration::from_secs(3600),
    )
    .await;
    drain_pending(&mut harness.2);
    wait_for_idle(&mut harness.2, Duration::from_secs(6)).await;
    harness
}

/// Every line `REPLAY_SCRIPT` received a submit for, in order.
fn submitted_lines(dir: &std::path::Path) -> Vec<String> {
    std::fs::read_to_string(dir.join("lines"))
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect()
}

/// A mid-turn tagged prompt the session log shows was written while a turn
/// runs; its receipt stays owed until the log shows the turn taking it in.
async fn submit_mid_turn(h: &ReplayHarness, text: &str, id: &str) {
    h.0.set_turn_in_progress(true);
    h.1.send(SupervisorMsg::Input {
        text: text.into(),
        triggering_event_id: Some(format!("event-{id}")),
        delivery_attempt_id: Some(id.into()),
    })
    .unwrap();
    let echo = format!("working: {text}");
    observe(&h.1, |s| s.screen.contains(&echo)).await;
}

/// The interrupt, then the interruption line it writes to the session log:
/// the only turn evidence a reset tailer accepts as proof of Idle.
async fn interrupt_and_log(h: &ReplayHarness) {
    interrupt_turn(&h.1).await;
    h.0.push_end();
}

async fn interrupt_turn(tx: &mpsc::UnboundedSender<SupervisorMsg>) {
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    tx.send(SupervisorMsg::Interrupt {
        expected_spawn_incarnation_id: None,
        expected_turn_epoch: None,
        reply: reply_tx,
    })
    .unwrap();
    assert_eq!(reply_rx.await.unwrap(), Ok(InterruptResult::Applied));
}

/// Waits for the post-interrupt Idle, then submits a follower. Anything
/// redelivered at that Idle reaches the CLI before the follower does.
async fn lines_through_follower(h: &mut ReplayHarness) -> Vec<String> {
    wait_for_idle(&mut h.2, Duration::from_secs(10)).await;
    h.1.send(SupervisorMsg::Input {
        text: "follower".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
    })
    .unwrap();
    observe(&h.1, |s| s.screen.contains("working: follower")).await;
    submitted_lines(&h.4)
}

/// Queued input the interrupted turn took in, followed by `between` and the
/// interrupt. Returns what reached the CLI through a follower sent at Idle.
async fn absorbed_then_interrupted(label: &str, between: Vec<TailerEntry>) -> Vec<String> {
    let mut h = spawn_replay_supervisor(label).await;
    submit_mid_turn(&h, "absorbed", "d-a").await;
    h.0.push_queued_consumed("absorbed");
    h.0.entries.lock().unwrap().extend(between);
    assert_eq!(
        next_input_sent(&mut h.2, Duration::from_secs(3)).await,
        Some("absorbed".to_string())
    );
    checkpoint(&h.1).await;
    assert!(h.3.borrow().pending_delivery_ids.is_empty());
    interrupt_and_log(&h).await;
    let lines = lines_through_follower(&mut h).await;
    no_matching_signal(&h.1, &mut h.2, |s| matches!(s, Signal::InputSent { .. })).await;
    lines
}

/// The interrupt ended the turn before the model said anything about the
/// queued prompt it took in, so the prompt is redelivered, once, without a
/// second receipt.
#[tokio::test]
async fn input_absorbed_unanswered_is_redelivered_after_interrupt() {
    completion::scoped(async {
        assert_eq!(
            absorbed_then_interrupted("replay-unanswered", Vec::new()).await,
            vec!["absorbed", "absorbed", "follower"]
        );
    })
    .await;
}

/// The poll the interrupt's reset is queued behind reads the interrupt marker:
/// it lands before that read runs. The marker still proves the interrupted
/// turn over, so Idle comes and the unanswered prompt is redelivered.
#[tokio::test]
async fn interrupt_marker_read_by_the_poll_ahead_of_the_reset_proves_idle() {
    completion::scoped(async {
        let mut h = spawn_replay_supervisor("replay-crossing-marker").await;
        submit_mid_turn(&h, "absorbed", "d-a").await;
        h.0.push_queued_consumed("absorbed");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("absorbed".to_string())
        );
        checkpoint(&h.1).await;
        let (entered, release) = h.0.hold_poll();
        tokio::time::timeout(Duration::from_secs(30), entered)
            .await
            .unwrap()
            .unwrap();
        interrupt_turn(&h.1).await;
        h.0.push_end();
        release.send(()).unwrap();
        assert_eq!(
            lines_through_follower(&mut h).await,
            vec!["absorbed", "absorbed", "follower"]
        );
        no_matching_signal(&h.1, &mut h.2, |s| matches!(s, Signal::InputSent { .. })).await;
    })
    .await;
}

#[tokio::test]
async fn input_answered_before_interrupt_is_not_redelivered() {
    completion::scoped(async {
        assert_eq!(
            absorbed_then_interrupted("replay-answered", vec![TailerEntry::AssistantOutput]).await,
            vec!["absorbed", "follower"]
        );
    })
    .await;
}

/// A `tool_result` that restores an older pending tool is tool output, not
/// model output.
#[tokio::test]
async fn restored_older_tool_does_not_answer_absorbed_input() {
    completion::scoped(async {
        let restored = TailerEntry::ToolActivity {
            activity: Some(unc_runtime::types::WorkingActivity::ToolCall("Bash".into())),
        };
        assert_eq!(
            absorbed_then_interrupted("replay-stacked-tools", vec![restored]).await,
            vec!["absorbed", "absorbed", "follower"]
        );
    })
    .await;
}

/// A `<synthetic>` assistant line (the quota banner) carries text the model
/// never produced.
#[tokio::test]
async fn synthetic_assistant_text_does_not_answer_absorbed_input() {
    completion::scoped(async {
        let banner = TailerEntry::AgentMessage {
            text: "You've hit your limit".into(),
        };
        assert_eq!(
            absorbed_then_interrupted("replay-synthetic", vec![banner]).await,
            vec!["absorbed", "absorbed", "follower"]
        );
    })
    .await;
}

/// The interrupt hands the turn to a prompt already in the native queue. The
/// absorbed prompt waits for that turn to start and goes in behind it.
#[tokio::test]
async fn native_queue_start_after_interrupt_redelivers_behind_it() {
    completion::scoped(async {
        let mut h = spawn_replay_supervisor("replay-behind-queued").await;
        submit_mid_turn(&h, "absorbed", "d-a").await;
        h.0.push_queued_consumed("absorbed");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("absorbed".to_string())
        );
        submit_mid_turn(&h, "queued", "d-q").await;
        interrupt_turn(&h.1).await;
        // The queued prompt's turn runs on; no Idle reads in between.
        h.0.set_turn_in_progress(true);
        checkpoint(&h.1).await;
        assert_eq!(submitted_lines(&h.4), vec!["absorbed", "queued"]);
        drain_pending(&mut h.2);
        h.0.push_start_of("queued");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("queued".to_string())
        );
        observe(&h.1, |s| s.screen.contains("working: absorbed")).await;
        assert_eq!(
            submitted_lines(&h.4),
            vec!["absorbed", "queued", "absorbed"]
        );
        no_matching_signal(&h.1, &mut h.2, |s| matches!(s, Signal::InputSent { .. })).await;
    })
    .await;
}

/// Signals queued on `sig` right now, without waiting for more.
fn queued_signals(sig: &mut broadcast::Receiver<Signal>) -> Vec<Signal> {
    let mut signals = Vec::new();
    loop {
        match sig.try_recv() {
            Ok(signal) => signals.push(signal),
            Err(broadcast::error::TryRecvError::Empty) => return signals,
            Err(error) => panic!("signal proof lost: {error}"),
        }
    }
}

fn published_idle(signals: &[Signal]) -> bool {
    signals.iter().any(|signal| {
        matches!(
            signal,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )
    })
}

fn working_after_epoch(signals: &[Signal], epoch: u64) -> bool {
    signals.iter().any(|signal| {
        matches!(
            signal,
            Signal::AgentStateChanged {
                new_state: AgentState::Working(_),
                turn_epoch: Some(e),
                ..
            } if *e > epoch
        )
    })
}

/// The interrupted turn's unanswered prompt is redelivered as the next turn
/// with no `Idle` between them, neither as a signal nor in the reconnect
/// snapshot. A repaint while the screen already reads idle and the turn's end
/// is not yet proven is where the snapshot would otherwise show it.
#[tokio::test]
async fn interrupted_absorbed_input_redelivers_without_idle_between() {
    completion::scoped(async {
        let mut h = spawn_replay_supervisor("replay-no-idle-between").await;
        submit_mid_turn(&h, "absorbed", "d-a").await;
        h.0.push_queued_consumed("absorbed");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("absorbed".to_string())
        );
        checkpoint(&h.1).await;
        let interrupted_epoch = h.3.borrow().last_turn_epoch;
        drain_pending(&mut h.2);

        interrupt_turn(&h.1).await;
        // The log has not proven the turn over: the debounced Idle waits.
        h.0.set_turn_in_progress(true);
        observe(&h.1, |o| o.detector_idle).await;
        h.1.send(SupervisorMsg::RawInput(vec![0x12])).unwrap();
        observe(&h.1, |o| {
            o.screen.contains("status: repaint") && o.detector_idle
        })
        .await;
        assert!(
            !matches!(h.3.borrow().state, AgentState::Idle),
            "the snapshot shows Idle while the redelivery is owed"
        );
        // A `status:` row reads busy; clear it before letting the turn end.
        h.1.send(SupervisorMsg::RawInput(vec![0x1b])).unwrap();
        observe(&h.1, |o| !o.screen.contains("status: repaint")).await;

        h.0.set_turn_in_progress(false);
        h.0.push_end();
        submitted_at_least(&h, 2).await;
        checkpoint(&h.1).await;
        assert_eq!(submitted_lines(&h.4), vec!["absorbed", "absorbed"]);
        let through_redelivery = queued_signals(&mut h.2);
        assert!(
            !published_idle(&through_redelivery),
            "{through_redelivery:#?}"
        );
        assert!(
            working_after_epoch(&through_redelivery, interrupted_epoch),
            "{through_redelivery:#?}"
        );
        wait_for_idle(&mut h.2, Duration::from_secs(10)).await;
    })
    .await;
}

/// A screen read before the interrupt sampled `Idle` into the status watch
/// while the absorbed prompt was unanswered but not yet owed. The interrupt
/// that makes it owed rewrites that snapshot before it replies, with no
/// later screen output needed.
#[tokio::test]
async fn interrupt_rewrites_an_idle_snapshot_sampled_before_the_replay_was_owed() {
    completion::scoped(async {
        let mut h = spawn_replay_supervisor("replay-idle-snapshot-before-interrupt").await;
        submit_mid_turn(&h, "absorbed", "d-a").await;
        h.0.push_queued_consumed("absorbed");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("absorbed".to_string())
        );
        // The log has not proven the turn over: the debounced Idle waits.
        h.0.set_turn_in_progress(true);
        observe(&h.1, |o| o.detector_idle).await;
        h.1.send(SupervisorMsg::RawInput(vec![0x12])).unwrap();
        observe(&h.1, |o| {
            o.screen.contains("status: repaint") && o.detector_idle
        })
        .await;
        assert_eq!(
            h.3.borrow().state,
            AgentState::Idle,
            "the repaint sampled the screen's Idle"
        );

        interrupt_turn(&h.1).await;
        assert!(
            !matches!(h.3.borrow().state, AgentState::Idle),
            "the snapshot kept the pre-interrupt Idle while the redelivery is owed"
        );
    })
    .await;
}

/// Input held behind a draft in the composer is cancelled before it is
/// typed. No turn started, so the snapshot returns to the settled `Idle` the
/// held input hid, and the wire repeats that `Idle`, with no screen output
/// needed.
#[tokio::test]
async fn cancelling_held_input_restores_the_idle_snapshot_it_hid() {
    completion::scoped(async {
        let mut h = spawn_custom_supervisor(
            "cancel-restores-idle-snapshot",
            InterruptMethod::CustomBytes(&[0x1b]),
            false,
            false,
            Some(REPLAY_SCRIPT),
            true,
            Duration::from_secs(3600),
        )
        .await;
        wait_for_idle(&mut h.2, Duration::from_secs(10)).await;
        h.1.send(SupervisorMsg::RawInput(b"draft".to_vec()))
            .unwrap();
        observe(&h.1, |o| {
            o.screen.contains("ready> draft") && o.detector_idle
        })
        .await;
        let mut status = h.3.clone();
        tokio::time::timeout(
            Duration::from_secs(30),
            status.wait_for(|record| record.state == AgentState::Idle),
        )
        .await
        .expect("the draft settles Idle")
        .unwrap();
        let settled_epoch = h.3.borrow().last_turn_epoch;

        h.1.send(SupervisorMsg::Input {
            text: "held".into(),
            triggering_event_id: None,
            delivery_attempt_id: Some("held".into()),
        })
        .unwrap();
        checkpoint(&h.1).await;
        assert_eq!(h.3.borrow().pending_delivery_ids, vec!["held"]);
        assert_eq!(h.3.borrow().state, AgentState::Working(None));
        drain_pending(&mut h.2);

        h.1.send(SupervisorMsg::CancelQueuedInput {
            delivery_attempt_id: "held".into(),
            spawn_incarnation_id: HARNESS_INCARNATION,
        })
        .unwrap();
        let o = checkpoint(&h.1).await;
        assert!(o.detector_idle && o.screen.contains("ready> draft"));
        assert!(h.3.borrow().pending_delivery_ids.is_empty());
        assert_eq!(h.3.borrow().last_turn_epoch, settled_epoch);
        assert!(submitted_lines(&h.4).is_empty());
        assert_eq!(
            h.3.borrow().state,
            AgentState::Idle,
            "the cancellation left the hidden Idle as Working"
        );
        // A control plane that reconnected while the input was held recorded
        // the snapshot's Working; the wire says Idle again.
        let after_cancel = queued_signals(&mut h.2);
        assert!(
            after_cancel
                .iter()
                .any(|s| matches!(s, Signal::InputDeliveryDropped { .. })),
            "{after_cancel:#?}"
        );
        assert!(published_idle(&after_cancel), "{after_cancel:#?}");
    })
    .await;
}

/// The interrupt hands the turn to a prompt in the native queue while the
/// screen already reads idle. That prompt's turn is running: its new epoch
/// is reported as `Working`, never as the screen's `Idle`.
#[tokio::test]
async fn interrupt_rollover_over_idle_screen_reports_working() {
    completion::scoped(async {
        let mut h = spawn_replay_supervisor("replay-rollover-idle-screen").await;
        submit_mid_turn(&h, "absorbed", "d-a").await;
        h.0.push_queued_consumed("absorbed");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("absorbed".to_string())
        );
        submit_mid_turn(&h, "queued", "d-q").await;
        observe(&h.1, |o| o.detector_idle).await;
        checkpoint(&h.1).await;
        let interrupted_epoch = h.3.borrow().last_turn_epoch;
        drain_pending(&mut h.2);

        interrupt_turn(&h.1).await;
        h.0.set_turn_in_progress(true);
        checkpoint(&h.1).await;
        let rollover = queued_signals(&mut h.2);
        assert!(!published_idle(&rollover), "{rollover:#?}");
        assert!(
            working_after_epoch(&rollover, interrupted_epoch),
            "{rollover:#?}"
        );
    })
    .await;
}

async fn submitted_at_least(h: &ReplayHarness, count: usize) {
    tokio::time::timeout(Duration::from_secs(30), async {
        while submitted_lines(&h.4).len() < count {
            checkpoint(&h.1).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("submitted only {:?}", submitted_lines(&h.4)));
}

/// A redelivery opens a turn of its own, and a second interrupt hands that
/// turn to another queued prompt before the model answers. The redelivery is
/// still owed and goes in again behind it.
#[tokio::test]
async fn redelivery_interrupted_in_its_own_turn_is_redelivered_again() {
    completion::scoped(async {
        let mut h = spawn_replay_supervisor("replay-twice").await;
        submit_mid_turn(&h, "absorbed", "d-a").await;
        h.0.push_queued_consumed("absorbed");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("absorbed".to_string())
        );
        interrupt_and_log(&h).await;
        // The redelivery follows the interrupted turn without an Idle; its
        // own turn starts as soon as it reaches the CLI.
        submitted_at_least(&h, 2).await;
        h.0.set_turn_in_progress(true);
        assert_eq!(submitted_lines(&h.4), vec!["absorbed", "absorbed"]);
        h.0.push_start_of("absorbed");
        checkpoint(&h.1).await;
        submit_mid_turn(&h, "queued", "d-q").await;
        interrupt_turn(&h.1).await;
        h.0.set_turn_in_progress(true);
        checkpoint(&h.1).await;
        drain_pending(&mut h.2);
        h.0.push_start_of("queued");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("queued".to_string())
        );
        submitted_at_least(&h, 4).await;
        assert_eq!(
            submitted_lines(&h.4),
            vec!["absorbed", "absorbed", "queued", "absorbed"]
        );
        no_matching_signal(&h.1, &mut h.2, |s| matches!(s, Signal::InputSent { .. })).await;
    })
    .await;
}

/// The consumption is read by a worker request the interrupt's reset has
/// already superseded. It keeps attribution: with model output after it the
/// delivery settles as read; without, it is redelivered under its own id. It
/// is never reaped as dropped.
#[tokio::test]
async fn consumption_read_across_the_interrupt_reset_keeps_attribution() {
    completion::scoped(async {
        for answered in [true, false] {
            let mut h = spawn_replay_supervisor(if answered {
                "crossing-answered"
            } else {
                "crossing-unanswered"
            })
            .await;
            submit_mid_turn(&h, "absorbed", "d-a").await;
            let (entered, release) = h.0.hold_poll();
            tokio::time::timeout(Duration::from_secs(30), entered)
                .await
                .unwrap()
                .unwrap();
            h.0.push_queued_consumed("absorbed");
            if answered {
                h.0.entries
                    .lock()
                    .unwrap()
                    .push_back(TailerEntry::AssistantOutput);
            }
            interrupt_turn(&h.1).await;
            release.send(()).unwrap();
            assert_eq!(
                next_input_sent(&mut h.2, Duration::from_secs(3)).await,
                Some("absorbed".to_string())
            );
            h.0.push_end();
            if answered {
                checkpoint(&h.1).await;
                assert!(h.3.borrow().pending_delivery_ids.is_empty());
                assert_eq!(
                    lines_through_follower(&mut h).await,
                    vec!["absorbed", "follower"]
                );
            } else {
                // The redelivery follows the interrupted turn without an
                // Idle; its own turn starts as soon as it reaches the CLI.
                submitted_at_least(&h, 2).await;
                h.0.set_turn_in_progress(true);
                checkpoint(&h.1).await;
                assert_eq!(submitted_lines(&h.4), vec!["absorbed", "absorbed"]);
                assert_eq!(h.3.borrow().pending_delivery_ids, vec!["d-a"]);
                drain_pending(&mut h.2);
                h.0.push_start_of("absorbed");
                let started = next_state_change(&mut h.2, Duration::from_secs(3)).await;
                assert_eq!(started.and_then(|s| s.1), Some("d-a".to_string()));
                assert!(h.3.borrow().pending_delivery_ids.is_empty());
            }
            assert!(
                !h.3.borrow()
                    .delivery_dispositions
                    .iter()
                    .any(|e| e.disposition == DeliveryDisposition::Dropped),
                "{:?}",
                h.3.borrow().delivery_dispositions
            );
            no_matching_signal(&h.1, &mut h.2, |s| {
                matches!(
                    s,
                    Signal::InputSent { .. } | Signal::InputDeliveryDropped { .. }
                )
            })
            .await;
        }
    })
    .await;
}

/// A native-wait interrupt ends the turn the same way: the reset lands before
/// the interruption record, so no `End` arrives, and the correction's turn is
/// the next thing the log shows. The absorbed prompt goes in behind it rather
/// than counting the correction's answer as its own.
#[tokio::test]
async fn native_wait_interrupt_redelivers_absorbed_input_behind_its_correction() {
    completion::scoped(async {
        let correction = unc_runtime::engine::messages::NATIVE_WAIT_CORRECTION;
        let mut h = spawn_replay_supervisor("replay-native-wait").await;
        submit_mid_turn(&h, "absorbed", "d-a").await;
        h.0.push_queued_consumed("absorbed");
        assert_eq!(
            next_input_sent(&mut h.2, Duration::from_secs(3)).await,
            Some("absorbed".to_string())
        );
        h.0.push_wait(WaitDecision::Interrupt);
        // The ESC repaints over the correction's echo; its submit is on record.
        submitted_at_least(&h, 2).await;
        // The correction's turn runs; no Idle reads in between.
        h.0.set_turn_in_progress(true);
        checkpoint(&h.1).await;
        assert_eq!(submitted_lines(&h.4), vec!["absorbed", correction]);
        h.0.push_start_of(correction);
        h.0.entries
            .lock()
            .unwrap()
            .push_back(TailerEntry::AssistantOutput);
        observe(&h.1, |s| s.screen.contains("working: absorbed")).await;
        assert_eq!(
            submitted_lines(&h.4),
            vec!["absorbed", correction, "absorbed"]
        );
        no_matching_signal(
            &h.1,
            &mut h.2,
            |s| matches!(s, Signal::InputSent { text, .. } if text == "absorbed"),
        )
        .await;
    })
    .await;
}

/// Queued text this runtime never wrote is not redelivered.
#[tokio::test]
async fn foreign_queued_text_is_not_redelivered_after_interrupt() {
    completion::scoped(async {
        let mut h = spawn_replay_supervisor("replay-foreign").await;
        submit_mid_turn(&h, "ours", "d-a").await;
        h.0.push_queued_consumed("<task-notification>done</task-notification>");
        checkpoint(&h.1).await;
        interrupt_and_log(&h).await;
        let lines = lines_through_follower(&mut h).await;
        assert_eq!(lines, vec!["ours", "follower"]);
    })
    .await;
}

/// A human runs a local slash command at the terminal. The CLI answers it on
/// screen and writes no transcript turn, so it takes an epoch the session log
/// never names. Returns after the debounced `Idle` that follows it.
async fn run_local_command(
    cmd: &mpsc::UnboundedSender<SupervisorMsg>,
    sig: &mut broadcast::Receiver<Signal>,
) {
    cmd.send(SupervisorMsg::RawInput(b"/context".to_vec()))
        .unwrap();
    observe(cmd, |s| s.screen.contains("ready> /context")).await;
    cmd.send(SupervisorMsg::RawInput(b"\r".to_vec())).unwrap();
    assert_eq!(
        next_input_sent(sig, Duration::from_secs(5)).await,
        Some("/context".to_string())
    );
    wait_for_idle(sig, Duration::from_secs(30)).await;
}

/// Every signal up to and including the next `Idle`.
async fn signals_through_idle(
    sig: &mut broadcast::Receiver<Signal>,
    deadline: Duration,
) -> Vec<Signal> {
    let end = tokio::time::Instant::now() + deadline;
    let mut signals = Vec::new();
    loop {
        let remaining = end.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "no Idle after {signals:?}");
        match tokio::time::timeout(remaining, sig.recv()).await {
            Ok(Ok(signal)) => {
                let idle = matches!(
                    signal,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                );
                signals.push(signal);
                if idle {
                    return signals;
                }
            }
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                panic!("signal proof lost after {signals:?}")
            }
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => {
                panic!("no Idle after {signals:?}")
            }
        }
    }
}

/// Deliver a tagged input whose turn the session log records, and require
/// that turn to confirm it: the receipt, the started delivery, and no drop
/// through the `Idle` that ends it.
async fn delivery_confirmed(
    tailer: &InjectableTailer,
    cmd: &mpsc::UnboundedSender<SupervisorMsg>,
    sig: &mut broadcast::Receiver<Signal>,
    status: &watch::Receiver<AgentRecord>,
    id: &str,
    turn_epoch: u64,
) {
    let text = format!("delivery {id}");
    let event = format!("event-{id}");
    cmd.send(SupervisorMsg::Input {
        text: text.clone(),
        triggering_event_id: Some(event.clone()),
        delivery_attempt_id: Some(id.to_string()),
    })
    .unwrap();
    checkpoint(cmd).await;
    tailer.push_start_of(&text);
    tailer.push_message("reply");
    tailer.push_end();
    let signals = signals_through_idle(sig, Duration::from_secs(30)).await;
    assert!(
        signals.iter().any(|s| matches!(
            s,
            Signal::InputSent {
                text: sent,
                triggering_event_id: Some(trigger),
                turn_epoch: Some(epoch),
                ..
            } if *sent == text && *trigger == event && *epoch == turn_epoch
        )),
        "the turn that took {id} in reports it: {signals:?}"
    );
    assert!(
        signals.iter().any(|s| matches!(
            s,
            Signal::AgentStateChanged {
                started_delivery_id: Some(started),
                ..
            } if started == id
        )),
        "the turn names {id} as started: {signals:?}"
    );
    assert!(
        !signals
            .iter()
            .any(|s| matches!(s, Signal::InputDeliveryDropped { .. })),
        "nothing is reaped: {signals:?}"
    );
    let record = status.borrow();
    assert!(record.pending_delivery_ids.is_empty());
    assert!(record
        .delivery_dispositions
        .iter()
        .any(|e| e.id == id && e.disposition == DeliveryDisposition::Started));
}

/// A local slash command as the human's first input takes the first epoch and
/// leaves no transcript turn. The next delivery's turn still belongs to the
/// epoch that delivery allocated, so it is confirmed rather than reaped.
#[tokio::test]
async fn first_local_command_leaves_the_next_delivery_confirmed() {
    completion::scoped(async {
        let (tailer, cmd, mut sig, status, _dir) = spawn_custom_supervisor(
            "local-command-first",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(INLINE_COMPOSER_SCRIPT),
            false,
            Duration::from_secs(3600),
        )
        .await;
        wait_for_idle(&mut sig, Duration::from_secs(30)).await;
        run_local_command(&cmd, &mut sig).await;
        delivery_confirmed(&tailer, &cmd, &mut sig, &status, "dream-1", 2).await;
    })
    .await;
}

/// The same after a transcribed turn: the local command's epoch is closed at
/// the `Idle` that follows it, so the cursor does not trail the supervisor by
/// one epoch from then on.
#[tokio::test]
async fn local_command_after_a_turn_leaves_the_next_delivery_confirmed() {
    completion::scoped(async {
        let (tailer, cmd, mut sig, status, _dir) = spawn_custom_supervisor(
            "local-command-after-turn",
            InterruptMethod::PtyInterrupt,
            false,
            false,
            Some(INLINE_COMPOSER_SCRIPT),
            false,
            Duration::from_secs(3600),
        )
        .await;
        wait_for_idle(&mut sig, Duration::from_secs(30)).await;
        delivery_confirmed(&tailer, &cmd, &mut sig, &status, "assignment-1", 1).await;
        run_local_command(&cmd, &mut sig).await;
        delivery_confirmed(&tailer, &cmd, &mut sig, &status, "dream-1", 3).await;
    })
    .await;
}
