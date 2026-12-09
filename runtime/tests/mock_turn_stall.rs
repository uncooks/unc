//! The mid-turn wedge watchdog.
//!
//! Claude's removal circuit breaker prompts even under `bypassPermissions`, and
//! an unanswered prompt emits nothing. In one recording the agent sat in
//! `Working(ToolCall("Bash"))` on one for ~57 minutes with nothing in the UI:
//! `AgentInactivityObserved` reduces to a no-op in the control plane, and the
//! startup-stall watchdog is gated on `!first_idle_seen`, so it only ever sees a
//! spawn that never came up.
//!
//! The other half of these tests is the false positive that makes a watchdog
//! worse than nothing. A backgrounded shell, monitor or agent keeps the parser
//! out of `Idle` with a quiet PTY BY DESIGN, and already has its own recovery in
//! the 300 s `background_tasks_nudge`. Reporting those as stalled would pre-empt
//! it by three minutes and paint a red dot on a healthy agent.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use unc_runtime::adapter::{Adapter, ComposerState, ScreenParser};
use unc_runtime::engine::agent_supervisor::StallPolicy;
use unc_runtime::types::{AgentError, AgentErrorKind, AgentState, Signal};

#[path = "support/startup_dialog_harness.rs"]
mod harness;

use harness::{spawn_supervisor, ScriptedAdapter, StartupTestScreenParser};

/// Real threshold is 120 s. `after_spawn`/`quiet` are pushed out of reach so a
/// startup stall cannot be mistaken for the thing under test.
fn fast_policy() -> StallPolicy {
    StallPolicy {
        after_spawn: Duration::from_secs(3600),
        quiet: Duration::from_secs(3600),
        turn_quiet: Duration::from_secs(2),
        ..StallPolicy::default()
    }
}

/// Reaches a prompt, starts a turn, then freezes on an unanswered prompt —
/// the 2633 shape. The clear is what takes `ready>` off the screen, so the
/// parser reads the session as working rather than idle.
const WEDGED_TURN_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
sleep 1
printf '\033[2J\033[H'
printf ' Run shell command\r\n'
printf ' Dangerous rm operation on statically-unresolvable target: /repo/*\r\n'
printf ' Do you want to proceed?\r\n'
printf ' 1. Yes\r\n   2. No\r\n'
# Swallow keystrokes without reacting: nothing repaints, nothing is emitted.
while IFS= read -r -n1 -t 1 ch; do :; done
sleep 30
"#;

/// A human typing into the PTY viewer, then pausing to think. Claude holds a
/// non-empty composer out of `Idle`, so the echo of their own keystrokes is the
/// last activity and the state is `Working(None)`: by the clock alone this is
/// identical to a wedge.
const UNSUBMITTED_DRAFT_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
sleep 1
printf '\033[2J\033[H'
printf 'compose> rebase onto main and re-run the\r\n'
while IFS= read -r -n1 -t 1 ch; do :; done
sleep 30
"#;

/// Backgrounded shells/monitors: the `⏵ … to manage` indicator, a quiet PTY,
/// and an agent that is not wedged at all.
const BACKGROUND_TASKS_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
sleep 1
printf '\033[2J\033[H'
printf '● Started the dev server in the background.\r\n'
printf '──────────────────────────────\r\n'
printf '\r\n'
printf '──────────────────────────────\r\n'
printf '\xe2\x8f\xb5\xe2\x8f\xb5 2 background tasks \xe2\x86\x93 to manage\r\n'
while IFS= read -r -n1 -t 1 ch; do :; done
sleep 30
"#;

/// A backgrounded `Agent(...)` subagent. Unlike shells it raises no
/// "to manage" indicator, which is why the supervisor has to ask twice.
const BACKGROUND_AGENT_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
sleep 1
printf '\033[2J\033[H'
printf '\xe2\x9c\xbb Waiting for 1 background agent to finish\r\n'
printf '──────────────────────────────\r\n'
printf '\r\n'
printf '──────────────────────────────\r\n'
printf '\xe2\x8f\xb5\xe2\x8f\xb5 bypass permissions on (shift+tab to cycle)\r\n'
while IFS= read -r -n1 -t 1 ch; do :; done
sleep 30
"#;

/// A background subagent's permission prompt that no runtime dialog handler
/// answers, drawn while that subagent still counts as running. The recorded
/// shape from `claude_cd_write_permission_dialog`, minus the command body, with
/// the footer wrapped the way a narrow terminal viewer draws it.
const BACKGROUND_PERMISSION_PROMPT_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
sleep 1
printf '\033[2J\033[H'
printf '\xe2\x9c\xbb Waiting for 1 background agent to finish\r\n'
printf '──────────────────────────────\r\n'
printf ' Bash command \xc2\xb7 from the general-purpose agent\r\n'
printf ' Run shell command\r\n'
printf ' \xe2\x94\x82 Some future guard - manual approval required\r\n'
printf ' Do you want to proceed?\r\n'
printf ' 1. Yes\r\n   2. No\r\n'
printf ' Esc to cancel \xc2\xb7 Tab to amend \xc2\xb7 ctrl+x ctrl+k twice\r\n'
printf ' to stop background agents\r\n'
while IFS= read -r -n1 -t 1 ch; do :; done
sleep 30
"#;

