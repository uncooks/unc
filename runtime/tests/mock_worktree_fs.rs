#[path = "support/repo_owner.rs"]
mod repo_owner;

use std::fs;
use std::process::Command as StdCommand;
use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, GitConfig, McpConfig, Signal, SpawnConfig, WorktreeKind,
};

/// Helper: init a git repo with one commit.
fn init_repo(dir: &std::path::Path) {
    StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .arg("init")
        .status()
        .unwrap();
    StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args(["config", "user.email", "t@t.c"])
        .status()
        .unwrap();
    StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args(["config", "user.name", "t"])
        .status()
        .unwrap();
    fs::write(dir.join("seed.txt"), "seed").unwrap();
    StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args(["add", "seed.txt"])
        .status()
        .unwrap();
    StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args(["commit", "-m", "init"])
        .status()
        .unwrap();
}

/// Wait for a specific signal variant to appear, up to `timeout`.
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

/// Test: WorktreeChanged carries per-file diffs when files are dirty.
/// Test: CommitDetected carries per-file diffs of the committed changes.
/// Test: WorktreeChanged clears after commit because committed diffs belong to
/// the separate CommitDetected artifact.
#[tokio::test]
async fn worktree_monitoring_with_diffs() {
    // Create an origin repo.
    let origin_dir = tempfile::tempdir().unwrap();
    init_repo(origin_dir.path());

    let repo_url = origin_dir.path().to_str().unwrap().to_string();
    let repos_dir = tempfile::tempdir().unwrap();

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    let id = AgentId::new("wt1");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: std::path::PathBuf::from("."),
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
                branch: "wt-test".into(),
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
    .expect("spawn");

    let wt_path = unc_runtime::repo::worktree_dir_for(repos_dir.path(), &repo_url, "wt1");

    // Wait for agent to reach Idle.
    let idle = wait_for(&mut sig, Duration::from_secs(10), |s| {
        matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )
    })
    .await;
    assert!(idle.is_some(), "expected Idle");

    // ── Create files ──
    let test_file = wt_path.join("test.txt");
    fs::write(&test_file, "line1\n").unwrap();
    let other_file = wt_path.join("other.txt");
    fs::write(&other_file, "hello\n").unwrap();

    // ── WorktreeChanged: dirty with per-file diffs ──
    let wc_dirty = wait_for(&mut sig, Duration::from_secs(10), |s| {
        matches!(s, Signal::WorktreeChanged { dirty: true, .. })
    })
    .await;
    assert!(wc_dirty.is_some(), "expected WorktreeChanged dirty=true");
    if let Some(Signal::WorktreeChanged { changed_files, .. }) = &wc_dirty {
        assert!(
            changed_files
                .iter()
                .any(|f| f.path.file_name().is_some_and(|n| n == "test.txt")),
            "expected test.txt in changed_files, got: {changed_files:?}"
        );
    }

    // ── Commit ──
    StdCommand::new("git")
        .arg("-C")
        .arg(&wt_path)
        .args(["config", "user.email", "t@t.c"])
        .status()
        .unwrap();
    StdCommand::new("git")
        .arg("-C")
        .arg(&wt_path)
        .args(["config", "user.name", "t"])
        .status()
        .unwrap();
    StdCommand::new("git")
        .arg("-C")
        .arg(&wt_path)
        .args(["add", "test.txt", "other.txt"])
        .status()
        .unwrap();
    StdCommand::new("git")
        .arg("-C")
        .arg(&wt_path)
        .args(["commit", "-m", "add test files"])
        .status()
        .unwrap();

    // ── CommitDetected with per-file diffs ──
    let commit = wait_for(&mut sig, Duration::from_secs(10), |s| {
        matches!(s, Signal::CommitDetected { .. })
    })
    .await;
    assert!(commit.is_some(), "expected CommitDetected signal");
    if let Some(Signal::CommitDetected {
        message,
        changed_files,
        ..
    }) = &commit
    {
        assert!(
            message.contains("add test files"),
            "commit message: {message}"
        );
        assert!(
            changed_files
                .iter()
                .any(|f| f.path.file_name().is_some_and(|n| n == "test.txt")),
            "expected test.txt in commit changed_files, got: {changed_files:?}"
        );
        assert!(
            changed_files
                .iter()
                .any(|f| f.path.file_name().is_some_and(|n| n == "other.txt")),
            "expected other.txt in commit changed_files, got: {changed_files:?}"
        );
    }

    // ── WorktreeChanged after commit ──
    let wc_post_commit = wait_for(&mut sig, Duration::from_secs(10), |s| {
        matches!(
            s,
            Signal::WorktreeChanged {
                dirty: false,
                changed_files,
                ..
            } if changed_files.is_empty()
        )
    })
    .await;
    assert!(
        wc_post_commit.is_some(),
        "expected a clean WorktreeChanged snapshot after commit"
    );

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

