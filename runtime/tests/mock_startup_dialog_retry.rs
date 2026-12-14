//! Retry a startup dialog if the CLI ignores the first answer.
//!
//! In the captured session, Claude painted the workspace-trust menu, took Down,
//! dropped the Enter, repainted the menu on its original option and then emitted
//! nothing for the rest of the session. The handler matched again and was
//! skipped, and no further PTY output ever arrived to re-examine it. The agent
//! sat in `starting` until a human noticed.
//!
//! So the mock here paints its dialog exactly ONCE and then goes quiet. It
//! swallows everything the supervisor types without echoing and without
//! repainting, which keeps the rendered screen byte-identical for the whole
//! window — the condition the retry gate requires, and the reason the count is
//! not printed until the window has closed. Printing it earlier would change the
//! screen and disarm the gate mid-test, so a supervisor that rebuilt its attempt
//! state every tick and typed forever would still have looked correct.

use std::sync::Arc;
use std::time::Duration;

use unc_runtime::adapter::{Adapter, DialogHandler};
use unc_runtime::engine::agent_supervisor::{
    StallPolicy, MAX_STARTUP_DIALOG_ATTEMPTS, STARTUP_DIALOG_RETRY_INTERVAL,
};
use unc_runtime::types::{AgentState, Signal, WorkingActivity};

#[path = "support/startup_dialog_harness.rs"]
mod harness;

use harness::{spawn_supervisor, ScriptedAdapter};

/// Paints the dialog once, then reads for `window_secs` without echoing or
/// repainting, and only then reports how many bytes it was sent.
fn frozen_dialog_script(window_secs: u64) -> String {
    format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
stty raw -echo 2>/dev/null || true
printf 'Trust this workspace?\r\n1. Yes\r\n2. No\r\n'
buf=""
# Integer timeout only: macOS ships bash 3.2, whose `read` rejects a fractional
# `-t` outright, which would skip the loop and report 0 no matter what arrived.
deadline=$((SECONDS + {window_secs}))
while [ "$SECONDS" -lt "$deadline" ]; do
  if IFS= read -r -n1 -t 1 ch; then
    buf="${{buf}}${{ch}}"
  fi
done
printf 'count: %s\r\n' "${{#buf}}"
printf 'ready> \r\n'
sleep 2
"#
    )
}

#[tokio::test]
async fn startup_dialog_answer_is_retried_on_a_frozen_screen_and_stops_at_the_cap() {
    // Two intervals of headroom past the cap, so a supervisor that kept going
    // would overshoot rather than merely finish late.
    let window = STARTUP_DIALOG_RETRY_INTERVAL * (MAX_STARTUP_DIALOG_ATTEMPTS + 2);
    let adapter: Arc<dyn Adapter> = Arc::new(ScriptedAdapter {
        script: frozen_dialog_script(window.as_secs() + 1),
        startup: vec![DialogHandler {
            detect: vec!["trust this workspace?", "1. yes", "2. no"],
            live_lines: vec![],
            last_line: None,
            response: b"1",
            label: "startup trust dialog",
            error: None,
        }],
    });

    // The stall watchdog must not fire inside this test's window; it has its own
    // target.
    let stall = StallPolicy {
        after_spawn: Duration::from_secs(3600),
        quiet: Duration::from_secs(3600),
        turn_quiet: Duration::from_secs(3600),
        ..StallPolicy::default()
    };
    let (agent_id, mut sig, _dir) = spawn_supervisor(adapter, "startup-dialog-retry", stall).await;

    let mut count: Option<u32> = None;
    let deadline = tokio::time::Instant::now() + window + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(250), sig.recv()).await {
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
        Some(MAX_STARTUP_DIALOG_ATTEMPTS),
        "a frozen startup dialog must be re-answered up to the cap and then left alone \
         (pre-fix this was 1, and an uncapped retry would exceed it)"
    );
}
