//! Real Codex context-fork smoke test.
//!
//! `CODEX_LIVE=1 cargo test -p unc --test codex_fork_e2e -- --ignored --nocapture`

#[path = "support/codex_live.rs"]
mod codex_live;

#[path = "support/repo_owner.rs"]
mod repo_owner;

use std::time::Duration;

use codex_live::{codex_model, live_enabled, CodexHome, LiveEngine};
use unc_runtime::types::{
    AgentId, AgentState, Command, ForkSource, GitConfig, McpConfig, Signal, SpawnConfig,
    WorktreeKind,
};

fn init_repo() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    assert!(std::process::Command::new("git")
        .args(["init", "-b", "master", dir.path().to_str().unwrap()])
        .status()
        .unwrap()
        .success());
    for (key, value) in [
        ("user.email", "fork@test.invalid"),
        ("user.name", "fork-test"),
        // Override any global commit.gpgsign — parallel gpg signing fails under load.
        ("commit.gpgsign", "false"),
        ("tag.gpgsign", "false"),
    ] {
        assert!(std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["config", key, value])
            .status()
            .unwrap()
            .success());
    }
    std::fs::write(dir.path().join("seed.txt"), "seed\n").unwrap();
    assert!(std::process::Command::new("git")
        .arg("-C")
        .arg(dir.path())
        .args(["add", "."])
        .status()
        .unwrap()
        .success());
    assert!(std::process::Command::new("git")
        .arg("-C")
        .arg(dir.path())
        .args(["commit", "-m", "seed"])
        .status()
        .unwrap()
        .success());
    let url = dir.path().display().to_string();
    (dir, url)
}

async fn next_matching(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    seconds: u64,
    predicate: impl Fn(&Signal) -> bool,
) -> Signal {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(seconds);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(signal)) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            eprintln!("{signal:?}");
            if let Signal::SpawnFailed { error, .. } | Signal::ForkContextFailed { error, .. } =
                &signal
            {
                panic!("spawn/fork failed: {error}");
            }
            if predicate(&signal) {
                return signal;
            }
        }
    }
    panic!("timed out waiting for signal");
}

fn git(repo_url: &str, branch: &str) -> GitConfig {
    GitConfig {
        repo_url: repo_url.into(),
        verified_owner: repo_owner::local(),
        git_token: Default::default(),
        auth_scheme: None,
        worktree: WorktreeKind::Branch {
            parent_branch: "master".into(),
            branch: branch.into(),
            local_start_point: false,
            preserve_existing_branch: false,
            expected_parent_sha: None,
            start_point_sha: None,
            expected_remote_head_sha: None,
            adopt_remote_head: false,
            adopt_local_expected_sha: None,
            refuse_eviction: false,
            review_head_sha: None,
        },
        user_name: None,
        user_email: None,
    }
}

