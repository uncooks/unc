use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig};

/// Spawn a mock agent with a six-second inactivity limit and no input.
/// Verify AgentInactivityObserved signal fires.
#[tokio::test]
async fn inactivity_observation_fires() {
    let dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let id = AgentId::new("hb1");

    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: dir.path().to_path_buf(),
            inactivity_idle_secs: 6, // must be > idle detection (2s) + idle debounce (2s)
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
    .expect("spawn");

    // Wait for idle first (mock prints prompt quickly, but idle threshold is 2s + 2s debounce).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(7);
    let mut saw_idle = false;
    while tokio::time::Instant::now() < deadline && !saw_idle {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => saw_idle = true,
            Ok(Ok(_)) => {}
            _ => {}
        }
    }
    assert!(saw_idle, "expected Idle before inactivity observation");

    // AgentInactivityObserved should fire within about two seconds after Idle.
    let mut saw_inactivity = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(7);
    while tokio::time::Instant::now() < deadline && !saw_inactivity {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentInactivityObserved { agent_id, .. })) if agent_id == id => {
                saw_inactivity = true;
            }
            Ok(Ok(_)) => {}
            _ => {}
        }
    }
    assert!(saw_inactivity, "expected AgentInactivityObserved signal");

    // Cleanup
    let _ = eng
        .handle_command(Command::StopAgent {
            agent_id: id,
            reason: None,
            keep_worktree: false,
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await;
}
