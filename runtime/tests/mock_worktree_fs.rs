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

#[test]
fn legacy_preflight_accepts_historical_origin_without_a_checkout_using_that_spelling() {
    use std::io::Write;
    use std::process::Stdio;
    use unc_runtime::repo::{LegacyPreflightResult, RepoBinding, RepoStore};
    use unc_runtime::safe_remove::PinnedRoot;
    use unc_runtime::types::GitProviderKind;

    let source = tempfile::tempdir().unwrap();
    init_repo(source.path());
    let volume = tempfile::tempdir().unwrap();
    let bucket = "forge.example.test-group-repo";
    let origin = "https://forge.example.test/group/repo";
    let saved = "https://forge.example.test/group/repo.git";
    let bare = volume.path().join(format!("{bucket}.git"));
    git_output(
        volume.path(),
        &[
            "clone",
            "--bare",
            source.path().to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    git_output(&bare, &["remote", "set-url", "origin", origin]);
    let parked = volume.path().join("worktrees").join(bucket).join("17");
    fs::create_dir_all(parked.parent().unwrap()).unwrap();
    git_output(
        &bare,
        &[
            "worktree",
            "add",
            "-b",
            "parked",
            parked.to_str().unwrap(),
            "HEAD",
        ],
    );
    git_output(&parked, &["commit", "--allow-empty", "-m", "Unpublished"]);
    let head = git_output(&parked, &["rev-parse", "HEAD"]);
    fs::write(parked.join("seed.txt"), "dirty").unwrap();

    let preflight = |historical_route: &str| {
        let mut child = StdCommand::new(env!("CARGO_BIN_EXE_repo_store_preflight"))
            .arg(volume.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        write!(
            child.stdin.take().unwrap(),
            "{}",
            serde_json::json!({
                "action": "recordLegacy", "bucket": bucket, "repoUrl": historical_route,
                "provider": "gitlab", "forgeOrigin": "https://forge.example.test",
                "repositoryId": "123",
            })
        )
        .unwrap();
        child.wait_with_output().unwrap()
    };
    assert!(
        !preflight(saved).status.success(),
        "a saved alias is not historical origin evidence"
    );
    let result = preflight(origin);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let receipt: LegacyPreflightResult = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(receipt.marker.origin_url, origin);
    assert_eq!(receipt.worktree_paths, vec![parked.clone()]);
    let store = RepoStore::open(PinnedRoot::admit(volume.path(), false).unwrap()).unwrap();
    let survivor = RepoBinding::new(
        saved,
        GitProviderKind::Gitlab,
        "https://forge.example.test",
        "123",
    )
    .unwrap();
    let resolved = store.lookup(&survivor).unwrap().unwrap();
    assert_eq!(resolved.marker(), &receipt.marker);
    assert_eq!(survivor.endpoint(), saved);
    assert_eq!(resolved.layout().worktree_path("17").unwrap(), parked);
    store.verify_workspace(&resolved, &parked).unwrap();
    assert_eq!(git_output(&parked, &["rev-parse", "HEAD"]), head);
    assert_eq!(
        fs::read_to_string(parked.join("seed.txt")).unwrap(),
        "dirty"
    );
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

/// Seed the compacted on-disk record of an acknowledged v35 park. v35 kept a
/// relative checkout and inode witness, but no repository ID or absolute cwd.
fn write_v35_parked_exit(
    root: &std::path::Path,
    runtime_id: &str,
    repos: &std::path::Path,
    cwd: &std::path::Path,
    bare: &std::path::Path,
    agent: &AgentId,
    incarnation: uuid::Uuid,
) {
    use serde_json::json;
    use unc_runtime::safe_remove::PinnedRoot;

    let recorded_path = |parent: &std::path::Path, relative: &std::path::Path, pin_leaf| {
        let root = PinnedRoot::admit(parent, true).unwrap();
        let (root_device, root_inode) = root.identity().unwrap();
        let (target_device, target_inode) = if pin_leaf {
            root.directory_identity(relative).unwrap().unwrap()
        } else {
            (0, 0)
        };
        json!({
            "relative": relative,
            "rootDevice": root_device, "rootInode": root_inode,
            "targetDevice": target_device, "targetInode": target_inode,
        })
    };
    let worktrees = repos.join("worktrees");
    let agent_path = std::path::Path::new(&agent.0);
    let record = json!({
        "version": 2,
        "agentId": agent.0,
        "executionGeneration": 1,
        "spawnIncarnationId": incarnation,
        "terminalKind": "agent-exited",
        "phase": "retained",
        "signalId": uuid::Uuid::new_v4(),
        "streamEpoch": uuid::Uuid::new_v4(),
        "stateSequence": 1,
        "ordinal": 0,
        "envelopeJson": null,
        "keepWorktree": true,
        "serviceDisposition": "cleaned",
        "worktreeDisposition": "retained",
        "worktree": recorded_path(&worktrees, cwd.strip_prefix(&worktrees).unwrap(), true),
        "bareRepo": recorded_path(repos, bare.strip_prefix(repos).unwrap(), false),
        "runtimePrivate": recorded_path(&repos.join("runtime"), agent_path, false),
        "agentDir": recorded_path(&repos.join("agents"), agent_path, false),
        "liveSessionFacts": { "codexRollout": null }
    });
    let outbox = root.join(".unc/runtime-signal-outbox-v6").join(runtime_id);
    let pin = PinnedRoot::admit(&outbox, true).unwrap();
    let name = format!(
        "metadata.exited-agent.v1.{}.1.{}.json",
        agent.0,
        incarnation.simple()
    );
    pin.write_regular_atomic(
        std::path::Path::new(&name),
        &serde_json::to_vec(&record).unwrap(),
    )
    .unwrap();
}

#[tokio::test]
async fn v35_parked_worktree_survives_upgrade_and_isolated_collision() {
    use serde_json::{json, Value};
    use std::os::unix::fs::PermissionsExt;
    use unc_runtime::adapter::claude_jsonl::jsonl_path_for;
    use unc_runtime::repo::{self, RepoBinding, RepoStore};
    use unc_runtime::safe_remove::PinnedRoot;
    use unc_runtime::types::{ForkSource, RetainedEntry};

    // Isolate the process-wide transcript lookup from parallel test runtimes.
    const CHILD: &str = "UNC_V35_UPGRADE_TEST_CHILD";
    const NAME: &str = "v35_parked_worktree_survives_upgrade_and_isolated_collision";
    let config = tempfile::tempdir().unwrap();
    if std::env::var_os(CHILD).is_none() {
        let status = StdCommand::new(std::env::current_exe().unwrap())
            .args(["--exact", NAME, "--nocapture"])
            .env(CHILD, "1")
            .env("CLAUDE_CONFIG_DIR", config.path().join("claude"))
            .env("CODEX_HOME", config.path().join("codex"))
            .status()
            .unwrap();
        assert!(status.success(), "isolated v35 upgrade fixture failed");
        return;
    }

    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().canonicalize().unwrap();
    let repos = root.join("repos");
    let origin_a = root.join("org/a-b/c");
    let origin_b = root.join("org/a/b-c");
    for origin in [&origin_a, &origin_b] {
        fs::create_dir_all(origin).unwrap();
        init_repo(origin);
        git_output(origin, &["checkout", "-qb", "release"]);
    }
    fs::write(origin_b.join("seed.txt"), b"origin B").unwrap();
    git_output(&origin_b, &["commit", "-qam", "B only"]);
    let a_base = git_head(&origin_a);
    let b_base = git_head(&origin_b);
    assert_ne!(a_base, b_base);

    let url_a = origin_a.to_str().unwrap();
    let url_b = origin_b.to_str().unwrap();
    let bucket = repo::normalize_repo_name(url_a);
    assert_eq!(bucket, repo::normalize_repo_name(url_b));
    let source = AgentId::new("4701");
    let other = AgentId::new("4702");
    let fork = AgentId::new("4703");
    let legacy_incarnation = uuid::Uuid::new_v4();
    let resumed_incarnation = uuid::Uuid::new_v4();
    let source_session = uuid::Uuid::new_v4().to_string();
    let fork_session = uuid::Uuid::new_v4().to_string();
    let runtime_id = "01TEST00000000000000000000";
    let branch = "task/shared-name";

    let legacy_bare = repo::ensure_bare_clone(&repos, url_a, "", None).unwrap();
    let legacy_cwd = repo::worktree_dir_for(&repos, url_a, &source.0);
    fs::create_dir_all(legacy_cwd.parent().unwrap()).unwrap();
    git_output(
        &legacy_bare,
        &[
            "worktree",
            "add",
            "-b",
            branch,
            legacy_cwd.to_str().unwrap(),
            &a_base,
        ],
    );
    fs::write(legacy_cwd.join("published-later.txt"), b"A local commit").unwrap();
    git_output(&legacy_cwd, &["add", "published-later.txt"]);
    git_output(&legacy_cwd, &["commit", "-m", "A local commit"]);
    let unpublished = git_head(&legacy_cwd);
    fs::write(legacy_cwd.join("seed.txt"), b"A dirty tracked").unwrap();
    fs::write(legacy_cwd.join("notes.txt"), b"A dirty untracked").unwrap();

    let identity = PinnedRoot::admit(&legacy_cwd, false)
        .unwrap()
        .identity()
        .unwrap();
    let source_jsonl = jsonl_path_for(&legacy_cwd, &source_session);
    fs::create_dir_all(source_jsonl.parent().unwrap()).unwrap();
    let original_turn = json!({
        "type": "user", "sessionId": source_session, "cwd": legacy_cwd,
        "message": { "role": "user", "content": "parked transcript" },
    });
    fs::write(&source_jsonl, format!("{original_turn}\n")).unwrap();
    write_v35_parked_exit(
        fixture.path(),
        runtime_id,
        &repos,
        &legacy_cwd,
        &legacy_bare,
        &source,
        legacy_incarnation,
    );

    // Independent historical ownership is established in the fixture by
    // constructing the v35 bare and checkout from A alone before cutover.
    let store = RepoStore::open(PinnedRoot::admit(&repos, false).unwrap()).unwrap();
    let preflight = store
        .record_legacy_offline(&bucket, &RepoBinding::local(&origin_a).unwrap(), url_a)
        .unwrap();
    assert_eq!(preflight.worktree_paths, [legacy_cwd.clone()]);
    drop(store);

    let engine = RuntimeEngine::new()
        .with_runtime_id(Some(runtime_id.into()))
        .with_repos_dir(Some(repos.clone()));
    engine
        .install_durable_signal_store_at(
            fixture.path(),
            runtime_id,
            config.path().join("outbox-codex"),
        )
        .await
        .unwrap();
    let page = engine
        .handle_command(Command::ListRetainedMetadata {
            page_size: 16,
            cursor: None,
        })
        .await
        .unwrap()
        .unwrap();
    let retained: Vec<RetainedEntry> = serde_json::from_value(page["entries"].clone()).unwrap();
    assert!(retained.iter().any(|entry| matches!(entry,
        RetainedEntry::Workspace { agent_id, execution_generation: Some(1), spawn_incarnation_id: Some(incarnation), path, .. }
        if agent_id == &source.0 && *incarnation == legacy_incarnation
            && std::path::Path::new(path) == legacy_cwd.as_path()
    )), "the upgraded runtime must load the exact parked v35 execution: {retained:?}");

    // Start the collider first, at the same branch name, so it cannot depend
    // on a live handle to protect the recovered store.
    let mut signals = engine.subscribe_signals();
    let mut other_spawn = branch_spawn_command(&other, url_b, branch, false, false, None);
    if let Command::SpawnAgent { spawn, .. } = &mut other_spawn {
        // Durable signals are only admitted for an exact execution.
        spawn.execution_generation = Some(1);
        spawn.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
    }
    let other_path = match remote_spawn_outcome(&engine, &mut signals, other_spawn).await {
        Signal::AgentSpawned {
            worktree_path: Some(path),
            ..
        } => path,
        outcome => panic!("colliding checkout failed: {outcome:?}"),
    };
    assert_ne!(other_path.parent(), legacy_cwd.parent());
    assert_eq!(git_head(&other_path), b_base);
    assert_eq!(
        git_output(&other_path, &["remote", "get-url", "origin"]),
        url_b
    );

    // Exercise the real Claude snapshot/rewrite path without provider access.
    // The local PTY peer only keeps the process alive; Git and JSONL are real.
    let bin = fixture.path().join("bin");
    fs::create_dir(&bin).unwrap();
    let claude = bin.join("claude");
    fs::write(
        &claude,
        "#!/bin/bash\nwhile IFS= read -r line; do :; done\n",
    )
    .unwrap();
    fs::set_permissions(&claude, fs::Permissions::from_mode(0o700)).unwrap();
    let claude_spawn =
        |id: &AgentId, branch: &str, session: &str, generation, incarnation, fork_source| {
            let mut command =
                branch_spawn_command(id, url_a, branch, false, false, Some(session.into()));
            if let Command::SpawnAgent {
                adapter,
                spawn,
                fork_from,
                ..
            } = &mut command
            {
                *adapter = "claude".into();
                spawn.env.insert(
                    "PATH".into(),
                    format!("{}:/usr/bin:/bin", bin.display()).into(),
                );
                spawn.execution_generation = Some(generation);
                spawn.spawn_incarnation_id = Some(incarnation);
                *fork_from = fork_source;
            }
            command
        };
    let resumed = remote_spawn_outcome(
        &engine,
        &mut signals,
        claude_spawn(
            &source,
            branch,
            &source_session,
            2,
            resumed_incarnation,
            None,
        ),
    )
    .await;
    assert!(
        matches!(resumed, Signal::AgentSpawned { worktree_path: Some(ref path), .. } if path == &legacy_cwd),
        "resume must use the exact legacy cwd: {resumed:?}"
    );
    assert_eq!(
        PinnedRoot::admit(&legacy_cwd, false)
            .unwrap()
            .identity()
            .unwrap(),
        identity
    );
    assert_eq!(git_head(&legacy_cwd), unpublished);
    assert_eq!(
        fs::read(legacy_cwd.join("seed.txt")).unwrap(),
        b"A dirty tracked"
    );
    assert_eq!(
        fs::read(legacy_cwd.join("notes.txt")).unwrap(),
        b"A dirty untracked"
    );

    let forked = remote_spawn_outcome(
        &engine,
        &mut signals,
        claude_spawn(
            &fork,
            "task/fork",
            &fork_session,
            1,
            uuid::Uuid::new_v4(),
            Some(ForkSource {
                agent_id: source.clone(),
                session_id: source_session.clone(),
                attempt_id: uuid::Uuid::new_v4().to_string(),
                capture_id: Some(uuid::Uuid::new_v4()),
                reuse_capture: false,
            }),
        ),
    )
    .await;
    let fork_path = match forked {
        Signal::AgentSpawned {
            worktree_path: Some(path),
            ..
        } => path,
        outcome => panic!("fork failed: {outcome:?}"),
    };
    assert_eq!(fork_path.parent(), legacy_cwd.parent());
    assert_eq!(git_head(&fork_path), unpublished);
    assert_eq!(
        fs::read(fork_path.join("published-later.txt")).unwrap(),
        b"A local commit"
    );
    assert!(!fork_path.join("notes.txt").exists());
    let fork_turn: Value =
        serde_json::from_slice(&fs::read(jsonl_path_for(&fork_path, &fork_session)).unwrap())
            .unwrap();
    assert_eq!(fork_turn["sessionId"], fork_session);
    assert_eq!(fork_turn["cwd"], json!(fork_path));
    assert_eq!(fork_turn["message"], original_turn["message"]);

    engine
        .handle_command(Command::StopAgent {
            agent_id: source.clone(),
            reason: None,
            keep_worktree: true,
            expected_execution_generation: Some(2),
            expected_spawn_incarnation_id: Some(resumed_incarnation),
        })
        .await
        .unwrap();
    wait_for(&mut signals, Duration::from_secs(10), |signal| {
        matches!(signal,
        Signal::AgentExited { agent_id, execution_generation: Some(2), .. } if agent_id == &source)
    })
    .await
    .expect("resumed source parked");
    let remove = |url: &str| Command::RemoveWorktree {
        repo_url: Some(url.into()),
        verified_owner: Some(repo_owner::local()),
        worktree_path: legacy_cwd.to_str().unwrap().into(),
        expected_agent_id: Some(source.clone()),
        expected_execution_generation: Some(2),
        expected_spawn_incarnation_id: Some(resumed_incarnation),
    };
    let raw = serde_json::from_value(json!({
        "type": "RemoveWorktree",
        "repoUrl": url_a,
        "verifiedOwner": repo_owner::local(),
        "worktreePath": legacy_cwd,
        "expectedAgentId": source.0,
        "expectedExecutionGeneration": 2,
        "expectedSpawnIncarnationId": resumed_incarnation,
    }))
    .unwrap();
    let rejection = unc_runtime::wire::wire_command_to_command(raw)
        .expect_err("the local fixture binding must never be accepted on the wire");
    assert!(
        rejection.contains("invalid git repository route"),
        "{rejection}"
    );

    let wrong_store = engine
        .handle_command(remove(url_b))
        .await
        .expect_err("colliding store must not authorize deletion");
    assert!(
        wrong_store
            .to_string()
            .contains("worktree path belongs to a different Git store"),
        "{wrong_store}"
    );
    assert_eq!(git_head(&legacy_cwd), unpublished);
    engine
        .handle_command(remove(url_a))
        .await
        .expect("exact legacy checkout cleanup");
    assert!(!legacy_cwd.exists());
    assert!(
        source_jsonl.is_file(),
        "workspace retirement is not session purge"
    );
    assert_eq!(
        git_output(&legacy_bare, &["remote", "get-url", "origin"]),
        url_a
    );
    let registrations = git_output(&legacy_bare, &["worktree", "list", "--porcelain"]);
    assert!(!registrations.contains(legacy_cwd.to_str().unwrap()));
    assert!(registrations.contains(fork_path.to_str().unwrap()));
    assert_eq!(git_head(&fork_path), unpublished);
    assert_eq!(git_head(&other_path), b_base);
    assert_eq!(
        git_output(&other_path, &["remote", "get-url", "origin"]),
        url_b
    );
    engine.stop_all_agents().await;
}