/// The harness parser, taught to recognise background work.
///
/// It borrows Claude's own predicates rather than restating them: the point of
/// these tests is that the SUPERVISOR asks the adapter and skips the report, and
/// a second copy of the indicator strings here would pass even if Claude's
/// stopped matching. The predicates themselves are covered in `claude.rs`.
struct ObservationGap {
    entered: AtomicBool,
    resumed: Mutex<Option<std::time::Instant>>,
}

struct BackgroundAwareParser(Box<dyn ScreenParser>, Option<Arc<ObservationGap>>);

impl BackgroundAwareParser {
    fn new(gap: Option<Arc<ObservationGap>>) -> Self {
        Self(unc_runtime::adapter::ClaudeAdapter.screen_parser(), gap)
    }
}

impl ScreenParser for BackgroundAwareParser {
    fn is_idle(&self, content: &str) -> bool {
        if let Some(gap) = &self.1 {
            if content.contains("pause-watch") && !gap.entered.swap(true, Ordering::SeqCst) {
                // Pause the observing loop while the PTY reader continues buffering output.
                std::thread::sleep(Duration::from_secs(3));
                *gap.resumed.lock().unwrap() = Some(std::time::Instant::now());
            }
        }
        content.lines().any(|l| l.trim().starts_with("ready>"))
    }

    fn classify_error(&self, _line: &str) -> Option<AgentError> {
        None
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

    fn detect_background_tasks(&self, screen: &str) -> bool {
        self.0.detect_background_tasks(screen)
    }

    fn detect_background_agent(&self, screen: &str) -> bool {
        self.0.detect_background_agent(screen)
    }

    fn pending_permission_prompt(&self, screen: &str) -> Option<String> {
        self.0.pending_permission_prompt(screen)
    }

    fn composer_state(&self, screen: &vt100::Screen) -> ComposerState {
        StartupTestScreenParser.composer_state(screen)
    }
}

/// `ScriptedAdapter` with the background-aware parser swapped in.
struct BackgroundAdapter(ScriptedAdapter, Option<Arc<ObservationGap>>);

#[async_trait::async_trait]
impl Adapter for BackgroundAdapter {
    fn name(&self) -> &str {
        self.0.name()
    }
    fn capabilities(&self) -> unc_runtime::adapter::AdapterCapabilities {
        self.0.capabilities()
    }
    async fn configure_mcp(
        &self,
        worktree: &std::path::Path,
        config: &unc_runtime::types::McpConfig,
    ) -> unc_runtime::types::Result<()> {
        self.0.configure_mcp(worktree, config).await
    }
    fn build_command(
        &self,
        config: &unc_runtime::types::SpawnConfig,
        scratch_dir: &std::path::Path,
        session_id: Option<&str>,
    ) -> (String, Vec<String>) {
        self.0.build_command(config, scratch_dir, session_id)
    }
    fn prompt_patterns(&self) -> Vec<unc_runtime::adapter::PromptPattern> {
        self.0.prompt_patterns()
    }
    fn format_input(&self, text: &str) -> String {
        self.0.format_input(text)
    }
    fn interrupt_method(&self) -> unc_runtime::adapter::InterruptMethod {
        self.0.interrupt_method()
    }
    fn stop_method(&self) -> unc_runtime::adapter::StopMethod {
        self.0.stop_method()
    }
    fn screen_parser(&self) -> Box<dyn ScreenParser> {
        Box::new(BackgroundAwareParser::new(self.1.clone()))
    }
}

fn scripted(script: &str) -> ScriptedAdapter {
    ScriptedAdapter {
        script: script.to_string(),
        startup: Vec::new(),
    }
}

/// The first `Errored` state the agent reports within `window`.
async fn first_error(
    sig: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &unc_runtime::types::AgentId,
    window: Duration,
) -> Option<AgentError> {
    let deadline = tokio::time::Instant::now() + window;
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(Signal::AgentStateChanged {
            agent_id: a,
            new_state: AgentState::Errored(error),
            ..
        })) = tokio::time::timeout(Duration::from_millis(250), sig.recv()).await
        {
            if &a == agent_id {
                return Some(error);
            }
        }
    }
    None
}

