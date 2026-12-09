//! The startup-stall watchdog.
//!
//! In the recorded session, the PTY went silent 0.5 s after spawn. Nothing
//! reported it: the control plane's only action on `AgentInactivityObserved` is
//! force-stopping an agent already asked to shut down, its lifecycle event
//! reduces to a no-op, and its transcript row is verbose-only. So the agent read
//! as a healthy `starting` row for as long as anyone cared to look.
//!
//! The watchdog turns that into an ordinary `Errored` transition, which the
//! control plane already renders — red task dot, `recovery` attention, a status
//! line, a transcript row, and the message in the sidebar tooltip.

use std::sync::Arc;
use std::time::Duration;

use unc_runtime::adapter::{Adapter, DialogHandler};
use unc_runtime::engine::agent_supervisor::StallPolicy;
use unc_runtime::types::{AgentError, AgentErrorKind, AgentState, Signal};

#[path = "support/startup_dialog_harness.rs"]
mod harness;

use harness::{spawn_supervisor, ScriptedAdapter};

/// Real thresholds are 45 s / 30 s. A test does not get to spend that.
fn fast_policy() -> StallPolicy {
    StallPolicy {
        after_spawn: Duration::from_secs(2),
        quiet: Duration::from_secs(1),
        // Out of reach: these cases are about a spawn that never reached a
        // prompt, which the turn watchdog does not cover anyway.
        turn_quiet: Duration::from_secs(3600),
        ..StallPolicy::default()
    }
}

/// Paints a dialog the supervisor cannot get past, then goes silent.
const WEDGED_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'Trust this workspace?\r\n1. Yes\r\n2. No\r\n'
# Swallow every keystroke without reacting: the dialog never clears and the
# screen never changes, which is exactly how agent 2652 sat.
while IFS= read -r -n1 -t 1 ch; do :; done
sleep 20
"#;

/// Reaches a prompt promptly, then sits quiet like any idle agent.
const HEALTHY_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'ready> \r\n'
sleep 20
"#;

fn wedged_handler() -> DialogHandler {
    DialogHandler {
        detect: vec!["trust this workspace?", "1. yes", "2. no"],
        live_lines: vec![],
        last_line: None,
        response: b"1",
        label: "startup trust dialog",
        error: None,
    }
}

/// Collect the first `Errored` state the agent reports, within `window`.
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
async fn a_spawn_that_never_reaches_a_prompt_is_reported() {
    let adapter: Arc<dyn Adapter> = Arc::new(ScriptedAdapter {
        script: WEDGED_SCRIPT.to_string(),
        startup: vec![wedged_handler()],
    });
    let (agent_id, mut sig, _dir) =
        spawn_supervisor(adapter, "startup-stall-wedged", fast_policy()).await;

    let error = first_error(&mut sig, &agent_id, Duration::from_secs(12))
        .await
        .expect("a wedged spawn must report itself errored");

    assert_eq!(error.kind, AgentErrorKind::Unknown);
    assert_eq!(error.provider_code.as_deref(), Some("startup_stalled"));
    let message = error.message.unwrap_or_default();
    assert!(
        message.contains("startup trust dialog"),
        "the message is what the sidebar tooltip renders, so it must name the cause: {message}"
    );
}

#[tokio::test]
async fn an_agent_that_reached_its_prompt_is_left_alone() {
    let adapter: Arc<dyn Adapter> = Arc::new(ScriptedAdapter {
        script: HEALTHY_SCRIPT.to_string(),
        startup: vec![wedged_handler()],
    });
    let (agent_id, mut sig, _dir) =
        spawn_supervisor(adapter, "startup-stall-healthy", fast_policy()).await;

    let error = first_error(&mut sig, &agent_id, Duration::from_secs(8)).await;

    assert!(
        error.is_none(),
        "an idle agent is quiet on purpose; the watchdog must not fire on it: {error:?}"
    );
}