#[tokio::test]
#[ignore = "requires real Codex CLI credentials and network"]
async fn codex_fork_inherits_real_conversation() {
    if !live_enabled() {
        return;
    }
    let codex_home = CodexHome::isolated().await;
    let (_repo, repo_url) = init_repo();
    let engine = LiveEngine::new(codex_home.path()).await;
    let mut rx = engine.subscribe_signals();
    let source_incarnation = uuid::Uuid::new_v4();
    let fork_incarnation = uuid::Uuid::new_v4();
    let respawn_incarnation = uuid::Uuid::new_v4();
    let source = AgentId::new("codex_fork_source");
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: source.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: codex_model(),
                execution_generation: Some(0),
                spawn_incarnation_id: Some(source_incarnation),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 600,
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: Some(git(&repo_url, "source")),
            linked_repos: vec![],
            initial_prompt: None,
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .unwrap();
    let source_session = match next_matching(
        &mut rx,
        90,
        |s| matches!(s, Signal::SessionStarted { agent_id, .. } if agent_id == &source),
    )
    .await
    {
        Signal::SessionStarted { session_id, .. } => session_id,
        _ => unreachable!(),
    };
    next_matching(&mut rx, 90, |s| matches!(s, Signal::AgentStateChanged { agent_id, new_state: AgentState::Idle, .. } if agent_id == &source)).await;
    engine.handle_command(Command::SendInput { agent_id: source.clone(), text: "Remember this exact passphrase for later: COBALT-ORCHID-731. Reply only ACKNOWLEDGED.".into(), triggering_event_id: None, delivery_attempt_id: None, expected_execution_generation: 0, expected_spawn_incarnation_id: source_incarnation, review_head_sha: None }).await.unwrap();
    next_matching(&mut rx, 150, |s| matches!(s, Signal::AgentStateChanged { agent_id, new_state: AgentState::Idle, .. } if agent_id == &source)).await;

    let fork = AgentId::new("codex_fork_dest");
    let attempt = "00000000-0000-4000-8000-000000000267".to_string();
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: fork.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: codex_model(),
                execution_generation: Some(0),
                spawn_incarnation_id: Some(fork_incarnation),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 600,
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: Some(git(&repo_url, "destination")),
            linked_repos: vec![],
            initial_prompt: None,
            // The control plane sends no id for a Codex fork: `thread/fork`
            // picks it, and `SessionStarted` reports it.
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: Some(ForkSource {
                capture_id: None,
                reuse_capture: false,
                session_id: source_session.clone(),
                agent_id: source.clone(),
                attempt_id: attempt.clone(),
            }),
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .unwrap();
    let fork_session = match next_matching(
        &mut rx,
        120,
        |s| matches!(s, Signal::SessionStarted { agent_id, .. } if agent_id == &fork),
    )
    .await
    {
        Signal::SessionStarted { session_id, .. } => session_id,
        _ => unreachable!(),
    };
    assert_ne!(fork_session, source_session);
    next_matching(&mut rx, 120, |s| matches!(s, Signal::ForkContextCaptured { agent_id, attempt_id } if agent_id == &fork && attempt_id == &attempt)).await;
    next_matching(&mut rx, 90, |s| matches!(s, Signal::AgentStateChanged { agent_id, new_state: AgentState::Idle, .. } if agent_id == &fork)).await;
    engine
        .handle_command(Command::SendInput {
            agent_id: fork.clone(),
            text: "What exact passphrase did I ask you to remember? Reply only with it.".into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: 0,
            expected_spawn_incarnation_id: fork_incarnation,
            review_head_sha: None,
        })
        .await
        .unwrap();
    let answer = next_matching(&mut rx, 150, |s| matches!(s, Signal::AgentMessage { agent_id, text, .. } if agent_id == &fork && text.contains("COBALT-ORCHID-731"))).await;
    assert!(matches!(answer, Signal::AgentMessage { .. }));
    next_matching(&mut rx, 90, |s| matches!(s, Signal::AgentStateChanged { agent_id, new_state: AgentState::Idle, .. } if agent_id == &fork)).await;

    // Stop the fork the way idle TTL does, then respawn it from the id its
    // SessionStarted reported. This is what the control plane stores.
    engine
        .handle_command(Command::StopAgent {
            agent_id: fork.clone(),
            reason: Some("idle ttl".into()),
            keep_worktree: true,
            expected_execution_generation: Some(0),
            expected_spawn_incarnation_id: Some(fork_incarnation),
        })
        .await
        .unwrap();
    next_matching(
        &mut rx,
        60,
        |s| matches!(s, Signal::AgentExited { agent_id, .. } if agent_id == &fork),
    )
    .await;
    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: fork.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: codex_model(),
                execution_generation: Some(0),
                spawn_incarnation_id: Some(respawn_incarnation),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 600,
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: Some(git(&repo_url, "destination")),
            linked_repos: vec![],
            initial_prompt: None,
            session_id: Some(fork_session.clone()),
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .unwrap();
    next_matching(&mut rx, 90, |s| matches!(s, Signal::AgentStateChanged { agent_id, new_state: AgentState::Idle, .. } if agent_id == &fork)).await;
    engine
        .handle_command(Command::SendInput {
            agent_id: fork.clone(),
            text: "Repeat that passphrase once more. Reply only with it.".into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: 0,
            expected_spawn_incarnation_id: respawn_incarnation,
            review_head_sha: None,
        })
        .await
        .unwrap();
    next_matching(&mut rx, 150, |s| matches!(s, Signal::AgentMessage { agent_id, text, .. } if agent_id == &fork && text.contains("COBALT-ORCHID-731"))).await;
    engine
        .handle_command(Command::StopAgent {
            agent_id: fork,
            reason: Some("test complete".into()),
            keep_worktree: false,
            expected_execution_generation: Some(0),
            expected_spawn_incarnation_id: Some(respawn_incarnation),
        })
        .await
        .unwrap();
    engine
        .handle_command(Command::StopAgent {
            agent_id: source,
            reason: Some("test complete".into()),
            keep_worktree: false,
            expected_execution_generation: Some(0),
            expected_spawn_incarnation_id: Some(source_incarnation),
        })
        .await
        .unwrap();
}
