//! End-to-end OpenCode happy-path tests.
//!
//! Live tests. Gated behind `OPENCODE_LIVE=1` and `#[ignore]` so they
//! never run in CI by default. Run locally with:
//!
//! ```sh
//! OPENCODE_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test opencode_happy -- --ignored
//! ```
//!
//! Prerequisites on the host:
//!   - `opencode` on PATH (https://opencode.ai).
//!   - `opencode auth login` completed for some provider (Anthropic, OpenAI, …).
//!     The runtime does not write auth credentials.
//!
//! The tests pass an empty `McpConfig` — the runtime's MCP server (`unc`) is a
//! control-plane concern and isn't required for the spawn/session/prompt
//! happy path. With no unc proxy claim, shared startup admission is ungated.

use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig};

static INIT_TRACING: std::sync::Once = std::sync::Once::new();

/// Adapter logs to the test writer so a failed live run explains itself
/// (`RUST_LOG=unc_runtime=debug` for the full firehose).
fn init_tracing() {
    INIT_TRACING.call_once(|| {
        tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                    tracing_subscriber::EnvFilter::new("unc_runtime=info,warn")
                }),
            )
            .with_test_writer()
            .init();
    });
}

fn live_enabled() -> bool {
    init_tracing();
    std::env::var("OPENCODE_LIVE").ok().as_deref() == Some("1")
}

async fn spawn_opencode(eng: &RuntimeEngine, id: &str, prompt: Option<&str>) {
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
        initial_prompt: prompt.map(String::from),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn opencode");
}

#[tokio::test]
#[ignore]
async fn health_and_session_starts() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut sig = eng.subscribe_signals();
    spawn_opencode(&eng, "live-1", Some("hello")).await;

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
        agent_id: AgentId::new("live-1"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .ok();
}

#[tokio::test]
#[ignore]
async fn prompt_roundtrip() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut sig = eng.subscribe_signals();
    spawn_opencode(&eng, "live-2", None).await;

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
        agent_id: AgentId::new("live-2"),
        text: "say the single word: ok".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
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
        agent_id: AgentId::new("live-2"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .ok();
}

#[path = "support/mcp_outage.rs"]
mod mcp_outage;

/// OpenCode 1.19.5: real HTTP protocol + proxy, refused connection and body-less 503.
/// Requires provider credentials; holds each tool request for 125s before recovery.
#[tokio::test]
#[ignore = "real OpenCode CLI and credentials; two 125s outages"]
async fn opencode_proxy_survives_control_plane_outage() {
    mcp_outage::outage("opencode").await;
}

/// OpenCode 1.19.5: immediate delivered input on fresh and resumed native sessions.
#[tokio::test]
#[ignore = "real OpenCode CLI and credentials"]
async fn opencode_mcp_immediate_fresh_and_resume() {
    mcp_outage::immediate_fresh_and_resume("opencode").await;
}