/// Regression for the `git_backed` gate that silences change monitoring in a
/// repo-less agent's scratch workspace (see `mock_scratch_workspace.rs`): a
/// **detached-HEAD** (manager) worktree has no branch and no parent branch —
/// exactly the shape a scratch workspace has — yet it IS git-backed and must
/// keep reporting dirty-only changes. Deriving the gate from
/// `worktree_name`/`parent_branch` instead of the repo root would break this
/// silently, and no other test covers the detached kind's diffs.
#[tokio::test]
async fn detached_worktree_still_reports_dirty_changes() {
    let origin_dir = tempfile::tempdir().unwrap();
    init_repo(origin_dir.path());

    let repo_url = origin_dir.path().to_str().unwrap().to_string();
    let repos_dir = tempfile::tempdir().unwrap();

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    let id = AgentId::new("wt2");
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: std::path::PathBuf::from("."),
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: Some(GitConfig {
            repo_url: repo_url.clone(),
            verified_owner: repo_owner::local(),
            git_token: Default::default(),
            auth_scheme: None,
            worktree: WorktreeKind::Detached {
                parent_branch: "master".into(),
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
    .expect("spawn");

    let spawned = wait_for(&mut sig, Duration::from_secs(10), |s| {
        matches!(s, Signal::AgentSpawned { .. })
    })
    .await
    .expect("expected AgentSpawned");
    let wt_path = match spawned {
        Signal::AgentSpawned {
            worktree_path,
            worktree_name,
            ..
        } => {
            assert!(
                worktree_name.is_none(),
                "a detached worktree is on no branch: {worktree_name:?}"
            );
            worktree_path.expect("detached worktree path")
        }
        other => panic!("expected AgentSpawned, got {other:?}"),
    };
    assert_eq!(
        wt_path,
        unc_runtime::repo::worktree_dir_for(repos_dir.path(), &repo_url, "wt2"),
        "git-backed worktrees keep their <repos_dir>/worktrees/<repo>/<agent> layout"
    );

    fs::write(wt_path.join("manager-notes.txt"), "notes\n").unwrap();

    let dirty = wait_for(&mut sig, Duration::from_secs(10), |s| {
        matches!(
            s,
            Signal::WorktreeChanged { dirty: true, changed_files, .. }
                if changed_files
                    .iter()
                    .any(|f| f.path.file_name().is_some_and(|n| n == "manager-notes.txt"))
        )
    })
    .await;
    assert!(
        dirty.is_some(),
        "a detached (manager) worktree must still emit dirty-only WorktreeChanged"
    );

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

/// A dormant manager keeps its worktree only as a local cache, not as a commit
/// snapshot. Every detached respawn must fetch the moving origin branch and
/// recreate the checkout, even when it resumes the same CLI session weeks later.
#[tokio::test]
async fn detached_respawn_refreshes_moving_origin_and_discards_stale_worktree() {
    let origin_dir = tempfile::tempdir().unwrap();
    init_repo(origin_dir.path());
    let commit_a = git_head(origin_dir.path());

    let repo_url = origin_dir.path().to_str().unwrap().to_string();
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let id = AgentId::new("detached-moving-origin");
    let session_id = Some("week-old-manager-session".to_string());

    spawn_detached_manager(&eng, &id, &repo_url, session_id.clone()).await;
    let first_path = spawned_worktree_path(&mut sig, &id).await;
    assert_eq!(
        git_head(&first_path),
        commit_a,
        "first spawn must start at commit A"
    );

    let stale_marker = first_path.join("stale-week-old-marker.txt");
    fs::write(&stale_marker, "must not survive detached respawn\n").unwrap();
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: Some("conversation dormant for a week".into()),
        keep_worktree: true,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop dormant manager");
    wait_for(
        &mut sig,
        Duration::from_secs(10),
        |signal| matches!(signal, Signal::AgentExited { agent_id, .. } if agent_id == &id),
    )
    .await
    .expect("expected dormant manager exit");
    assert!(
        stale_marker.exists(),
        "keep_worktree must retain the dormant checkout"
    );

    fs::write(origin_dir.path().join("seed.txt"), "seed at commit B\n").unwrap();
    assert!(StdCommand::new("git")
        .arg("-C")
        .arg(origin_dir.path())
        .args(["add", "seed.txt"])
        .status()
        .unwrap()
        .success());
    assert!(StdCommand::new("git")
        .arg("-C")
        .arg(origin_dir.path())
        .args(["commit", "-m", "origin advances while manager sleeps"])
        .status()
        .unwrap()
        .success());
    let commit_b = git_head(origin_dir.path());
    assert_ne!(commit_b, commit_a);

    spawn_detached_manager(&eng, &id, &repo_url, session_id).await;
    let second_path = spawned_worktree_path(&mut sig, &id).await;
    assert_eq!(
        second_path, first_path,
        "the same agent reuses its deterministic path"
    );
    assert_eq!(
        git_head(&second_path),
        commit_b,
        "respawn must fetch and detach at commit B"
    );
    assert!(
        !second_path.join("stale-week-old-marker.txt").exists(),
        "detached respawn must recreate, not reuse, the stale worktree"
    );

    eng.handle_command(Command::StopAgent {
        agent_id: id,
        reason: None,
        keep_worktree: false,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .ok();
}

fn git_head(dir: &std::path::Path) -> String {
    let output = StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "HEAD"])
        .output()
        .expect("git rev-parse HEAD");
    assert!(output.status.success(), "git rev-parse failed");
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

async fn spawn_detached_manager(
    eng: &RuntimeEngine,
    id: &AgentId,
    repo_url: &str,
    session_id: Option<String>,
) {
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: std::path::PathBuf::from("."),
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: Some(GitConfig {
            repo_url: repo_url.to_string(),
            verified_owner: repo_owner::local(),
            git_token: Default::default(),
            auth_scheme: None,
            worktree: WorktreeKind::Detached {
                parent_branch: "master".into(),
            },
            user_name: None,
            user_email: None,
        }),
        linked_repos: vec![],
        initial_prompt: None,
        session_id,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn detached manager");
}

async fn spawned_worktree_path(
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    id: &AgentId,
) -> std::path::PathBuf {
    match wait_for(
        signals,
        Duration::from_secs(10),
        |signal| matches!(signal, Signal::AgentSpawned { agent_id, .. } if agent_id == id),
    )
    .await
    .expect("expected detached AgentSpawned")
    {
        Signal::AgentSpawned {
            worktree_path: Some(path),
            ..
        } => path,
        other => panic!("expected git-backed AgentSpawned, got {other:?}"),
    }
}

fn git_output(dir: &std::path::Path, args: &[&str]) -> String {
    let output = StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.test",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

fn branch_spawn_command(
    id: &AgentId,
    repo_url: &str,
    branch: &str,
    local: bool,
    preserve: bool,
    session_id: Option<String>,
) -> Command {
    Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: Some(GitConfig {
            repo_url: repo_url.into(),
            verified_owner: repo_owner::local(),
            git_token: Default::default(),
            auth_scheme: None,
            worktree: WorktreeKind::Branch {
                parent_branch: "release".into(),
                branch: branch.into(),
                local_start_point: local,
                preserve_existing_branch: preserve,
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
        session_id,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".into(),
        files: vec![],
    }
}

async fn stop_keep_worktree(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    id: &AgentId,
) {
    engine
        .handle_command(Command::StopAgent {
            agent_id: id.clone(),
            reason: None,
            keep_worktree: true,
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await
        .unwrap();
    wait_for(
        signals,
        Duration::from_secs(10),
        |signal| matches!(signal, Signal::AgentExited { agent_id, .. } if agent_id == id),
    )
    .await
    .expect("agent exited");
}

#[tokio::test]
async fn preserve_existing_branch_resumes_origin_only_custom_base_with_and_without_session() {
    for session_id in [None, Some("goal-session".to_string())] {
        let origin = tempfile::tempdir().unwrap();
        init_repo(origin.path());
        let repo_url = origin.path().to_str().unwrap();
        let repos = tempfile::tempdir().unwrap();
        let bare = unc_runtime::repo::ensure_bare_clone(repos.path(), repo_url, "", None).unwrap();
        git_output(origin.path(), &["branch", "release"]);
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
        let mut signals = engine.subscribe_signals();
        let id = AgentId::new("goal-resume");
        let branch = "goal/coordinator";
        engine
            .handle_command(branch_spawn_command(
                &id, repo_url, branch, false, false, None,
            ))
            .await
            .unwrap();
        let path = spawned_worktree_path(&mut signals, &id).await;
        assert!(!unc_runtime::worktree::branch_ref_exists(&bare, "release"));
        let base = git_output(&bare, &["rev-parse", "origin/release"]);
        fs::write(path.join("local-work.txt"), "committed goalie work").unwrap();
        git_output(&path, &["add", "local-work.txt"]);
        git_output(&path, &["commit", "-m", "goalie work"]);
        let head = git_head(&path);
        assert_ne!(head, base);
        fs::write(path.join("seed.txt"), "dirty tracked work").unwrap();
        fs::write(path.join("untracked.txt"), "untracked goalie work").unwrap();
        stop_keep_worktree(&engine, &mut signals, &id).await;

        let unavailable_origin = origin.path().with_extension("offline");
        if session_id.is_some() {
            fs::rename(origin.path(), &unavailable_origin).unwrap();
        }
        engine
            .handle_command(branch_spawn_command(
                &id,
                repo_url,
                branch,
                false,
                true,
                session_id.clone(),
            ))
            .await
            .unwrap();
        assert_eq!(spawned_worktree_path(&mut signals, &id).await, path);
        if session_id.is_some() {
            fs::rename(&unavailable_origin, origin.path()).unwrap();
        }
        assert_eq!(git_head(&path), head);
        assert_eq!(
            fs::read_to_string(path.join("seed.txt")).unwrap(),
            "dirty tracked work"
        );
        assert!(path.join("untracked.txt").exists());
        assert!(!unc_runtime::worktree::branch_ref_exists(&bare, "release"));
        stop_keep_worktree(&engine, &mut signals, &id).await;

        // A removed checkout must reattach the existing branch at its own commit.
        git_output(
            &bare,
            &["worktree", "remove", "--force", path.to_str().unwrap()],
        );
        engine
            .handle_command(branch_spawn_command(
                &id,
                repo_url,
                branch,
                false,
                true,
                session_id.clone(),
            ))
            .await
            .unwrap();
        assert_eq!(spawned_worktree_path(&mut signals, &id).await, path);
        assert_eq!(git_head(&path), head);
        stop_keep_worktree(&engine, &mut signals, &id).await;

        // Missing destination evidence refuses before cleanup of retained work.
        fs::write(path.join("keep.txt"), "keep on refusal").unwrap();
        git_output(
            &bare,
            &["update-ref", "-d", &format!("refs/heads/{branch}")],
        );
        engine
            .handle_command(branch_spawn_command(
                &id,
                repo_url,
                branch,
                false,
                true,
                session_id.clone(),
            ))
            .await
            .unwrap();
        let failure = wait_for(
            &mut signals,
            Duration::from_secs(10),
            |signal| matches!(signal, Signal::SpawnFailed { agent_id, .. } if agent_id == &id),
        )
        .await
        .unwrap();
        assert!(
            matches!(failure, Signal::SpawnFailed { error, .. } if error.contains("PreserveExistingBranch: local branch"))
        );
        assert_eq!(
            fs::read_to_string(path.join("keep.txt")).unwrap(),
            "keep on refusal"
        );
        assert!(!unc_runtime::worktree::branch_ref_exists(&bare, branch));

        // A child requires its local parent even if its destination already exists.
        let child = AgentId::new("goal-child");
        git_output(&bare, &["branch", "child/coordinator", &head]);
        engine
            .handle_command(branch_spawn_command(
                &child,
                repo_url,
                "child/coordinator",
                true,
                false,
                session_id,
            ))
            .await
            .unwrap();
        let failure = wait_for(
            &mut signals,
            Duration::from_secs(10),
            |signal| matches!(signal, Signal::SpawnFailed { agent_id, .. } if agent_id == &child),
        )
        .await
        .unwrap();
        assert!(
            matches!(failure, Signal::SpawnFailed { error, .. } if error.contains("local_start_point requested but local branch 'refs/heads/release' does not exist"))
        );
        assert_eq!(git_output(&bare, &["rev-parse", "child/coordinator"]), head);
    }
}

#[tokio::test]
async fn branch_spawns_record_their_parent_as_upstream() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    let repo_url = origin.path().to_str().unwrap();
    git_output(origin.path(), &["branch", "release"]);
    let repos = tempfile::tempdir().unwrap();
    let bare = unc_runtime::repo::ensure_bare_clone(repos.path(), repo_url, "", None).unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
    let mut signals = engine.subscribe_signals();

    // An origin start tracks the remote parent, regardless of branch.autoSetupMerge.
    let coordinator = AgentId::new("upstream-coordinator");
    engine
        .handle_command(branch_spawn_command(
            &coordinator,
            repo_url,
            "task/coordinator",
            false,
            false,
            None,
        ))
        .await
        .unwrap();
    let path = spawned_worktree_path(&mut signals, &coordinator).await;
    assert_eq!(
        git_output(&path, &["rev-parse", "--symbolic-full-name", "@{upstream}"]),
        "refs/remotes/origin/release"
    );

    // A local start tracks the local parent (the clone copied `release`).
    assert!(unc_runtime::worktree::branch_ref_exists(&bare, "release"));
    let child = AgentId::new("upstream-child");
    engine
        .handle_command(branch_spawn_command(
            &child,
            repo_url,
            "task/child",
            true,
            false,
            None,
        ))
        .await
        .unwrap();
    let path = spawned_worktree_path(&mut signals, &child).await;
    assert_eq!(
        git_output(&path, &["rev-parse", "--symbolic-full-name", "@{upstream}"]),
        "refs/heads/release"
    );
}

fn remote_branch_spawn(
    id: &AgentId,
    url: &str,
    expected: Option<&str>,
    adopt: Option<&str>,
    preserve: bool,
    session: Option<String>,
) -> Command {
    let mut command = branch_spawn_command(id, url, "feature/x", false, preserve, session);
    let Command::SpawnAgent {
        git: Some(git),
        spawn,
        ..
    } = &mut command
    else {
        unreachable!()
    };
    static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    spawn.execution_generation = Some(GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
    spawn.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
    let WorktreeKind::Branch {
        expected_remote_head_sha,
        adopt_remote_head,
        adopt_local_expected_sha,
        refuse_eviction,
        ..
    } = &mut git.worktree
    else {
        unreachable!()
    };
    *expected_remote_head_sha = expected.map(str::to_owned);
    *adopt_remote_head = adopt.is_some();
    *adopt_local_expected_sha = adopt.map(str::to_owned);
    *refuse_eviction = true;
    command
}

async fn remote_spawn_outcome(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    command: Command,
) -> Signal {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match engine.handle_command(command.clone()).await {
                Ok(_) => break,
                Err(error)
                    if error
                        .to_string()
                        .contains("agent exit publication or cleanup pending") =>
                {
                    tokio::time::sleep(Duration::from_millis(10)).await
                }
                Err(error) => panic!("spawn ACK: {error}"),
            }
        }
    })
    .await
    .expect("terminal cleanup completed");
    let outcome = wait_for(signals, Duration::from_secs(20), |signal| {
        matches!(
            signal,
            Signal::AgentSpawned { .. } | Signal::SpawnFailed { .. }
        )
    })
    .await
    .expect("spawn outcome");
    // This engine-only fixture has no WebSocket signal acknowledgement driver.
    // Consume the refused execution while retaining its checkout before retrying.
    if let Signal::SpawnFailed {
        agent_id,
        execution_generation,
        spawn_incarnation_id,
        ..
    } = &outcome
    {
        engine
            .handle_command(Command::StopAgent {
                agent_id: agent_id.clone(),
                reason: None,
                keep_worktree: true,
                expected_execution_generation: *execution_generation,
                expected_spawn_incarnation_id: *spawn_incarnation_id,
            })
            .await
            .unwrap();
    }
    outcome
}

async fn remote_stop_keep_worktree(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    id: &AgentId,
) {
    let record = engine
        .status_note(id)
        .await
        .expect("live target coordinator");
    engine
        .handle_command(Command::StopAgent {
            agent_id: id.clone(),
            reason: None,
            keep_worktree: true,
            expected_execution_generation: record.execution_generation,
            expected_spawn_incarnation_id: record.spawn_incarnation_id,
        })
        .await
        .unwrap();
    wait_for(
        signals,
        Duration::from_secs(10),
        |signal| matches!(signal, Signal::AgentExited { agent_id, .. } if agent_id == id),
    )
    .await
    .expect("agent exited");
}

fn advance_remote_branch(origin: &std::path::Path, message: &str) -> String {
    git_output(origin, &["checkout", "feature/x"]);
    fs::write(origin.join("seed.txt"), message).unwrap();
    git_output(origin, &["add", "seed.txt"]);
    git_output(origin, &["commit", "-m", message]);
    git_output(origin, &["rev-parse", "HEAD"])
}

#[tokio::test]
async fn remote_head_checkout_reuses_dirty_tree_and_preserve_ignores_remote_moves() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    git_output(origin.path(), &["branch", "feature/x"]);
    let initial = git_output(origin.path(), &["rev-parse", "feature/x"]);
    let repos = tempfile::tempdir().unwrap();
    let url = origin.path().to_str().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().into()));
    engine
        .install_durable_signal_store_at(
            repos.path(),
            "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            repos.path().join("codex-home"),
        )
        .await
        .unwrap();
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("remote-initial");
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, Some(&initial.to_uppercase()), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { checked_out_head_sha: Some(ref sha), .. } if sha == &initial),
        "{outcome:?}"
    );
    let wt = unc_runtime::repo::worktree_dir_for(repos.path(), url, &id.0);
    assert_eq!(
        git_output(&wt, &["symbolic-ref", "HEAD"]),
        "refs/heads/feature/x"
    );
    assert_eq!(git_output(&wt, &["rev-parse", "HEAD"]), initial);
    remote_stop_keep_worktree(&engine, &mut signals, &id).await;
    fs::write(wt.join("seed.txt"), "dirty tracked").unwrap();
    fs::write(wt.join("untracked.txt"), "keep me").unwrap();
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(
            &id,
            url,
            Some(&initial),
            None,
            false,
            Some("mock-session".into()),
        ),
    )
    .await;
    assert!(
        matches!(
            outcome,
            Signal::AgentSpawned {
                checked_out_head_sha: Some(_),
                ..
            }
        ),
        "{outcome:?}"
    );
    assert_eq!(
        fs::read_to_string(wt.join("seed.txt")).unwrap(),
        "dirty tracked"
    );
    assert!(wt.join("untracked.txt").exists());
    remote_stop_keep_worktree(&engine, &mut signals, &id).await;
    let moved = advance_remote_branch(origin.path(), "external advance");
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(
            &id,
            url,
            Some(&initial),
            None,
            false,
            Some("mock-session".into()),
        ),
    )
    .await;
    assert!(
        matches!(outcome, Signal::SpawnFailed { error_class: Some(unc_runtime::types::ErrorClass::RemoteHeadMoved), ref error, .. } if error.starts_with("ExpectedRemoteRefMoved:")),
        "{outcome:?}"
    );
    assert_eq!(
        git_output(origin.path(), &["rev-parse", "feature/x"]),
        moved
    );
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, None, None, true, None),
    )
    .await;
    assert!(
        matches!(
            outcome,
            Signal::AgentSpawned {
                checked_out_head_sha: None,
                ..
            }
        ),
        "{outcome:?}"
    );
    assert_eq!(git_output(&wt, &["rev-parse", "HEAD"]), initial);
    assert_eq!(
        fs::read_to_string(wt.join("seed.txt")).unwrap(),
        "dirty tracked"
    );
    assert!(wt.join("untracked.txt").exists());
    remote_stop_keep_worktree(&engine, &mut signals, &id).await;
    git_output(&wt, &["add", "-A"]);
    git_output(
        &wt,
        &[
            "-c",
            "user.name=test",
            "-c",
            "user.email=t@e",
            "commit",
            "-m",
            "unpushed task work",
        ],
    );
    let local = git_output(&wt, &["rev-parse", "HEAD"]);
    let offline = origin.path().with_extension("offline");
    fs::rename(origin.path(), &offline).unwrap();
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, None, None, true, Some("mock-session".into())),
    )
    .await;
    fs::rename(&offline, origin.path()).unwrap();
    assert!(
        matches!(
            outcome,
            Signal::AgentSpawned {
                checked_out_head_sha: None,
                ..
            }
        ),
        "{outcome:?}"
    );
    assert_eq!(git_output(&wt, &["rev-parse", "HEAD"]), local);
    remote_stop_keep_worktree(&engine, &mut signals, &id).await;
}

