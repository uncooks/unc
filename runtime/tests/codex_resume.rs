//! End-to-end Codex session-resume test.
//!
//! Gated behind `CODEX_LIVE=1` and `#[ignore]`. Verifies that the second
//! spawn with `session_id: Some(tid)` rejoins the prior thread via
//! `thread/resume` and the agent can reference earlier context.
//!
//! ```sh
//! CODEX_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test codex_resume -- --ignored
//! ```
//!
//! Prerequisite: `codex` on PATH and a logged-in account. The test copies
//! the host's Codex credentials into a temporary `CODEX_HOME`, so both runs
//! write their thread state there.

#[path = "support/codex_live.rs"]
mod codex_live;
#[allow(dead_code)]
#[path = "support/execution_identity.rs"]
mod execution_identity;

use std::time::Duration;

use codex_live::{codex_model, live_enabled, CodexHome, LiveEngine};
use execution_identity::ExecutionIdentity;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig};

async fn spawn_with_session(
    eng: &RuntimeEngine,
    id: &str,
    identity: ExecutionIdentity,
    session_id: Option<String>,
) {
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new(id),
        adapter: "codex".into(),
        spawn: Box::new(SpawnConfig {
            model: codex_model(),
            execution_generation: Some(identity.generation),
            spawn_incarnation_id: Some(identity.incarnation_id),
            // Repo-less spawns run in the agent's scratch workspace, which is
            // stable across both runs.
            working_dir: "/tmp".into(),
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        initial_prompt: None,
        session_id,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn codex");
}

async fn await_idle(rx: &mut tokio::sync::broadcast::Receiver<Signal>, deadline: Duration) {
    let stop = tokio::time::Instant::now() + deadline;
    while tokio::time::Instant::now() < stop {
        if let Ok(Ok(Signal::AgentStateChanged {
            new_state: AgentState::Idle,
            ..
        })) = tokio::time::timeout(Duration::from_millis(300), rx.recv()).await
        {
            return;
        }
    }
    panic!("did not reach Idle within {deadline:?}");
}

async fn await_session_id(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    deadline: Duration,
) -> String {
    let stop = tokio::time::Instant::now() + deadline;
    while tokio::time::Instant::now() < stop {
        if let Ok(Ok(Signal::SessionStarted { session_id, .. })) =
            tokio::time::timeout(Duration::from_millis(300), rx.recv()).await
        {
            return session_id;
        }
    }
    panic!("no SessionStarted within {deadline:?}");
}

async fn await_exited(rx: &mut tokio::sync::broadcast::Receiver<Signal>, deadline: Duration) {
    let stop = tokio::time::Instant::now() + deadline;
    while tokio::time::Instant::now() < stop {
        if let Ok(Ok(Signal::AgentExited { .. })) =
            tokio::time::timeout(Duration::from_millis(300), rx.recv()).await
        {
            return;
        }
    }
    panic!("no AgentExited within {deadline:?}");
}

async fn await_message(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    deadline: Duration,
) -> String {
    let stop = tokio::time::Instant::now() + deadline;
    while tokio::time::Instant::now() < stop {
        if let Ok(Ok(Signal::AgentMessage { text, .. })) =
            tokio::time::timeout(Duration::from_millis(300), rx.recv()).await
        {
            return text;
        }
    }
    panic!("no AgentMessage within {deadline:?}");
}

#[tokio::test]
#[ignore]
async fn resume_rejoins_thread_and_remembers_prior_turn() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }
    let home = CodexHome::isolated().await;
    let eng = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let resumed_identity = ExecutionIdentity {
        generation: identity.generation + 1,
        incarnation_id: uuid::Uuid::new_v4(),
    };

    // First run: capture session id + plant a known fact.
    let mut rx1 = eng.subscribe_signals();
    spawn_with_session(&eng, "codex-resume-1", identity, None).await;
    let session_id = await_session_id(&mut rx1, Duration::from_secs(60)).await;
    await_idle(&mut rx1, Duration::from_secs(60)).await;

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("codex-resume-1"),
        text: "Remember: my favourite color is teal. Reply with the single word: ok".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: identity.generation,
        expected_spawn_incarnation_id: identity.incarnation_id,
        review_head_sha: None,
    })
    .await
    .expect("send input #1");
    let _first = await_message(&mut rx1, Duration::from_secs(90)).await;

    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("codex-resume-1"),
        reason: None,
        keep_worktree: true,
        expected_execution_generation: Some(identity.generation),
        expected_spawn_incarnation_id: Some(identity.incarnation_id),
    })
    .await
    .expect("stop first run");
    // The same agent_id can be registered again once the first run exited.
    await_exited(&mut rx1, Duration::from_secs(30)).await;

    // Second run: resume.
    let mut rx2 = eng.subscribe_signals();
    spawn_with_session(
        &eng,
        "codex-resume-1",
        resumed_identity,
        Some(session_id.clone()),
    )
    .await;
    let resumed = await_session_id(&mut rx2, Duration::from_secs(60)).await;
    assert_eq!(
        resumed, session_id,
        "thread/resume should rejoin the same thread"
    );
    await_idle(&mut rx2, Duration::from_secs(60)).await;

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("codex-resume-1"),
        text: "What did I tell you was my favourite color? Reply with just the color name.".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: resumed_identity.generation,
        expected_spawn_incarnation_id: resumed_identity.incarnation_id,
        review_head_sha: None,
    })
    .await
    .expect("send input #2");
    let reply = await_message(&mut rx2, Duration::from_secs(90)).await;
    assert!(
        reply.to_lowercase().contains("teal"),
        "expected resumed thread to recall 'teal'; got: {reply:?}"
    );

    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("codex-resume-1"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: Some(resumed_identity.generation),
        expected_spawn_incarnation_id: Some(resumed_identity.incarnation_id),
    })
    .await
    .ok();
}
