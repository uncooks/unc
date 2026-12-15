//! The PTY recording (`pty-recording.cast`) and its lifetime.
//!
//! Two properties are load-bearing for session export:
//!
//! 1. It is written for every PTY-mode agent, unconditionally — no browser has
//!    to be attached, because the reader loop that feeds it runs anyway.
//! 2. It outlives the agent *process* (export must work after exit) but dies
//!    with the *workspace* — and it never sits inside the worktree, where it
//!    would pollute the agent's own `git status`.

use std::time::Duration;

use unc_runtime::agent_paths::runtime_dir_for;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::pty::recorder::pty_recording_path_for;
use unc_runtime::types::{AgentId, Command, McpConfig, Signal, SpawnConfig};

async fn wait_for<F: Fn(&Signal) -> bool>(
    sig: &mut tokio::sync::broadcast::Receiver<Signal>,
    timeout: Duration,
    pred: F,
) -> Option<Signal> {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sig.recv()).await {
            Ok(Ok(s)) if pred(&s) => return Some(s),
            Ok(Ok(_)) => {}
            Ok(Err(_)) => return None,
            Err(_) => {}
        }
    }
    None
}

/// Spawn a repo-less mock agent (PTY-mode adapter) under `eng`.
async fn spawn_scratch_agent(
    eng: &RuntimeEngine,
    sig: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &str,
) {
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new(agent_id),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: std::path::PathBuf::from("."),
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

    wait_for(sig, Duration::from_secs(10), |s| {
        matches!(s, Signal::AgentSpawned { .. })
    })
    .await
    .expect("expected AgentSpawned");
}

#[tokio::test]
async fn recording_is_written_outside_the_worktree_and_outlives_the_process() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    spawn_scratch_agent(&eng, &mut sig, "1101").await;

    let artifacts = runtime_dir_for(repos_dir.path(), "1101");
    let recording = pty_recording_path_for(&artifacts);
    assert!(
        recording.is_file(),
        "a spawned PTY agent must have a recording at {}",
        recording.display()
    );

    // Valid asciinema cast v2 header on line 1, flushed eagerly so the file is
    // playable even before the first byte of output arrives.
    let contents = std::fs::read_to_string(&recording).unwrap();
    let header: serde_json::Value = serde_json::from_str(contents.lines().next().unwrap()).unwrap();
    assert_eq!(header["version"], 2);
    assert_eq!(header["width"], 250);
    assert_eq!(header["height"], 50);

    // Never inside the worktree — it would show up in the agent's `git status`.
    let workspace = unc_runtime::repo::scratch_workspace_dir_for(repos_dir.path(), "1101");
    assert!(
        !recording.starts_with(&workspace),
        "recording must not live inside the agent's workspace"
    );

    // Agent-authored capture output has the workspace's lifetime.
    std::fs::write(workspace.join("screenshot.png"), b"png").unwrap();

    // Stop the process but keep the workspace (the dormancy path). The export
    // command must still find the recording afterwards.
    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("1101"),
        reason: None,
        keep_worktree: true,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop");

    assert!(
        recording.is_file(),
        "the recording must survive process teardown — export runs after exit"
    );
    assert!(
        workspace.join("screenshot.png").exists(),
        "agent scratch files survive process teardown"
    );

    // Reclaiming the workspace takes the recording with it.
    eng.handle_command(Command::RemoveWorktree {
        repo_url: None,
        verified_owner: None,
        worktree_path: workspace.to_string_lossy().into_owned(),
        expected_agent_id: None,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("remove worktree");

    assert!(
        !artifacts.exists(),
        "the artifacts dir (recording included) must be gone with the worktree"
    );
    assert!(!workspace.exists());
}

/// `StopAgent { keepWorktree: false }` is the other workspace-reclaiming path.
#[tokio::test]
async fn stop_without_keep_worktree_also_removes_the_recording() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    spawn_scratch_agent(&eng, &mut sig, "1102").await;
    let artifacts = runtime_dir_for(repos_dir.path(), "1102");
    assert!(pty_recording_path_for(&artifacts).is_file());

    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new("1102"),
        reason: None,
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop");

    assert!(!artifacts.exists(), "artifacts dir must be gone");
}