#[tokio::test]
async fn remote_head_modes_refuse_branch_in_use_without_eviction() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    git_output(origin.path(), &["branch", "feature/x"]);
    let initial = git_output(origin.path(), &["rev-parse", "feature/x"]);
    let repos = tempfile::tempdir().unwrap();
    let url = origin.path().to_str().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().into()));
    engine
        .install_durable_signal_store_at(
            repos.path(),
            "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            repos.path().join("codex-home"),
        )
        .await
        .unwrap();
    let mut signals = engine.subscribe_signals();
    let owner = AgentId::new("remote-owner");
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&owner, url, Some(&initial), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { .. }),
        "{outcome:?}"
    );
    let wt = unc_runtime::repo::worktree_dir_for(repos.path(), url, &owner.0);
    fs::write(wt.join("retained.txt"), "another agent's work").unwrap();
    for (name, expected, adopt, preserve) in [
        ("remote-other-first", Some(initial.as_str()), None, false),
        ("remote-other-adopt", None, Some(initial.as_str()), false),
        ("remote-other-preserve", None, None, true),
    ] {
        let outcome = remote_spawn_outcome(
            &engine,
            &mut signals,
            remote_branch_spawn(&AgentId::new(name), url, expected, adopt, preserve, None),
        )
        .await;
        assert!(
            matches!(outcome, Signal::SpawnFailed { ref error, error_class: Some(unc_runtime::types::ErrorClass::Permanent), .. } if error.starts_with("RemoteBranchInUse:")),
            "{outcome:?}"
        );
        assert_eq!(
            fs::read_to_string(wt.join("retained.txt")).unwrap(),
            "another agent's work"
        );
        assert_eq!(
            git_output(&wt, &["symbolic-ref", "HEAD"]),
            "refs/heads/feature/x"
        );
    }
    remote_stop_keep_worktree(&engine, &mut signals, &owner).await;
}

