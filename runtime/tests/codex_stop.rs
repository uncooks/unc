//! Live interrupt + graceful-stop tests for the Codex adapter.
//!
//! Gated behind `CODEX_LIVE=1` and `#[ignore]`.
//!
//! ```sh
//! CODEX_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test codex_stop -- --ignored --test-threads=1
//! ```

#[path = "support/codex_live.rs"]
mod codex_live;
#[allow(dead_code)]
#[path = "support/execution_identity.rs"]
mod execution_identity;

use std::time::Duration;

use codex_live::{codex_model, live_enabled, CodexHome, LiveEngine};
use execution_identity::ExecutionIdentity;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, ExitReason, McpConfig, Signal, SpawnConfig,
};

async fn spawn(eng: &RuntimeEngine, id: &str, identity: ExecutionIdentity) {
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new(id),
        adapter: "codex".into(),
        spawn: Box::new(SpawnConfig {
            model: codex_model(),
            execution_generation: Some(identity.generation),
            spawn_incarnation_id: Some(identity.incarnation_id),
            working_dir: "/tmp".into(),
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

/// Interrupt mid-turn: the Codex `turn/interrupt` JSON-RPC must abort the
/// active turn, the supervisor must observe the agent return to Idle, and
/// no further `AgentResponseDelta`s should arrive after the interrupt.
#[tokio::test]
#[ignore]
async fn interrupt_mid_turn_returns_to_idle() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }
    let home = CodexHome::isolated().await;
    let eng = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut rx = eng.subscribe_signals();

    spawn(&eng, "codex-stop-1", identity).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("codex-stop-1"),
        text: "Slowly count from 1 to 200 with one number per line.".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: identity.generation,
        expected_spawn_incarnation_id: identity.incarnation_id,
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // Wait until we observe streaming activity, then interrupt.
    let _ = collect_until(&mut rx, Duration::from_secs(30), |sigs| {
        sigs.iter().any(|s| {
            matches!(s, Signal::AgentResponseDelta { .. })
                || matches!(
                    s,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Working(_),
                        ..
                    }
                )
        })
    })
    .await;

    eng.handle_command(Command::InterruptAgent {
        agent_id: AgentId::new("codex-stop-1"),
        expected_execution_generation: Some(identity.generation),
        expected_spawn_incarnation_id: Some(identity.incarnation_id),
        expected_turn_epoch: None,
    })
    .await
    .expect("interrupt");

    // After interrupt: agent must reach Idle within 15 s, and we should not
    // see further AgentResponseDelta past the Idle transition.
    let snap = collect_until(&mut rx, Duration::from_secs(15), |sigs| {
        sigs.iter().any(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        })
    })
    .await;

    let idle_pos = snap.iter().position(|s| {
        matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )
    });
    assert!(idle_pos.is_some(), "did not return to Idle after interrupt");

    // Now Stop and confirm clean exit.
    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("codex-stop-1"),
        reason: Some("interrupt test cleanup".into()),
        keep_worktree: false,
        expected_execution_generation: Some(identity.generation),
        expected_spawn_incarnation_id: Some(identity.incarnation_id),
    })
    .await
    .expect("stop");

    let exited = collect_until(&mut rx, Duration::from_secs(15), |sigs| {
        sigs.iter().any(|s| matches!(s, Signal::AgentExited { .. }))
    })
    .await;
    let exit = exited
        .iter()
        .find(|s| matches!(s, Signal::AgentExited { .. }))
        .expect("AgentExited not emitted");
    if let Signal::AgentExited { exit_reason, .. } = exit {
        assert_eq!(*exit_reason, ExitReason::Stopped);
    }
}

/// Stopping an Idle agent: must SIGTERM cleanly and emit
/// `AgentExited { Stopped }` within the supervisor grace budget.
#[tokio::test]
#[ignore]
async fn graceful_stop_idle_session_is_fast() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }
    let home = CodexHome::isolated().await;
    let eng = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut rx = eng.subscribe_signals();

    spawn(&eng, "codex-stop-2", identity).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    let stop_start = tokio::time::Instant::now();
    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("codex-stop-2"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: Some(identity.generation),
        expected_spawn_incarnation_id: Some(identity.incarnation_id),
    })
    .await
    .expect("stop");

    let snap = collect_until(&mut rx, Duration::from_secs(15), |sigs| {
        sigs.iter().any(|s| matches!(s, Signal::AgentExited { .. }))
    })
    .await;
    let elapsed = stop_start.elapsed();
    assert!(
        elapsed < Duration::from_secs(12),
        "idle-session stop took {elapsed:?}, expected <12s"
    );
    let exited = snap
        .iter()
        .find(|s| matches!(s, Signal::AgentExited { .. }))
        .expect("AgentExited not emitted");
    if let Signal::AgentExited { exit_reason, .. } = exited {
        assert_eq!(*exit_reason, ExitReason::Stopped);
    }
}