#[tokio::test]
async fn a_turn_frozen_on_an_unanswered_prompt_is_reported() {
    let adapter: Arc<dyn Adapter> = Arc::new(BackgroundAdapter(scripted(WEDGED_TURN_SCRIPT), None));
    let (agent_id, mut sig, _dir) =
        spawn_supervisor(adapter, "turn-stall-wedged", fast_policy()).await;

    let error = first_error(&mut sig, &agent_id, Duration::from_secs(15))
        .await
        .expect("a frozen turn must report itself errored");

    assert_eq!(error.kind, AgentErrorKind::Unknown);
    assert_eq!(error.provider_code.as_deref(), Some("turn_stalled"));
    let message = error.message.unwrap_or_default();
    assert!(
        message.contains("silent"),
        "the message is what the sidebar tooltip renders: {message}"
    );
}

#[tokio::test]
async fn an_unanswered_permission_prompt_is_reported_even_with_a_background_agent() {
    let adapter: Arc<dyn Adapter> = Arc::new(BackgroundAdapter(
        scripted(BACKGROUND_PERMISSION_PROMPT_SCRIPT),
        None,
    ));
    let (agent_id, mut sig, _dir) =
        spawn_supervisor(adapter, "turn-stall-permission-prompt", fast_policy()).await;

    let error = first_error(&mut sig, &agent_id, Duration::from_secs(15))
        .await
        .expect("a prompt blocks its caller until a human answers; the quiet is not benign");

    assert_eq!(error.kind, AgentErrorKind::PermissionPrompt);
    assert_eq!(error.provider_code.as_deref(), Some("turn_stalled"));
    assert_eq!(
        error.message.as_deref(),
        Some("Bash command · from the general-purpose agent: Some future guard - manual approval required"),
        "the message names the prompt the user has to answer"
    );
}

#[tokio::test]
async fn an_unsubmitted_draft_is_not_a_stalled_turn() {
    let adapter: Arc<dyn Adapter> =
        Arc::new(BackgroundAdapter(scripted(UNSUBMITTED_DRAFT_SCRIPT), None));
    let (agent_id, mut sig, _dir) =
        spawn_supervisor(adapter, "turn-stall-draft", fast_policy()).await;

    let error = first_error(&mut sig, &agent_id, Duration::from_secs(10)).await;

    assert!(
        error.is_none(),
        "a human is at the keyboard mid-draft; erroring the agent under their cursor is the worst answer: {error:?}"
    );
}

#[tokio::test]
async fn background_tasks_are_quiet_on_purpose() {
    let adapter: Arc<dyn Adapter> =
        Arc::new(BackgroundAdapter(scripted(BACKGROUND_TASKS_SCRIPT), None));
    let (agent_id, mut sig, _dir) =
        spawn_supervisor(adapter, "turn-stall-background-tasks", fast_policy()).await;

    let error = first_error(&mut sig, &agent_id, Duration::from_secs(10)).await;

    assert!(
        error.is_none(),
        "a backgrounded shell already has the 300s nudge; the watchdog must not pre-empt it: {error:?}"
    );
}

#[tokio::test]
async fn a_background_agent_is_quiet_on_purpose() {
    let adapter: Arc<dyn Adapter> =
        Arc::new(BackgroundAdapter(scripted(BACKGROUND_AGENT_SCRIPT), None));
    let (agent_id, mut sig, _dir) =
        spawn_supervisor(adapter, "turn-stall-background-agent", fast_policy()).await;

    let error = first_error(&mut sig, &agent_id, Duration::from_secs(10)).await;

    assert!(
        error.is_none(),
        "a backgrounded subagent raises no 'to manage' indicator, which is the case that needs the second check: {error:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loop_gap_and_buffered_repaint_require_observed_silence_before_stall() {
    let gap = Arc::new(ObservationGap {
        entered: AtomicBool::new(false),
        resumed: Mutex::new(None),
    });
    let script = r#"#!/usr/bin/env bash
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
sleep 1
printf '\033[2J\033[Hpause-watch\r\n'
sleep 1
printf 'buffered turn repaint\r\n'
sleep 30
"#;
    let adapter: Arc<dyn Adapter> =
        Arc::new(BackgroundAdapter(scripted(script), Some(gap.clone())));
    let (agent_id, mut sig, _dir) =
        spawn_supervisor(adapter, "turn-stall-loop-gap", fast_policy()).await;
    let error = first_error(&mut sig, &agent_id, Duration::from_secs(15))
        .await
        .expect("fully observed silence must eventually report");
    assert_eq!(error.provider_code.as_deref(), Some("turn_stalled"));
    let resumed = gap
        .resumed
        .lock()
        .unwrap()
        .expect("observation loop must pause");
    assert!(
        resumed.elapsed() >= fast_policy().turn_quiet,
        "buffered output or elapsed unobserved time cannot authorize a stall"
    );
}
