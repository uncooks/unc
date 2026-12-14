//! Live graceful-stop tests for the OpenCode adapter (spec §3 Graceful
//! stop). Verifies the `/abort` → wait-for-idle → `/instance/dispose` →
//! SIGTERM sequence end-to-end against a real `opencode serve`.
//!
//! Gated behind `OPENCODE_LIVE=1` and `#[ignore]`.
//!
//! Run locally:
//!
//! ```sh
//! OPENCODE_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test opencode_stop -- --ignored --test-threads=1
//! ```

use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, ExitReason, McpConfig, Signal, SpawnConfig,
};

fn live_enabled() -> bool {
    std::env::var("OPENCODE_LIVE").ok().as_deref() == Some("1")
}

async fn spawn(eng: &RuntimeEngine, id: &str) {
    let wd = tempfile::tempdir().unwrap().keep();
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new(id),
        adapter: "opencode".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: wd,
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
    })
    .await
    .expect("SpawnAgent");
}

async fn wait_idle(rx: &mut tokio::sync::broadcast::Receiver<Signal>, deadline: Duration) -> bool {
    let stop = tokio::time::Instant::now() + deadline;
    while tokio::time::Instant::now() < stop {
        match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => return true,
            Ok(Ok(Signal::SpawnFailed { error, .. })) => panic!("SpawnFailed: {error}"),
            _ => {}
        }
    }
    false
}

async fn collect_until<F>(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    deadline: Duration,
    mut done: F,
) -> Vec<Signal>
where
    F: FnMut(&[Signal]) -> bool,
{
    let stop = tokio::time::Instant::now() + deadline;
    let mut out: Vec<Signal> = Vec::new();
    while tokio::time::Instant::now() < stop {
        match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            Ok(Ok(sig)) => {
                out.push(sig);
                if done(&out) {
                    return out;
                }
            }
            Ok(Err(_)) => return out,
            Err(_) => {}
        }
    }
    out
}

/// Stop a busy agent: the supervisor must hit `/abort`, observe the
/// session transitioning to idle, run `/instance/dispose`, then SIGTERM the
/// process group. The wire-visible proof: `AgentStateChanged { Idle }`
/// arrives BEFORE `AgentExited { Stopped }`, and the whole sequence
/// finishes well under the 5s+5s+5s ceiling (15s grace cap).
#[tokio::test]
#[ignore]
async fn graceful_stop_returns_to_idle_then_exits() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();

    spawn(&eng, "gs-1").await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    // Issue a long prompt so we Stop while busy.
    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("gs-1"),
        text: "Write a careful 250-word essay on the history of clocks. Take your time.".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // Wait until we observe Working — that's our signal that the request
    // is actually in flight server-side.
    let _ = collect_until(&mut rx, Duration::from_secs(30), |sigs| {
        sigs.iter().any(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(_),
                    ..
                }
            )
        })
    })
    .await;

    let stop_start = tokio::time::Instant::now();
    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("gs-1"),
        reason: Some("graceful stop test".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop");

    // Total budget: 5s abort-wait + 5s dispose + 5s SIGTERM grace = 15s
    // worst case. Cap at 25s to allow some slack for the model's last byte
    // to flush.
    let snap = collect_until(&mut rx, Duration::from_secs(25), |sigs| {
        sigs.iter().any(|s| matches!(s, Signal::AgentExited { .. }))
    })
    .await;

    let elapsed = stop_start.elapsed();
    assert!(
        elapsed < Duration::from_secs(20),
        "graceful stop took {elapsed:?}, exceeded budget"
    );

    // Pull the order of state-change events for the assertion message.
    let states: Vec<_> = snap
        .iter()
        .filter_map(|s| match s {
            Signal::AgentStateChanged { new_state, .. } => Some(new_state.clone()),
            // A synthetic marker so the exit lands in the same ordered list
            // as the state changes; the message field is the only carrier now
            // that the kind vocabulary is closed.
            Signal::AgentExited { exit_reason, .. } => {
                Some(AgentState::Errored(unc_runtime::types::AgentError {
                    kind: unc_runtime::types::AgentErrorKind::Unknown,
                    provider_code: None,
                    message: Some(format!("__exit__:{exit_reason:?}")),
                }))
            }
            _ => None,
        })
        .collect();

    // Find the index of the first Idle after the Stop request was sent and
    // the index of the AgentExited signal. Idle must precede the exit.
    let idle_idx = states.iter().position(|s| matches!(s, AgentState::Idle));
    let exited = snap
        .iter()
        .find(|s| matches!(s, Signal::AgentExited { .. }))
        .expect("AgentExited not emitted");
    let exit_reason = match exited {
        Signal::AgentExited { exit_reason, .. } => exit_reason.clone(),
        _ => unreachable!(),
    };
    assert_eq!(
        exit_reason,
        ExitReason::Stopped,
        "exit reason must be Stopped (Error indicates crash, not graceful stop)"
    );
    assert!(
        idle_idx.is_some(),
        "expected AgentStateChanged{{Idle}} from abort-wait before exit; got states: {states:?}"
    );
}

/// Stopping an agent that's already Idle (nothing in flight) must still
/// run the abort + dispose + SIGTERM sequence cleanly without dragging the
/// idle-wait deadline.
#[tokio::test]
#[ignore]
async fn graceful_stop_idle_session_is_fast() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();

    spawn(&eng, "gs-2").await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    let stop_start = tokio::time::Instant::now();
    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("gs-2"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop");

    let snap = collect_until(&mut rx, Duration::from_secs(15), |sigs| {
        sigs.iter().any(|s| matches!(s, Signal::AgentExited { .. }))
    })
    .await;
    let elapsed = stop_start.elapsed();

    // Idle-wait should short-circuit; the cap is dispose (5s) + SIGTERM
    // grace (5s) = 10s. Most runs complete in 1-2s.
    assert!(
        elapsed < Duration::from_secs(12),
        "idle-session graceful stop took {elapsed:?}, expected <12s"
    );

    let exited = snap
        .iter()
        .find(|s| matches!(s, Signal::AgentExited { .. }))
        .expect("AgentExited not emitted");
    if let Signal::AgentExited { exit_reason, .. } = exited {
        assert_eq!(*exit_reason, ExitReason::Stopped);
    }
}
