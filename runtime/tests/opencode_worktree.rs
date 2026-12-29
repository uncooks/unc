//! Live worktree-lifecycle test for the OpenCode adapter.
//!
//! Verifies that an HTTP-mode (opencode) agent emits `WorktreeChanged`
//! signals when it modifies files in its git worktree, AND that the
//! per-agent response_id counter remains unique across a multi-turn
//! conversation. This is the OpenCode-side analogue of
//! `claude_e2e.rs::claude_worktree_lifecycle`.
//!
//! Why this test exists: review item C1 fixed the worktree monitor in
//! HTTP-mode (`http_supervisor.rs`) — previously the monitor was
//! constructed but only consumed by `idle_wait_loop`, so opencode agents
//! emitted no `WorktreeChanged` signals at all. Without a live test this
//! regression could silently return.
//!
//! Gated behind `OPENCODE_LIVE=1` and `#[ignore]`. Run locally:
//!
//! ```sh
//! OPENCODE_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test opencode_worktree -- --ignored --test-threads=1
//! ```

#[path = "support/repo_owner.rs"]
mod repo_owner;

use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, GitConfig, McpConfig, Signal, SpawnConfig, WorktreeKind,
};

fn live_enabled() -> bool {
    std::env::var("OPENCODE_LIVE").ok().as_deref() == Some("1")
}

/// Wait for the first signal matching `pred`, draining the broadcast
/// receiver into `collected`. Returns the matched signal, or `None` on
/// deadline. Mirrors the helper in `claude_e2e.rs`.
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
    // Force branch name to "master" so the test isn't sensitive to host
    // init.defaultBranch (some platforms default to "main").
    let init = std::process::Command::new("git")
        .args(["init", "-b", "master", dir.path().to_str().unwrap()])
        .output()
        .expect("git init");
    assert!(init.status.success(), "git init failed: {init:?}");
    for kv in [
        ("user.email", "t@t.c"),
        ("user.name", "unc-test"),
        // Override any global commit.gpgsign — parallel gpg signing fails under load.
        ("commit.gpgsign", "false"),
        ("tag.gpgsign", "false"),
    ] {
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

fn spawn_config(dir: &std::path::Path) -> SpawnConfig {
    SpawnConfig {
        working_dir: dir.to_path_buf(),
        inactivity_idle_secs: 3600,
        ..Default::default()
    }
}

#[tokio::test]
#[ignore]
async fn opencode_worktree_lifecycle() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }

    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let mut collected: Vec<Signal> = Vec::new();

    // Local git repo serving as the "remote".
    let (_repo_keep, repo_url) = init_local_repo();

    let id = AgentId::new("oc_wt");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "opencode".into(),
        spawn: Box::new(spawn_config(std::path::Path::new("/tmp"))), // overridden by engine when git present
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

    // 1. Reach Idle (post-MCP + session creation).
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

    // 2. First work cycle: create README.md.
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Use your file-write tool to create README.md with exactly this single line: # Test Project".into(),
        triggering_event_id: None, delivery_attempt_id: None, expected_execution_generation: 0, expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input 1");

    if wait_for_signal(
        &mut sig,
        Duration::from_secs(120),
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
        panic!(
            "no WorktreeChanged with README.md emitted — the HTTP-supervisor worktree \
             monitor may have regressed (review item C1)"
        );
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

    // 3. Second work cycle: create .gitignore. Two cycles catch
    // state-machine bugs (e.g. monitor stopping after the first change)
    // and confirm the per-agent response_id counter advances cleanly.
    eng.handle_command(Command::SendInput {
        agent_id: id.clone(),
        text: "Now create a .gitignore with exactly this single line: /target".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input 2");

    if wait_for_signal(
        &mut sig,
        Duration::from_secs(120),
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

    // Note: opencode emits `Idle` BEFORE the worktree monitor's next poll
    // picks up the file change — so the wire order is
    // `Idle → WorktreeChanged`, not the reverse. The WorktreeChanged
    // assertion above already proves the second cycle completed; we
    // don't need to wait for another Idle here. `stop_and_wait` at the
    // end of the test handles the final Idle/Exited.

    // 4. Verify files actually exist in the worktree on disk. The
    // WorktreeChanged signals above prove the monitor noticed them; this
    // proves opencode's tool actually performed the writes.
    assert!(
        wt_path.join("README.md").exists(),
        "README.md missing in worktree {wt_path:?}"
    );
    assert!(
        wt_path.join(".gitignore").exists(),
        ".gitignore missing in worktree {wt_path:?}"
    );

    // 5. Assert response_ids are unique across all AgentMessages so far.
    // The aggregator's counter must not allocate the same id twice across
    // a multi-turn conversation; this catches regressions in
    // alloc_response_id / emitted_messages.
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

    // 6. Stop and wait for AgentExited so the supervisor's SIGKILL sweep
    // runs before the test's runtime drops.
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("test complete".into()),
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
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