#[tokio::test]
async fn remote_head_adopt_refuses_dirty_and_unpushed_then_adopts_reachable_head_idempotently() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    git_output(origin.path(), &["branch", "feature/x"]);
    let initial = git_output(origin.path(), &["rev-parse", "feature/x"]);
    let repos = tempfile::tempdir().unwrap();
    let url = origin.path().to_str().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().into()));
    engine
        .install_durable_signal_store_at(
            repos.path(),
            "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            repos.path().join("codex-home"),
        )
        .await
        .unwrap();
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("remote-adopt");
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, Some(&initial), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { .. }),
        "{outcome:?}"
    );
    remote_stop_keep_worktree(&engine, &mut signals, &id).await;
    let wt = unc_runtime::repo::worktree_dir_for(repos.path(), url, &id.0);
    // Staged, unstaged and untracked work each prevents reset.
    for dirty in ["tracked", "staged", "untracked"] {
        let path = wt.join(if dirty == "untracked" {
            "new.txt"
        } else {
            "seed.txt"
        });
        fs::write(&path, "unconfirmed work").unwrap();
        if dirty == "staged" {
            git_output(&wt, &["add", "seed.txt"]);
        }
        let outcome = remote_spawn_outcome(
            &engine,
            &mut signals,
            remote_branch_spawn(&id, url, None, Some(&initial), false, None),
        )
        .await;
        assert!(
            matches!(outcome, Signal::SpawnFailed { ref error, .. } if error.starts_with("RemoteAdoptLocalUnpushed:")),
            "{dirty}: {outcome:?}"
        );
        if dirty == "untracked" {
            fs::remove_file(path).unwrap();
        } else {
            git_output(&wt, &["reset", "--hard", &initial]);
        }
    }
    fs::write(wt.join("local.txt"), "local commit").unwrap();
    git_output(&wt, &["add", "local.txt"]);
    git_output(
        &wt,
        &[
            "-c",
            "user.name=test",
            "-c",
            "user.email=t@e",
            "commit",
            "-m",
            "local task work",
        ],
    );
    let local = git_output(&wt, &["rev-parse", "HEAD"]);
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, Some(&initial), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::SpawnFailed { ref error, error_class: Some(unc_runtime::types::ErrorClass::RemoteHeadMoved), .. } if error.starts_with("ExpectedRemoteLocalRefMoved:")),
        "{outcome:?}"
    );
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, None, Some(&initial), false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::SpawnFailed { ref error, .. } if error.starts_with("RemoteAdoptLocalUnpushed:")),
        "{outcome:?}"
    );
    assert_eq!(git_output(&wt, &["rev-parse", "HEAD"]), local);
    // Publish L without a CP receipt, then advance remote to R. L is reachable from R.
    git_output(
        &wt,
        &["push", url, "refs/heads/feature/x:refs/heads/feature/x"],
    );
    let remote = advance_remote_branch(origin.path(), "after task push");
    for _ in 0..2 {
        let outcome = remote_spawn_outcome(
            &engine,
            &mut signals,
            remote_branch_spawn(&id, url, None, Some(&initial), false, None),
        )
        .await;
        assert!(
            matches!(outcome, Signal::AgentSpawned { checked_out_head_sha: Some(ref sha), .. } if sha == &remote),
            "{outcome:?}"
        );
        assert_eq!(git_output(&wt, &["rev-parse", "HEAD"]), remote);
        remote_stop_keep_worktree(&engine, &mut signals, &id).await;
    }
}

