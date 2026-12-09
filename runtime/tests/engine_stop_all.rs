use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig};

/// Spawn two mock agents, call `stop_all_agents`, and assert that:
/// - Both emit `AgentExited` within a reasonable timeout.
/// - The agents HashMap is empty afterward.
#[tokio::test]
async fn stop_all_agents_terminates_every_agent() {
    let dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    let id_a = AgentId::new("sa-a");
    let id_b = AgentId::new("sa-b");

    for id in [id_a.clone(), id_b.clone()] {
        eng.handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: id,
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
    }

    // Wait until both agents have reached Idle so we know they are running.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut idle_count = 0;
    while tokio::time::Instant::now() < deadline && idle_count < 2 {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => {
                idle_count += 1;
            }
            Ok(Ok(_)) => {}
            _ => {}
        }
    }
    assert_eq!(
        idle_count, 2,
        "expected both agents to reach Idle before stop_all"
    );

    // Call the method under test.
    eng.stop_all_agents().await;

    // Both agents must emit AgentExited within a further 5 s.
    let mut exited: std::collections::HashSet<AgentId> = std::collections::HashSet::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && exited.len() < 2 {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(Signal::AgentExited { agent_id, .. })) => {
                exited.insert(agent_id);
            }
            Ok(Ok(_)) => {}
            _ => {}
        }
    }

    assert!(
        exited.contains(&id_a),
        "expected AgentExited for agent sa-a"
    );
    assert!(
        exited.contains(&id_b),
        "expected AgentExited for agent sa-b"
    );

    // HashMap must be empty after stop_all_agents.
    assert_eq!(
        eng.agent_count().await,
        0,
        "agents map must be empty after stop_all_agents"
    );
}
