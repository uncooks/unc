//! Live worktree-lifecycle test for the Codex adapter.
//!
//! Codex-side analogue of `opencode_worktree.rs`. Verifies that a Codex
//! HTTP-mode agent emits `WorktreeChanged` when it modifies files in its
//! git worktree, and that response_ids stay unique across multi-turn
//! conversations.
//!
//! Gated behind `CODEX_LIVE=1` and `#[ignore]`. Run locally:
//!
//! ```sh
//! CODEX_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test codex_worktree -- --ignored --test-threads=1
//! ```

#[path = "support/codex_live.rs"]
mod codex_live;
#[allow(dead_code)]
#[path = "support/execution_identity.rs"]
mod execution_identity;

#[path = "support/repo_owner.rs"]
mod repo_owner;

use std::time::Duration;

use codex_live::{codex_model, live_enabled, CodexHome, LiveEngine};
use execution_identity::ExecutionIdentity;
use unc_runtime::types::{
    AgentId, AgentState, Command, GitConfig, McpConfig, Signal, SpawnConfig, WorktreeKind,
};

async fn wait_for_signal<F>(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    deadline: Duration,
    pred: F,
    collected: &mut Vec<Signal>,
) -> Option<Signal>
where
    F: Fn(&Signal) -> bool,
{
    let stop = tokio::time::Instant::now() + deadline;
    while tokio::time::Instant::now() < stop {
        match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            Ok(Ok(sig)) => {
                let matched = pred(&sig);
                collected.push(sig.clone());
                if matched {
                    return Some(sig);
                }
            }
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => return None,
            Err(_) => {}
        }
    }
    None
}

fn dump_signals(collected: &[Signal]) {
    eprintln!("---- collected signals ({}) ----", collected.len());
    for (i, s) in collected.iter().enumerate() {
        eprintln!("  [{i:3}] {s:?}");
    }
}

fn init_local_repo() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    let init = std::process::Command::new("git")
        .args(["init", "-b", "master", dir.path().to_str().unwrap()])
        .output()
        .expect("git init");
    assert!(init.status.success(), "git init failed: {init:?}");
    for kv in [("user.email", "t@t.c"), ("user.name", "unc-test")] {
        let s = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["config", kv.0, kv.1])
            .output()
            .expect("git config");
        assert!(s.status.success());
    }
    std::fs::write(dir.path().join("seed.txt"), "seed\n").unwrap();
    for args in [
        vec!["add", "."],
        vec!["commit", "-m", "initial", "--allow-empty"],
    ] {
        let s = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(args)
            .output()
            .expect("git");
        assert!(s.status.success());
    }
    let url = dir.path().to_str().unwrap().to_string();
    (dir, url)
}

#[tokio::test]
#[ignore]
async fn codex_worktree_lifecycle() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }

    let home = CodexHome::isolated().await;
    let eng = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut sig = eng.subscribe_signals();
    let mut collected: Vec<Signal> = Vec::new();

    let (_repo_keep, repo_url) = init_local_repo();

    let id = AgentId::new("codex_wt");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "codex".into(),
        spawn: Box::new(SpawnConfig {
            model: codex_model(),
            execution_generation: Some(identity.generation),
            spawn_incarnation_id: Some(identity.incarnation_id),
            working_dir: std::path::Path::new("/tmp").to_path_buf(), // overridden by git
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: Some(GitConfig {
            repo_url: repo_url.clone(),
            verified_owner: repo_owner::local(),
            git_token: Default::default(),
            auth_scheme: None,
            worktree: WorktreeKind::Branch {
                parent_branch: "master".into(),
                branch: "agent-work".into(),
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
        }),
        linked_repos: vec![],
        initial_prompt: None,
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn with worktree");

    if wait_for_signal(
        &mut sig,
        Duration::from_secs(60),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        },
        &mut collected,
    )
    .await
    .is_none()
    {
        dump_signals(&collected);
        panic!("timed out reaching initial Idle");
    }

    let wt_path = eng
        .active_agents()
        .await
        .into_iter()
        .find(|agent| agent.id == id)
        .and_then(|agent| agent.worktree_path)
        .expect("running agent has a worktree");

    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Apply a patch to create README.md with exactly this single line: # Test Project"
            .into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: identity.generation,
        expected_spawn_incarnation_id: identity.incarnation_id,
        review_head_sha: None,
    })
    .await
    .expect("send input 1");

    if wait_for_signal(
        &mut sig,
        Duration::from_secs(150),
        |s| {
            matches!(
                s,
                Signal::WorktreeChanged { changed_files, .. }
                    if changed_files
                        .iter()
                        .any(|f| f.path.file_name().is_some_and(|n| n == "README.md"))
            )
        },
        &mut collected,
    )
    .await
    .is_none()
    {
        dump_signals(&collected);
        panic!("no WorktreeChanged with README.md emitted");
    }

    if wait_for_signal(
        &mut sig,
        Duration::from_secs(60),
        |s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        },
        &mut collected,
    )
    .await
    .is_none()
    {
        dump_signals(&collected);
        panic!("timed out waiting for Idle after first input");
    }

    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Now apply a patch to create .gitignore with exactly this single line: /target"
            .into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: identity.generation,
        expected_spawn_incarnation_id: identity.incarnation_id,
        review_head_sha: None,
    })
    .await
    .expect("send input 2");

    if wait_for_signal(
        &mut sig,
        Duration::from_secs(150),
        |s| {
            matches!(
                s,
                Signal::WorktreeChanged { changed_files, .. }
                    if changed_files
                        .iter()
                        .any(|f| f.path.file_name().is_some_and(|n| n == ".gitignore"))
            )
        },
        &mut collected,
    )
    .await
    .is_none()
    {
        dump_signals(&collected);
        panic!("no WorktreeChanged with .gitignore emitted on second cycle");
    }

    assert!(
        wt_path.join("README.md").exists(),
        "README.md missing in worktree {wt_path:?}"
    );
    assert!(
        wt_path.join(".gitignore").exists(),
        ".gitignore missing in worktree {wt_path:?}"
    );

    let msg_ids: Vec<u64> = collected
        .iter()
        .filter_map(|s| match s {
            Signal::AgentMessage { response_id, .. } => Some(*response_id),
            _ => None,
        })
        .collect();
    let unique: std::collections::HashSet<u64> = msg_ids.iter().copied().collect();
    assert_eq!(
        msg_ids.len(),
        unique.len(),
        "duplicate AgentMessage response_ids: {msg_ids:?}"
    );

    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        expected_execution_generation: Some(identity.generation),
        expected_spawn_incarnation_id: Some(identity.incarnation_id),
    })
    .await
    .expect("stop");

    let want_id = id.clone();
    if wait_for_signal(
        &mut sig,
        Duration::from_secs(20),
        |s| matches!(s, Signal::AgentExited { agent_id, .. } if *agent_id == want_id),
        &mut collected,
    )
    .await
    .is_none()
    {
        dump_signals(&collected);
        panic!("AgentExited not seen after stop");
    }
}