#[tokio::test]
async fn remote_head_adopt_uses_prefetch_local_evidence_for_idle_default_branch() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    git_output(origin.path(), &["branch", "feature/x"]);
    git_output(
        origin.path(),
        &["symbolic-ref", "HEAD", "refs/heads/feature/x"],
    );
    let initial = git_output(origin.path(), &["rev-parse", "feature/x"]);
    let repos = tempfile::tempdir().unwrap();
    let url = origin.path().to_str().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().into()));
    engine
        .install_durable_signal_store_at(
            repos.path(),
            "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            repos.path().join("codex-home"),
        )
        .await
        .unwrap();
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("remote-default");
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, Some(&initial), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { .. }),
        "{outcome:?}"
    );
    remote_stop_keep_worktree(&engine, &mut signals, &id).await;
    let bare = unc_runtime::repo::ensure_bare_clone(repos.path(), url, "", None).unwrap();
    let wt = unc_runtime::repo::worktree_dir_for(repos.path(), url, &id.0);
    git_output(&bare, &["worktree", "remove", wt.to_str().unwrap()]);
    let moved = advance_remote_branch(origin.path(), "default advanced");
    let outcome = remote_spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, None, Some(&initial), false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { checked_out_head_sha: Some(ref sha), .. } if sha == &moved),
        "{outcome:?}"
    );
    assert_eq!(
        git_output(&wt, &["symbolic-ref", "HEAD"]),
        "refs/heads/feature/x"
    );
    assert_eq!(git_output(&wt, &["rev-parse", "HEAD"]), moved);
    remote_stop_keep_worktree(&engine, &mut signals, &id).await;
}

