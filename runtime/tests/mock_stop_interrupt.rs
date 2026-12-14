use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig};

/// Spawn a mock agent, send StopAgent, verify AgentExited signal.
#[tokio::test]
async fn stop_produces_agent_exited() {
    let dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let id = AgentId::new("stop1");

    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: dir.path().to_path_buf(),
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
    .expect("spawn");

    // Wait for idle (mock prints prompt immediately).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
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
    assert!(saw_idle, "expected Idle before stop");

    // Send stop
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test shutdown".into()),
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop");

    // Collect AgentExited
    let mut saw_exited = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && !saw_exited {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentExited { agent_id, .. })) if agent_id == id => {
                saw_exited = true;
            }
            Ok(Ok(_)) => {}
            _ => {}
        }
    }
    assert!(saw_exited, "expected AgentExited after stop");
}

/// Spawn a mock agent, send InterruptAgent (Ctrl-C), verify agent recovers to idle.
#[tokio::test]
#[ignore = "fix later"]
async fn interrupt_recovers_to_idle() {
    let eng = RuntimeEngine::new();
    let mut sig = eng.subscribe_signals();

    let dir = tempfile::tempdir().unwrap();
    let id = AgentId::new("int1");

    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: dir.path().to_path_buf(),
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        // Send a prompt so the agent goes Working → Idle
        initial_prompt: Some("hello".into()),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn");

    // Wait until we see Idle (after processing initial prompt).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut idle_count = 0;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => {
                idle_count += 1;
                if idle_count >= 2 {
                    // First idle = startup, second idle = after processing prompt
                    break;
                }
            }
            Ok(Ok(_)) => {}
            _ => {}
        }
    }
    assert!(idle_count >= 1, "expected at least one Idle");

    // Send interrupt (Ctrl-C)
    eng.handle_command(Command::InterruptAgent {
        agent_id: id.clone(),
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
        expected_turn_epoch: None,
    })
    .await
    .expect("interrupt");

    // The mock script uses `read` which may be interrupted by SIGINT.
    // The mock bash script has `set -euo pipefail` so Ctrl-C may kill it.
    // Verify we get either another Idle or AgentExited (both are valid).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut saw_response = false;
    while tokio::time::Instant::now() < deadline && !saw_response {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => saw_response = true,
            Ok(Ok(Signal::AgentExited { .. })) => saw_response = true,
            Ok(Ok(_)) => {}
            _ => {}
        }
    }
    assert!(saw_response, "expected Idle or AgentExited after interrupt");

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
