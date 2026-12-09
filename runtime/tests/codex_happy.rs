//! End-to-end Codex happy-path tests.
//!
//! Live tests. Gated behind `CODEX_LIVE=1` and `#[ignore]` so they
//! never run in CI by default. Run locally with:
//!
//! ```sh
//! CODEX_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test codex_happy -- --ignored
//! ```
//!
//! Prerequisites on the host:
//!   - `codex` on PATH (https://github.com/openai/codex).
//!   - A logged-in Codex account (`codex login`) or `OPENAI_API_KEY` exported.
//!     The runtime does not write auth credentials.
//!
//! `SpawnConfig::default().model` is `"sonnet"`, which Codex rejects. Each
//! test overrides `model` to a Codex-known identifier.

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

async fn spawn_codex(
    eng: &RuntimeEngine,
    id: &str,
    identity: ExecutionIdentity,
    prompt: Option<&str>,
) {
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
        initial_prompt: prompt.map(String::from),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn codex");
}

#[tokio::test]
#[ignore]
async fn health_and_session_starts() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }
    let home = CodexHome::isolated().await;
    let eng = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut sig = eng.subscribe_signals();
    spawn_codex(&eng, "codex-live-1", identity, Some("hello")).await;

    let mut saw_spawned = false;
    let mut saw_starting = false;
    let mut saw_idle = false;
    let mut saw_session = false;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(300), sig.recv()).await {
            Ok(Ok(Signal::AgentSpawned { .. })) => saw_spawned = true,
            Ok(Ok(Signal::AgentStateChanged { new_state, .. })) => {
                if matches!(new_state, AgentState::Starting) {
                    saw_starting = true;
                }
                if matches!(new_state, AgentState::Idle) {
                    saw_idle = true;
                }
            }
            Ok(Ok(Signal::SessionStarted { .. })) => saw_session = true,
            Ok(Ok(Signal::SpawnFailed { error, .. })) => panic!("SpawnFailed: {error}"),
            Ok(Ok(_)) => {}
            Ok(Err(_)) => break,
            Err(_) => {}
        }
        if saw_spawned && saw_starting && saw_idle && saw_session {
            break;
        }
    }

    assert!(saw_spawned, "AgentSpawned");
    assert!(saw_starting, "Starting state");
    assert!(saw_session, "SessionStarted");
    assert!(saw_idle, "Idle state");

    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("codex-live-1"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: Some(identity.generation),
        expected_spawn_incarnation_id: Some(identity.incarnation_id),
    })
    .await
    .ok();
}

#[tokio::test]
#[ignore]
async fn prompt_roundtrip() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }
    let home = CodexHome::isolated().await;
    let eng = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut sig = eng.subscribe_signals();
    spawn_codex(&eng, "codex-live-2", identity, None).await;

    let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let mut idle = false;
    while tokio::time::Instant::now() < ready_deadline && !idle {
        match tokio::time::timeout(Duration::from_millis(300), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => idle = true,
            Ok(Ok(Signal::SpawnFailed { error, .. })) => panic!("SpawnFailed: {error}"),
            _ => {}
        }
    }
    assert!(idle, "did not reach Idle before prompt");

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("codex-live-2"),
        text: "say the single word: ok".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: identity.generation,
        expected_spawn_incarnation_id: identity.incarnation_id,
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let reply_deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    let mut got_reply = false;
    while tokio::time::Instant::now() < reply_deadline && !got_reply {
        if let Ok(Ok(Signal::AgentMessage { text, .. })) =
            tokio::time::timeout(Duration::from_millis(300), sig.recv()).await
        {
            assert!(!text.is_empty(), "AgentMessage text empty");
            got_reply = true;
        }
    }
    assert!(got_reply, "no AgentMessage within deadline");

    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("codex-live-2"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: Some(identity.generation),
        expected_spawn_incarnation_id: Some(identity.incarnation_id),
    })
    .await
    .ok();
}