fn review_spawn_command(
    id: &AgentId,
    repo_url: &str,
    review_head_sha: &str,
    generation: u64,
    incarnation: uuid::Uuid,
    session_id: Option<String>,
) -> Command {
    let mut command =
        branch_spawn_command(id, repo_url, "task/validator", false, false, session_id);
    let Command::SpawnAgent { spawn, git, .. } = &mut command else {
        unreachable!();
    };
    spawn.execution_generation = Some(generation);
    spawn.spawn_incarnation_id = Some(incarnation);
    if let Some(GitConfig {
        worktree: WorktreeKind::Branch {
            review_head_sha: slot,
            ..
        },
        ..
    }) = git
    {
        *slot = Some(review_head_sha.to_string());
    }
    command
}

fn send_review_input(id: &AgentId, sha: &str, generation: u64, incarnation: uuid::Uuid) -> Command {
    Command::SendInput {
        agent_id: id.clone(),
        text: "review".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: generation,
        expected_spawn_incarnation_id: incarnation,
        review_head_sha: Some(sha.to_string()),
    }
}

/// A validator spawns detached at the reviewed commit, re-detaches live on a
/// new attempt, refuses input once HEAD moved, and a respawn mid-review reuses
/// the detached worktree.
#[tokio::test]
async fn review_checkout_detaches_validator_worktree_across_spawn_live_and_resume() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    let repo_url = origin.path().to_str().unwrap();
    let first = git_head(origin.path());
    git_output(origin.path(), &["checkout", "-q", "-b", "release"]);
    fs::write(origin.path().join("seed.txt"), "attempt-2").unwrap();
    git_output(origin.path(), &["commit", "-qam", "attempt 2"]);
    let second = git_head(origin.path());
    let repos = tempfile::tempdir().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("review-validator");
    let incarnation = uuid::Uuid::from_u128(1);

    engine
        .handle_command(review_spawn_command(
            &id,
            repo_url,
            &first,
            1,
            incarnation,
            None,
        ))
        .await
        .unwrap();
    let path = spawned_worktree_path(&mut signals, &id).await;
    assert_eq!(git_head(&path), first);
    assert!(unc_runtime::worktree::review_head_matches(&path, &first));
    wait_for(&mut signals, Duration::from_secs(10), |s| {
        matches!(s, Signal::AgentStateChanged { agent_id, new_state: AgentState::Idle, .. } if agent_id == &id)
    })
    .await
    .expect("validator idle");

    // A stale execution identity is refused before anything is checked out.
    let stale = engine
        .handle_command(Command::CheckoutReviewHead {
            agent_id: id.clone(),
            sha: second.clone(),
            expected_execution_generation: 2,
            expected_spawn_incarnation_id: incarnation,
        })
        .await
        .unwrap_err();
    assert!(stale.to_string().contains("identity mismatch"), "{stale}");
    assert_eq!(git_head(&path), first);

    let ack = engine
        .handle_command(Command::CheckoutReviewHead {
            agent_id: id.clone(),
            sha: second.to_ascii_uppercase(),
            expected_execution_generation: 1,
            expected_spawn_incarnation_id: incarnation,
        })
        .await
        .unwrap()
        .expect("checkout returns the head");
    assert_eq!(ack["headSha"], serde_json::json!(second));
    assert_eq!(git_head(&path), second);
    engine
        .handle_command(send_review_input(&id, &second, 1, incarnation))
        .await
        .expect("input forwarded at the reviewed head");

    let moved = engine
        .handle_command(send_review_input(&id, &first, 1, incarnation))
        .await
        .unwrap_err();
    assert!(moved.to_string().starts_with("ReviewHeadMoved:"), "{moved}");

    let missing = engine
        .handle_command(Command::CheckoutReviewHead {
            agent_id: id.clone(),
            sha: "ab".repeat(20),
            expected_execution_generation: 1,
            expected_spawn_incarnation_id: incarnation,
        })
        .await
        .unwrap_err();
    assert!(
        missing.to_string().starts_with("ReviewCheckoutFailed:"),
        "{missing}"
    );
    assert_eq!(git_head(&path), second);

    // Respawn mid-review: the detached worktree is healthy and reused.
    fs::write(path.join("notes.txt"), "kept").unwrap();
    engine
        .handle_command(Command::StopAgent {
            agent_id: id.clone(),
            reason: None,
            keep_worktree: true,
            expected_execution_generation: Some(1),
            expected_spawn_incarnation_id: Some(incarnation),
        })
        .await
        .unwrap();
    wait_for(
        &mut signals,
        Duration::from_secs(10),
        |s| matches!(s, Signal::AgentExited { agent_id, .. } if agent_id == &id),
    )
    .await
    .expect("validator exited");
    let resumed = uuid::Uuid::from_u128(2);
    engine
        .handle_command(review_spawn_command(
            &id,
            repo_url,
            &first,
            2,
            resumed,
            Some("validator-session".into()),
        ))
        .await
        .unwrap();
    let resumed_path = spawned_worktree_path(&mut signals, &id).await;
    assert_eq!(resumed_path, path);
    assert_eq!(git_head(&path), first);
    assert_eq!(fs::read_to_string(path.join("notes.txt")).unwrap(), "kept");
}
