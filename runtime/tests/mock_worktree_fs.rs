#[path = "support/legacy_repo.rs"]
mod legacy_repo;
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

fn assert_store_checkout(repos: &std::path::Path, path: &std::path::Path, id: &AgentId) {
    let bucket = path.parent().unwrap().file_name().unwrap();
    assert!(bucket.to_str().unwrap().starts_with("unc-store-v2-"));
    assert_eq!(
        path,
        repos
            .canonicalize()
            .unwrap()
            .join("worktrees")
            .join(bucket)
            .join(&id.0)
    );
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

    let wt_path = match wait_for(
        &mut sig,
        Duration::from_secs(10),
        |signal| matches!(signal, Signal::AgentSpawned { agent_id, .. } if agent_id == &id),
    )
    .await
    {
        Some(Signal::AgentSpawned {
            worktree_path: Some(path),
            ..
        }) => path,
        other => panic!("expected checkout, got {other:?}"),
    };
    assert_store_checkout(repos_dir.path(), &wt_path, &id);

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
    assert_store_checkout(repos_dir.path(), &wt_path, &id);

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
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await;
}

/// A session resumes its dirty checkout. Only a fresh detached execution
/// replaces that retained workspace with the moving origin tip.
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

    let first_path =
        spawn_detached_manager(&eng, &mut sig, &id, &repo_url, session_id.clone(), 1).await;
    assert_eq!(git_head(&first_path), commit_a);
    let stale_marker = first_path.join("stale-week-old-marker.txt");
    fs::write(&stale_marker, "retained work").unwrap();
    stop_detached_manager(&eng, &mut sig, &id, 1).await;
    assert!(stale_marker.exists());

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

    let resumed = spawn_detached_manager(&eng, &mut sig, &id, &repo_url, session_id, 2).await;
    assert_eq!(resumed, first_path);
    assert_eq!(git_head(&resumed), commit_a);
    assert_eq!(fs::read_to_string(&stale_marker).unwrap(), "retained work");
    stop_detached_manager(&eng, &mut sig, &id, 2).await;
    assert_eq!(git_head(&resumed), commit_a);
    assert_eq!(fs::read_to_string(&stale_marker).unwrap(), "retained work");

    let second_path = spawn_detached_manager(&eng, &mut sig, &id, &repo_url, None, 3).await;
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

    stop_detached_manager(&eng, &mut sig, &id, 3).await;
}

async fn stop_detached_manager(
    eng: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    id: &AgentId,
    generation: u64,
) {
    let incarnation = uuid::Uuid::from_u128(generation.into());
    eng.handle_command(Command::StopAgent {
        agent_id: id.clone(),
        reason: None,
        expected_execution_generation: Some(generation),
        expected_spawn_incarnation_id: Some(incarnation),
    })
    .await
    .unwrap();
    wait_for(signals, Duration::from_secs(10), |signal| matches!(signal,
        Signal::AgentExited { agent_id, execution_generation: Some(n), spawn_incarnation_id: Some(token),
            exit_reason: unc_runtime::types::ExitReason::Stopped, .. }
        if agent_id == id && *n == generation && *token == incarnation
    )).await.expect("detached manager stopped");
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
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    id: &AgentId,
    repo_url: &str,
    session_id: Option<String>,
    generation: u64,
) -> std::path::PathBuf {
    let command = Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: id.clone(),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: std::path::PathBuf::from("."),
            execution_generation: Some(generation),
            spawn_incarnation_id: Some(uuid::Uuid::from_u128(generation.into())),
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
    };
    match spawn_outcome(eng, signals, command).await {
        Signal::AgentSpawned {
            worktree_path: Some(path),
            worktree_name: None,
            ..
        } => path,
        other => panic!("expected detached AgentSpawned, got {other:?}"),
    }
}

fn local_branch_exists(bare: &std::path::Path, branch: &str) -> bool {
    git2::Repository::open_bare(bare)
        .unwrap()
        .find_reference(&format!("refs/heads/{branch}"))
        .is_ok()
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

#[tokio::test]
async fn legacy_marker_accepts_historical_origin_without_a_checkout_using_that_spelling() {
    use unc_runtime::repo::{RepoBinding, RepoStore};
    use unc_runtime::safe_remove::PinnedRoot;
    use unc_runtime::types::GitProviderKind;

    let source = tempfile::tempdir().unwrap();
    init_repo(source.path());
    let volume = v35_tempdir();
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

    let store = RepoStore::open(PinnedRoot::admit(volume.path(), false).unwrap()).unwrap();
    let survivor = RepoBinding::new(
        saved,
        GitProviderKind::Gitlab,
        "https://forge.example.test",
        "123",
    )
    .unwrap();
    let historical = RepoBinding::new(
        origin,
        GitProviderKind::Gitlab,
        "https://forge.example.test",
        "123",
    )
    .unwrap();
    let recorded = store.lookup(&historical).unwrap().unwrap().marker().clone();
    assert_eq!(recorded.origin_url, origin);
    drop(store);
    let store = RepoStore::open(PinnedRoot::admit(volume.path(), false).unwrap()).unwrap();
    let resolved = store.lookup(&survivor).unwrap().unwrap();
    assert_eq!(resolved.marker(), &recorded);
    assert_eq!(survivor.endpoint(), saved);
    assert_eq!(resolved.layout().worktree_path("17").unwrap(), parked);
    store.open_workspace(&resolved, &parked).unwrap();
    assert_eq!(git_output(&parked, &["rev-parse", "HEAD"]), head);
    assert_eq!(
        fs::read_to_string(parked.join("seed.txt")).unwrap(),
        "dirty"
    );
    drop(resolved);
    drop(store);
    let id = AgentId::new("17");
    write_v35_parked_exit(
        volume.path(),
        "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        volume.path(),
        &parked,
        &bare,
        &id,
        uuid::Uuid::new_v4(),
    );
    let engine = durable_engine(volume.path()).await;
    let mut signals = engine.subscribe_signals();
    for (generation, route) in [(2, saved), (3, origin)] {
        let mut command =
            review_spawn_command(&id, route, &head, generation, uuid::Uuid::new_v4(), None);
        let Command::SpawnAgent { git: Some(git), .. } = &mut command else {
            unreachable!()
        };
        git.git_token = "unused-test-token".into();
        git.auth_scheme = Some(unc_runtime::types::GitAuthScheme::GitlabPrivateToken);
        git.verified_owner = unc_runtime::types::VerifiedRepoOwner {
            provider: GitProviderKind::Gitlab,
            forge_origin: "https://forge.example.test".into(),
            repository_id: "123".into(),
        };
        let WorktreeKind::Branch { branch, .. } = &mut git.worktree else {
            unreachable!()
        };
        *branch = "parked".into();
        let outcome = spawn_outcome(&engine, &mut signals, command).await;
        assert_eq!(checkout_path(&outcome), parked);
        assert!(unc_runtime::worktree::review_head_matches(&parked, &head));
        assert_eq!(fs::read(parked.join("seed.txt")).unwrap(), b"dirty");
        stop_agent(&engine, &mut signals, &id).await;
    }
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

fn checkout_path(outcome: &Signal) -> std::path::PathBuf {
    match outcome {
        Signal::AgentSpawned {
            worktree_path: Some(path),
            ..
        } => path.clone(),
        other => panic!("expected git-backed AgentSpawned, got {other:?}"),
    }
}

async fn durable_engine(root: &std::path::Path) -> RuntimeEngine {
    let engine = RuntimeEngine::new().with_repos_dir(Some(root.into()));
    engine
        .install_durable_signal_store_at(
            root,
            "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            root.join("codex-home"),
        )
        .await
        .unwrap();
    engine
}

#[tokio::test]
async fn preserve_existing_branch_resumes_origin_only_custom_base_with_and_without_session() {
    for session_id in [None, Some("goal-session".to_string())] {
        let origin = tempfile::tempdir().unwrap();
        init_repo(origin.path());
        let repo_url = origin.path().to_str().unwrap();
        let repos = tempfile::tempdir().unwrap();
        use unc_runtime::repo::{RepoBinding, RepoStore, RepoTransport};
        let store = RepoStore::open(
            unc_runtime::safe_remove::PinnedRoot::admit(repos.path(), false).unwrap(),
        )
        .unwrap();
        let binding = RepoBinding::local(origin.path()).unwrap();
        let transport = RepoTransport::from_binding(&binding, "", None, None, None).unwrap();
        let bare = store
            .initialize(&store.provisional(&binding).unwrap(), &binding, |root| {
                transport.clone_into(root, unc_runtime::git_transport::SPAWN_NETWORK_RETRY, None)
            })
            .unwrap()
            .layout()
            .bare_path();
        drop(store);
        git_output(origin.path(), &["branch", "release"]);
        let engine = durable_engine(repos.path()).await;
        let mut signals = engine.subscribe_signals();
        let id = AgentId::new("goal-resume");
        let branch = "goal/coordinator";
        let outcome = spawn_outcome(
            &engine,
            &mut signals,
            branch_spawn_command(&id, repo_url, branch, false, false, None),
        )
        .await;
        let path = checkout_path(&outcome);
        assert!(!local_branch_exists(&bare, "release"));
        let base = git_output(&bare, &["rev-parse", "origin/release"]);
        fs::write(path.join("local-work.txt"), "committed goalie work").unwrap();
        git_output(&path, &["add", "local-work.txt"]);
        git_output(&path, &["commit", "-m", "goalie work"]);
        let head = git_head(&path);
        assert_ne!(head, base);
        fs::write(path.join("seed.txt"), "dirty tracked work").unwrap();
        fs::write(path.join("untracked.txt"), "untracked goalie work").unwrap();
        stop_agent(&engine, &mut signals, &id).await;

        let unavailable_origin = origin.path().with_extension("offline");
        if session_id.is_some() {
            fs::rename(origin.path(), &unavailable_origin).unwrap();
        }
        let outcome = spawn_outcome(
            &engine,
            &mut signals,
            branch_spawn_command(&id, repo_url, branch, false, true, session_id.clone()),
        )
        .await;
        assert_eq!(checkout_path(&outcome), path);
        if session_id.is_some() {
            fs::rename(&unavailable_origin, origin.path()).unwrap();
        }
        assert_eq!(git_head(&path), head);
        assert_eq!(
            fs::read_to_string(path.join("seed.txt")).unwrap(),
            "dirty tracked work"
        );
        assert!(path.join("untracked.txt").exists());
        assert!(!local_branch_exists(&bare, "release"));
        stop_agent(&engine, &mut signals, &id).await;

        // A removed checkout must reattach the existing branch at its own commit.
        git_output(
            &bare,
            &["worktree", "remove", "--force", path.to_str().unwrap()],
        );
        let outcome = spawn_outcome(
            &engine,
            &mut signals,
            branch_spawn_command(&id, repo_url, branch, false, true, session_id.clone()),
        )
        .await;
        assert_eq!(checkout_path(&outcome), path);
        assert_eq!(git_head(&path), head);
        stop_agent(&engine, &mut signals, &id).await;

        // Missing destination evidence refuses before cleanup of retained work.
        fs::write(path.join("keep.txt"), "keep on refusal").unwrap();
        git_output(
            &bare,
            &["update-ref", "-d", &format!("refs/heads/{branch}")],
        );
        let outcome = spawn_outcome(
            &engine,
            &mut signals,
            branch_spawn_command(&id, repo_url, branch, false, true, session_id.clone()),
        )
        .await;
        let failure = outcome;
        assert!(
            matches!(failure, Signal::SpawnFailed { error, .. } if error.contains("PreserveExistingBranch: local branch"))
        );
        assert_eq!(
            fs::read_to_string(path.join("keep.txt")).unwrap(),
            "keep on refusal"
        );
        assert!(!local_branch_exists(&bare, branch));

        // A child requires its local parent even if its destination already exists.
        let child = AgentId::new("goal-child");
        git_output(&bare, &["branch", "child/coordinator", &head]);
        let outcome = spawn_outcome(
            &engine,
            &mut signals,
            branch_spawn_command(
                &child,
                repo_url,
                "child/coordinator",
                true,
                false,
                session_id,
            ),
        )
        .await;
        let failure = outcome;
        assert!(
            matches!(failure, Signal::SpawnFailed { error, .. } if error.contains("local_start_point requested but local branch 'refs/heads/release' does not exist"))
        );
        assert_eq!(git_output(&bare, &["rev-parse", "child/coordinator"]), head);
    }
}

/// An agent whose branch `task/crashed` holds one unpublished commit and whose
/// checkout has an uncommitted edit, stopped.
struct CrashedAgent {
    origin: tempfile::TempDir,
    _repos: tempfile::TempDir,
    engine: RuntimeEngine,
    signals: tokio::sync::broadcast::Receiver<Signal>,
    id: AgentId,
    path: std::path::PathBuf,
    bare: std::path::PathBuf,
    head: String,
}

impl CrashedAgent {
    const BRANCH: &'static str = "task/crashed";

    async fn new() -> Self {
        let origin = tempfile::tempdir().unwrap();
        init_repo(origin.path());
        git_output(origin.path(), &["branch", "release"]);
        let repos = tempfile::tempdir().unwrap();
        let engine = durable_engine(repos.path()).await;
        let mut signals = engine.subscribe_signals();
        let id = AgentId::new("crashed");
        let command = branch_spawn_command(
            &id,
            origin.path().to_str().unwrap(),
            Self::BRANCH,
            false,
            false,
            None,
        );
        let path = checkout_path(&spawn_outcome(&engine, &mut signals, command).await);
        let bare = std::path::PathBuf::from(git_output(
            &path,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        ));
        fs::write(path.join("work.txt"), "committed work").unwrap();
        git_output(&path, &["add", "work.txt"]);
        git_output(&path, &["commit", "-m", "work"]);
        let head = git_head(&path);
        assert_ne!(head, git_head(origin.path()));
        fs::write(path.join("seed.txt"), "uncommitted work").unwrap();
        stop_agent(&engine, &mut signals, &id).await;
        Self {
            origin,
            _repos: repos,
            engine,
            signals,
            id,
            path,
            bare,
            head,
        }
    }

    /// Leave a branch as a crash does: its loose ref renamed into place, empty.
    fn empty_branch(&self, branch: &str) -> std::path::PathBuf {
        let loose = self.bare.join("refs/heads").join(branch);
        fs::create_dir_all(loose.parent().unwrap()).unwrap();
        fs::write(&loose, "").unwrap();
        loose
    }

    /// Remove every local source a repair could take the branch from.
    fn forget_branch(&self, branch: &str) {
        for name in [
            format!("refs/heads/{branch}"),
            format!("refs/remotes/origin/{branch}"),
        ] {
            git_output(&self.bare, &["update-ref", "-d", &name]);
            assert!(!self.bare.join("logs").join(&name).exists());
        }
    }

    async fn start(&mut self, id: &AgentId, branch: &str, local: bool, session: bool) -> Signal {
        let command = branch_spawn_command(
            id,
            self.origin.path().to_str().unwrap(),
            branch,
            local,
            false,
            session.then(|| "session".to_string()),
        );
        spawn_outcome(&self.engine, &mut self.signals, command).await
    }

    async fn resume(&mut self) -> Signal {
        let id = self.id.clone();
        self.start(&id, Self::BRANCH, false, true).await
    }

    async fn stop(&mut self, id: &AgentId) {
        stop_agent(&self.engine, &mut self.signals, id).await;
    }

    fn assert_kept(&self, outcome: &Signal) {
        assert_eq!(checkout_path(outcome), self.path);
        assert_eq!(git_head(&self.path), self.head);
        assert_eq!(
            fs::read_to_string(self.path.join("seed.txt")).unwrap(),
            "uncommitted work"
        );
    }
}

/// A fetch does not reliably notice a corrupt local branch, so a start restores
/// the ones it uses itself, before it judges the checkout.
#[tokio::test]
async fn a_start_on_an_existing_clone_restores_its_empty_branch() {
    let mut agent = CrashedAgent::new().await;
    let id = agent.id.clone();
    let branch = CrashedAgent::BRANCH;

    // Origin is unreachable, so no fetch can take part. The other branch could
    // be restored too, but this start does not use it.
    git_output(&agent.bare, &["branch", "unrelated", &agent.head]);
    assert!(agent.bare.join("logs/refs/heads/unrelated").exists());
    let unrelated = agent.empty_branch("unrelated");
    let loose = agent.empty_branch(branch);
    let offline = agent.origin.path().with_extension("offline");
    fs::rename(agent.origin.path(), &offline).unwrap();
    let outcome = agent.resume().await;
    fs::rename(&offline, agent.origin.path()).unwrap();
    agent.assert_kept(&outcome);
    assert_eq!(fs::read_to_string(&loose).unwrap().trim(), agent.head);
    assert_eq!(fs::read(&unrelated).unwrap(), b"");
    agent.stop(&id).await;

    // Another writer's lock keeps the ref as it is, until it is released.
    agent.empty_branch(branch);
    let lock = loose.with_extension("lock");
    fs::write(&lock, "held").unwrap();
    let outcome = agent.resume().await;
    assert!(matches!(outcome, Signal::SpawnFailed { .. }), "{outcome:?}");
    assert_eq!(fs::read(&loose).unwrap(), b"");
    assert_eq!(fs::read(&lock).unwrap(), b"held");
    fs::remove_file(&lock).unwrap();
    let outcome = agent.resume().await;
    agent.assert_kept(&outcome);
    assert_eq!(fs::read_to_string(&loose).unwrap().trim(), agent.head);
    agent.stop(&id).await;

    // Without its checkout, a resume attaches the restored branch.
    git_output(
        &agent.bare,
        &[
            "worktree",
            "remove",
            "--force",
            agent.path.to_str().unwrap(),
        ],
    );
    agent.empty_branch(branch);
    let outcome = agent.resume().await;
    assert_eq!(checkout_path(&outcome), agent.path);
    assert_eq!(git_head(&agent.path), agent.head);
    agent.stop(&id).await;
}

/// When only the fetch of the start brings a source, the branch comes back
/// after it, and the checkout is kept rather than replaced. With a corrupt tag
/// too, the repair inside the retried fetch is what restores the branch.
#[tokio::test]
async fn a_resume_keeps_its_checkout_when_the_fetch_restores_its_branch() {
    use std::os::unix::fs::MetadataExt;
    let mut agent = CrashedAgent::new().await;
    let id = agent.id.clone();
    let branch = CrashedAgent::BRANCH;
    let origin = agent.origin.path().to_str().unwrap().to_owned();
    git_output(
        &agent.path,
        &["push", &origin, &format!("HEAD:refs/heads/{branch}")],
    );
    git_output(agent.origin.path(), &["tag", "v1"]);
    let tagged = git_head(agent.origin.path());
    let before = fs::metadata(&agent.path).unwrap();

    for corrupt_tag in [false, true] {
        agent.forget_branch(branch);
        agent.empty_branch(branch);
        if corrupt_tag {
            fs::write(agent.bare.join("refs/tags/v1"), "").unwrap();
        }

        let outcome = agent.resume().await;
        agent.assert_kept(&outcome);
        let after = fs::metadata(&agent.path).unwrap();
        assert_eq!((after.dev(), after.ino()), (before.dev(), before.ino()));
        assert_eq!(
            git_output(&agent.bare, &["rev-parse", "refs/tags/v1"]),
            tagged
        );
        agent.stop(&id).await;
    }
}

#[tokio::test]
async fn a_child_starts_from_its_restored_local_parent() {
    let mut agent = CrashedAgent::new().await;

    let head = agent.head.clone();
    git_output(&agent.bare, &["update-ref", "refs/heads/release", &head]);
    agent.empty_branch("release");
    let child = AgentId::new("child");
    let outcome = agent.start(&child, "task/child", true, false).await;
    assert_eq!(git_head(&checkout_path(&outcome)), head);
    agent.stop(&child).await;

    // Only the fetch of the start brings this parent.
    let origin = agent.origin.path().to_owned();
    git_output(&origin, &["checkout", "release"]);
    git_output(&origin, &["commit", "--allow-empty", "-m", "published"]);
    let published = git_head(&origin);
    agent.forget_branch("release");
    agent.empty_branch("release");
    let child = AgentId::new("fetched-child");
    let outcome = agent.start(&child, "task/fetched-child", true, false).await;
    assert_eq!(git_head(&checkout_path(&outcome)), published);
    agent.stop(&child).await;
}

#[tokio::test]
async fn branch_spawns_record_their_parent_as_upstream() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    let repo_url = origin.path().to_str().unwrap();
    git_output(origin.path(), &["branch", "release"]);
    let repos = tempfile::tempdir().unwrap();
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();

    // An origin start tracks the remote parent, regardless of branch.autoSetupMerge.
    let coordinator = AgentId::new("upstream-coordinator");
    let path = checkout_path(
        &spawn_outcome(
            &engine,
            &mut signals,
            branch_spawn_command(
                &coordinator,
                repo_url,
                "task/coordinator",
                false,
                false,
                None,
            ),
        )
        .await,
    );
    assert_eq!(
        git_output(&path, &["rev-parse", "--symbolic-full-name", "@{upstream}"]),
        "refs/remotes/origin/release"
    );

    // A local start tracks the local parent (the clone copied `release`).
    let bare = std::path::PathBuf::from(git_output(
        &path,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    ));
    assert!(local_branch_exists(&bare, "release"));
    let child = AgentId::new("upstream-child");
    let path = checkout_path(
        &spawn_outcome(
            &engine,
            &mut signals,
            branch_spawn_command(&child, repo_url, "task/child", true, false, None),
        )
        .await,
    );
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
    let Command::SpawnAgent { git: Some(git), .. } = &mut command else {
        unreachable!()
    };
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

async fn spawn_outcome(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    mut command: Command,
) -> Signal {
    let Command::SpawnAgent {
        agent_id: id,
        spawn,
        ..
    } = &mut command
    else {
        unreachable!()
    };
    if spawn.execution_generation.is_none() {
        static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        spawn.execution_generation =
            Some(GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        spawn.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
    }
    let (id, generation, incarnation) = (
        id.clone(),
        spawn.execution_generation,
        spawn.spawn_incarnation_id,
    );
    engine.assert_spawn_settled_for_test(&id).await;
    engine.handle_command(command).await.expect("spawn ACK");
    let outcome = wait_for(signals, Duration::from_secs(10), |signal| {
        matches!(signal, Signal::AgentSpawned { agent_id, execution_generation,spawn_incarnation_id,.. } | Signal::SpawnFailed { agent_id, execution_generation,spawn_incarnation_id,.. } if *agent_id==id && *execution_generation==generation && *spawn_incarnation_id==incarnation)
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
                expected_execution_generation: *execution_generation,
                expected_spawn_incarnation_id: *spawn_incarnation_id,
            })
            .await
            .unwrap();
        engine.assert_spawn_settled_for_test(agent_id).await;
    }
    outcome
}

async fn stop_agent(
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
            expected_execution_generation: record.execution_generation,
            expected_spawn_incarnation_id: record.spawn_incarnation_id,
        })
        .await
        .unwrap();
    wait_for(
        signals,
        Duration::from_secs(10),
        |signal| matches!(signal, Signal::AgentExited { agent_id, execution_generation,spawn_incarnation_id,.. } if agent_id == id && *execution_generation==record.execution_generation && *spawn_incarnation_id==record.spawn_incarnation_id),
    )
    .await
    .expect("agent exited");
    engine.assert_spawn_settled_for_test(id).await;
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
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("75");
    let outcome = spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, Some(&initial.to_uppercase()), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { checked_out_head_sha: Some(ref sha), .. } if sha == &initial),
        "{outcome:?}"
    );
    let wt = checkout_path(&outcome);
    assert_eq!(
        git_output(&wt, &["symbolic-ref", "HEAD"]),
        "refs/heads/feature/x"
    );
    assert_eq!(git_output(&wt, &["rev-parse", "HEAD"]), initial);
    stop_agent(&engine, &mut signals, &id).await;
    fs::write(wt.join("seed.txt"), "dirty tracked").unwrap();
    fs::write(wt.join("untracked.txt"), "keep me").unwrap();
    let outcome = spawn_outcome(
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
    stop_agent(&engine, &mut signals, &id).await;
    let moved = advance_remote_branch(origin.path(), "external advance");
    let outcome = spawn_outcome(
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
    let outcome = spawn_outcome(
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
    stop_agent(&engine, &mut signals, &id).await;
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
    let outcome = spawn_outcome(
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
    stop_agent(&engine, &mut signals, &id).await;
}

#[tokio::test]
async fn remote_head_modes_refuse_branch_in_use_without_eviction() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    git_output(origin.path(), &["branch", "feature/x"]);
    let initial = git_output(origin.path(), &["rev-parse", "feature/x"]);
    let repos = tempfile::tempdir().unwrap();
    let url = origin.path().to_str().unwrap();
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let owner = AgentId::new("71");
    let outcome = spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&owner, url, Some(&initial), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { .. }),
        "{outcome:?}"
    );
    let wt = checkout_path(&outcome);
    fs::write(wt.join("retained.txt"), "another agent's work").unwrap();
    for (name, expected, adopt, preserve) in [
        ("72", Some(initial.as_str()), None, false),
        ("73", None, Some(initial.as_str()), false),
        ("74", None, None, true),
    ] {
        let outcome = spawn_outcome(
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
    stop_agent(&engine, &mut signals, &owner).await;
}

#[tokio::test]
async fn remote_head_adopt_refuses_dirty_and_unpushed_then_adopts_reachable_head_idempotently() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    git_output(origin.path(), &["branch", "feature/x"]);
    let initial = git_output(origin.path(), &["rev-parse", "feature/x"]);
    let repos = tempfile::tempdir().unwrap();
    let url = origin.path().to_str().unwrap();
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("76");
    let outcome = spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, Some(&initial), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { .. }),
        "{outcome:?}"
    );
    stop_agent(&engine, &mut signals, &id).await;
    let wt = checkout_path(&outcome);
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
        let outcome = spawn_outcome(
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
    let outcome = spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, Some(&initial), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::SpawnFailed { ref error, error_class: Some(unc_runtime::types::ErrorClass::RemoteHeadMoved), .. } if error.starts_with("ExpectedRemoteLocalRefMoved:")),
        "{outcome:?}"
    );
    let outcome = spawn_outcome(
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
        let outcome = spawn_outcome(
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
        stop_agent(&engine, &mut signals, &id).await;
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
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("77");
    let outcome = spawn_outcome(
        &engine,
        &mut signals,
        remote_branch_spawn(&id, url, Some(&initial), None, false, None),
    )
    .await;
    assert!(
        matches!(outcome, Signal::AgentSpawned { .. }),
        "{outcome:?}"
    );
    stop_agent(&engine, &mut signals, &id).await;
    let wt = checkout_path(&outcome);
    let bare = std::path::PathBuf::from(git_output(
        &wt,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    ));
    git_output(&bare, &["worktree", "remove", wt.to_str().unwrap()]);
    let moved = advance_remote_branch(origin.path(), "default advanced");
    let outcome = spawn_outcome(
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
    stop_agent(&engine, &mut signals, &id).await;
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
    fs::write(origin.path().join("stable"), "base").unwrap();
    git_output(origin.path(), &["add", "stable"]);
    git_output(origin.path(), &["commit", "-qm", "stable"]);
    let first = git_head(origin.path());
    git_output(origin.path(), &["checkout", "-q", "-b", "release"]);
    fs::write(origin.path().join("seed.txt"), "attempt-2").unwrap();
    git_output(origin.path(), &["commit", "-qam", "attempt 2"]);
    let second = git_head(origin.path());
    let repos = tempfile::tempdir().unwrap();
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("review-validator");
    let incarnation = uuid::Uuid::from_u128(1);

    let path = checkout_path(
        &spawn_outcome(
            &engine,
            &mut signals,
            review_spawn_command(&id, repo_url, &first, 1, incarnation, None),
        )
        .await,
    );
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
    fs::write(path.join("stable"), "tracked edit").unwrap();
    stop_agent(&engine, &mut signals, &id).await;
    let offline = origin.path().with_extension("offline");
    fs::rename(origin.path(), &offline).unwrap();
    for generation in [2, 3] {
        let resumed = uuid::Uuid::new_v4();
        let target = if generation == 2 {
            first.clone()
        } else {
            fs::write(origin.path().join("seed.txt"), "published after parking").unwrap();
            git_output(origin.path(), &["commit", "-qam", "third"]);
            git_head(origin.path())
        };
        let session = (generation == 2).then(|| "validator-session".into());
        let outcome = spawn_outcome(
            &engine,
            &mut signals,
            review_spawn_command(&id, repo_url, &target, generation, resumed, session),
        )
        .await;
        if generation == 2 {
            fs::rename(&offline, origin.path()).unwrap();
        }
        assert_eq!(checkout_path(&outcome), path);
        assert!(unc_runtime::worktree::review_head_matches(&path, &target));
        engine
            .handle_command(Command::CheckoutReviewHead {
                agent_id: id.clone(),
                sha: target.clone(),
                expected_execution_generation: generation,
                expected_spawn_incarnation_id: resumed,
            })
            .await
            .unwrap();
        engine
            .handle_command(send_review_input(&id, &target, generation, resumed))
            .await
            .unwrap();
        assert_eq!(git_head(&path), target);
        assert_eq!(fs::read_to_string(path.join("notes.txt")).unwrap(), "kept");
        assert_eq!(
            fs::read_to_string(path.join("stable")).unwrap(),
            "tracked edit"
        );
        stop_agent(&engine, &mut signals, &id).await;
    }
}

/// A parked review checkout on its branch is never replaced. When only the
/// fetch can restore that branch, the wake waits for it before it refuses.
#[tokio::test]
async fn a_parked_review_checkout_wakes_once_the_fetch_restores_its_branch() {
    use std::os::unix::fs::MetadataExt;
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    let url = origin.path().to_str().unwrap();
    git_output(origin.path(), &["branch", "release"]);
    let sha = git_head(origin.path());
    let repos = tempfile::tempdir().unwrap();
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("parked-review");
    let command = review_spawn_command(&id, url, &sha, 1, uuid::Uuid::new_v4(), None);
    let path = checkout_path(&spawn_outcome(&engine, &mut signals, command).await);
    stop_agent(&engine, &mut signals, &id).await;

    let name = "refs/heads/task/validator";
    let bare = std::path::PathBuf::from(git_output(
        &path,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    ));
    git_output(&path, &["symbolic-ref", "HEAD", name]);
    git_output(&bare, &["update-ref", "-d", name]);
    assert!(!bare.join("logs").join(name).exists());
    fs::create_dir_all(bare.join("refs/heads/task")).unwrap();
    fs::write(bare.join(name), "").unwrap();
    fs::write(path.join("seed.txt"), "uncommitted work").unwrap();
    let before = fs::metadata(&path).unwrap();

    for (generation, published) in [(2, false), (3, true)] {
        if published {
            git_output(origin.path(), &["branch", "task/validator", &sha]);
        }
        let mut command =
            review_spawn_command(&id, url, &sha, generation, uuid::Uuid::new_v4(), None);
        let Command::SpawnAgent {
            git:
                Some(GitConfig {
                    worktree:
                        WorktreeKind::Branch {
                            review_head_sha, ..
                        },
                    ..
                }),
            ..
        } = &mut command
        else {
            unreachable!();
        };
        *review_head_sha = None;
        let outcome = spawn_outcome(&engine, &mut signals, command).await;
        if published {
            assert_eq!(checkout_path(&outcome), path);
            assert_eq!(git_output(&path, &["symbolic-ref", "HEAD"]), name);
            assert_eq!(git_head(&path), sha);
        } else {
            assert!(
                matches!(outcome, Signal::SpawnFailed { ref error, .. } if error.contains("ReviewCheckoutFailed")),
                "{outcome:?}"
            );
        }
        let after = fs::metadata(&path).unwrap();
        assert_eq!((after.dev(), after.ino()), (before.dev(), before.ino()));
        assert_eq!(
            fs::read_to_string(path.join("seed.txt")).unwrap(),
            "uncommitted work"
        );
    }
    stop_agent(&engine, &mut signals, &id).await;
}

// Git records physical checkout paths and the session verifier rejects symlink components.
fn v35_tempdir() -> tempfile::TempDir {
    tempfile::tempdir_in(std::env::temp_dir().canonicalize().unwrap()).unwrap()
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
async fn v35_first_use_resumes_the_exact_park_before_allocation() {
    use unc_runtime::repo::{self, RepoBinding, RepoStore};
    use unc_runtime::safe_remove::PinnedRoot;
    let runtime_id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    for case in [
        "clean",
        "ordinary",
        "missing-volume",
        "plan",
        "review",
        "unknown",
        "unknown-fetched",
        "unknown-detour",
        "changed-origin",
        "wrong-path",
        "replacement",
    ] {
        let root = v35_tempdir();
        let repos = root.path().join("repos");
        let origin = root.path().join("a-b/c");
        let other = root.path().join("a/b-c");
        for dir in [&origin, &other] {
            fs::create_dir_all(dir).unwrap();
            init_repo(dir);
            git_output(dir, &["checkout", "-qb", "release"]);
        }
        let url = origin.to_str().unwrap();
        let collider = other.to_str().unwrap();
        assert_eq!(
            repo::normalize_repo_name(url),
            repo::normalize_repo_name(collider)
        );
        let base = git_head(&origin);
        let id = AgentId::new("4705");
        let token = uuid::Uuid::new_v4();
        let bare = legacy_repo::seed_bare(&repos, &origin);
        let cwd = legacy_repo::checkout_path(&repos, url, &id.0);
        fs::create_dir_all(cwd.parent().unwrap()).unwrap();
        git_output(
            &bare,
            &[
                "worktree",
                "add",
                "-b",
                "task/validator",
                cwd.to_str().unwrap(),
                &base,
            ],
        );
        if matches!(case, "review" | "plan" | "unknown-detour") {
            git_output(&cwd, &["checkout", "--detach"]);
        }
        if matches!(case, "unknown-fetched" | "unknown-detour") {
            // Only origin can restore the assigned branch.
            let name = "refs/heads/task/validator";
            git_output(&origin, &["branch", "task/validator", &base]);
            git_output(&bare, &["update-ref", "-d", name]);
            fs::create_dir_all(bare.join("refs/heads/task")).unwrap();
            fs::write(bare.join(name), "").unwrap();
        }
        let original = PinnedRoot::admit(&cwd, false).unwrap();
        write_v35_parked_exit(root.path(), runtime_id, &repos, &cwd, &bare, &id, token);
        if case == "replacement" {
            let saved = root.path().join("saved");
            fs::rename(&cwd, &saved).unwrap();
            fs::create_dir(&cwd).unwrap();
            fs::copy(saved.join(".git"), cwd.join(".git")).unwrap();
        }
        if case == "changed-origin" {
            git_output(&bare, &["remote", "set-url", "origin", collider]);
        }
        if !matches!(case, "clean" | "ordinary") {
            fs::write(cwd.join("notes"), case).unwrap();
        }
        let missing = case == "missing-volume";
        let active = if missing {
            root.path().join("empty-volume")
        } else {
            repos.clone()
        };
        let engine = RuntimeEngine::new()
            .with_runtime_id(Some(runtime_id.into()))
            .with_repos_dir(Some(active.clone()));
        engine
            .install_durable_signal_store_at(root.path(), runtime_id, root.path().join("codex"))
            .await
            .unwrap();
        let mut signals = engine.subscribe_signals();
        let mut command = if case == "review" {
            review_spawn_command(&id, url, &base, 1, uuid::Uuid::new_v4(), None)
        } else {
            branch_spawn_command(&id, url, "task/validator", false, false, None)
        };
        let Command::SpawnAgent { spawn, .. } = &mut command else {
            unreachable!()
        };
        spawn.execution_generation = Some(1);
        spawn.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
        if !case.starts_with("unknown") {
            spawn.assigned_branch_only =
                matches!(case, "ordinary" | "missing-volume" | "replacement");
            spawn.legacy_park = Some(unc_runtime::types::LegacyPark {
                wake_generation: None,
                local_branch: spawn
                    .assigned_branch_only
                    .then(|| unc_runtime::types::LocalBranch {
                        branch: "task/validator".into(),
                        head_sha: None,
                    }),
                siblings: vec![],
                frozen_repo_url: url.into(),
                runtime_id: runtime_id.into(),
                execution_generation: 1,
                spawn_incarnation_id: token,
                worktree_path: if case == "wrong-path" {
                    cwd.join("other")
                } else {
                    cwd.clone()
                },
                published_heads: vec![],
            });
        }
        let outcome = spawn_outcome(&engine, &mut signals, command).await;
        let stores = RepoStore::open(PinnedRoot::admit(&repos, false).unwrap()).unwrap();
        if missing {
            assert!(!legacy_repo::bare_path(&active, url).exists());
            assert!(!legacy_repo::checkout_path(&active, url, &id.0).exists());
            let empty_store = RepoStore::open(PinnedRoot::admit(&active, false).unwrap()).unwrap();
            let layout = empty_store
                .provisional(&RepoBinding::local(&origin).unwrap())
                .unwrap();
            assert!(!layout.bare_path().exists());
            assert!(!layout.worktree_path(&id.0).unwrap().exists());
        }
        if matches!(
            case,
            "clean" | "ordinary" | "plan" | "review" | "unknown" | "unknown-fetched"
        ) {
            assert_eq!(checkout_path(&outcome), cwd, "{case}");
            assert_eq!(
                original.identity().unwrap(),
                PinnedRoot::admit(&cwd, false).unwrap().identity().unwrap()
            );
            assert!(
                stores
                    .lookup(&RepoBinding::local(&origin).unwrap())
                    .unwrap()
                    .unwrap()
                    .marker()
                    .legacy
            );
            if matches!(case, "review" | "plan") {
                assert!(unc_runtime::worktree::review_head_matches(&cwd, &base));
            }
            engine.stop_all_agents().await;
        } else {
            assert!(
                matches!(outcome, Signal::SpawnFailed { .. }),
                "{case}: {outcome:?}"
            );
            if case != "replacement" {
                assert_eq!(
                    original.identity().unwrap(),
                    PinnedRoot::admit(&cwd, false).unwrap().identity().unwrap()
                );
            }
            assert_eq!(fs::read_dir(repos.join("worktrees")).unwrap().count(), 1);
            assert_eq!(
                fs::read_dir(&repos)
                    .unwrap()
                    .flatten()
                    .filter(|e| e.path().extension().is_some_and(|s| s == "git"))
                    .count(),
                1
            );
        }
        if !matches!(case, "clean" | "ordinary") {
            assert_eq!(fs::read(cwd.join("notes")).unwrap(), case.as_bytes());
        }
        assert_eq!(git_head(&cwd), base);
    }
}

#[tokio::test]
async fn v35_parked_worktree_survives_upgrade_and_isolated_collision() {
    use serde_json::{json, Value};
    use std::os::unix::fs::PermissionsExt;
    use unc_runtime::adapter::claude_jsonl::jsonl_path_for;
    use unc_runtime::repo::{self, RepoBinding, RepoStore};
    use unc_runtime::safe_remove::PinnedRoot;
    use unc_runtime::types::ForkSource;

    // Isolate the process-wide transcript lookup from parallel test runtimes.
    const CHILD: &str = "UNC_V35_UPGRADE_TEST_CHILD";
    const NAME: &str = "v35_parked_worktree_survives_upgrade_and_isolated_collision";
    let config = v35_tempdir();
    if std::env::var_os(CHILD).is_none() {
        for mode in ["offline", "matched"] {
            let status = StdCommand::new(std::env::current_exe().unwrap())
                .args(["--exact", NAME, "--nocapture"])
                .env(CHILD, mode)
                .env("CLAUDE_CONFIG_DIR", config.path().join("claude"))
                .env("CODEX_HOME", config.path().join("codex"))
                .status()
                .unwrap();
            assert!(
                status.success(),
                "isolated v35 upgrade fixture failed: {mode}"
            );
        }
        return;
    }
    let matched = std::env::var(CHILD).unwrap() == "matched";
    let generation = if matched { 1 } else { 2 };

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

    let legacy_bare = legacy_repo::seed_bare(&repos, &origin_a);
    let legacy_cwd = legacy_repo::checkout_path(&repos, url_a, &source.0);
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

    if !matched {
        let store = RepoStore::open(PinnedRoot::admit(&repos, false).unwrap()).unwrap();
        let recorded = store
            .lookup(&RepoBinding::local(&origin_a).unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(recorded.bucket(), bucket);
    }

    let engine = RuntimeEngine::new()
        .with_runtime_executable(env!("CARGO_BIN_EXE_runtime").into())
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
    // Start the collider first, at the same branch name, so it cannot depend
    // on a live handle to protect the recovered store.
    let mut signals = engine.subscribe_signals();
    let mut other_spawn = branch_spawn_command(&other, url_b, branch, false, false, None);
    if let Command::SpawnAgent { spawn, .. } = &mut other_spawn {
        // Durable signals are only admitted for an exact execution.
        spawn.execution_generation = Some(1);
        spawn.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
    }
    let other_path = match spawn_outcome(&engine, &mut signals, other_spawn).await {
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
    // The PTY peer runs the launch hook before reading input; Git and JSONL are real.
    let bin = fixture.path().join("bin");
    fs::create_dir(&bin).unwrap();
    let claude = bin.join("claude");
    fs::write(&claude, include_str!("support/claude_resume_cli.sh")).unwrap();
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
                if matched && id == &source {
                    spawn.assigned_branch_only = true;
                    spawn.legacy_park = Some(unc_runtime::types::LegacyPark {
                        wake_generation: None,
                        siblings: vec![],
                        local_branch: Some(unc_runtime::types::LocalBranch {
                            branch: branch.into(),
                            head_sha: Some(unpublished.clone()),
                        }),
                        frozen_repo_url: url_a.into(),
                        runtime_id: runtime_id.into(),
                        execution_generation: 1,
                        spawn_incarnation_id: legacy_incarnation,
                        worktree_path: legacy_cwd.clone(),
                        published_heads: vec![],
                    });
                }
                *adapter = "claude".into();
                spawn.env.insert(
                    "PATH".into(),
                    format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()).into(),
                );
                spawn.execution_generation = Some(generation);
                spawn.spawn_incarnation_id = Some(incarnation);
                *fork_from = fork_source;
            }
            command
        };
    if matched {
        let stale = spawn_outcome(
            &engine,
            &mut signals,
            claude_spawn(
                &source,
                branch,
                &fork_session,
                generation,
                uuid::Uuid::new_v4(),
                None,
            ),
        )
        .await;
        assert!(matches!(stale, Signal::SpawnFailed { .. }));
        assert_eq!(git_head(&legacy_cwd), unpublished);
    }
    let resumed = spawn_outcome(
        &engine,
        &mut signals,
        claude_spawn(
            &source,
            branch,
            &source_session,
            generation,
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

    let forked = spawn_outcome(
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
            expected_execution_generation: Some(generation),
            expected_spawn_incarnation_id: Some(resumed_incarnation),
        })
        .await
        .unwrap();
    wait_for(&mut signals, Duration::from_secs(10), |signal| {
        matches!(signal,
        Signal::AgentExited { agent_id, execution_generation: Some(n), spawn_incarnation_id: Some(token),
            exit_reason: unc_runtime::types::ExitReason::Stopped, .. }
            if agent_id == &source && *n == generation && *token == resumed_incarnation)
    })
    .await
    .expect("resumed source parked");
    let answer = engine
        .handle_command(Command::RemoveCheckout {
            agent_id: source.clone(),
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(answer["done"], true, "{answer}");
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
#[tokio::test]
async fn review_refuses_unsafe_switches_without_mutating_the_checkout() {
    use std::os::unix::fs::PermissionsExt;
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    let url = origin.path().to_str().unwrap();
    let first = git_head(origin.path());
    git_output(origin.path(), &["checkout", "-qb", "release"]);
    fs::write(origin.path().join("seed.txt"), "target").unwrap();
    fs::write(origin.path().join("note"), "tracked in target").unwrap();
    git_output(origin.path(), &["add", "."]);
    git_output(origin.path(), &["commit", "-qm", "target"]);
    let target = git_head(origin.path());
    let repos = tempfile::tempdir().unwrap();
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("review-conflict");
    let start = |sha: &str, n| review_spawn_command(&id, url, sha, n, uuid::Uuid::new_v4(), None);
    let path = checkout_path(&spawn_outcome(&engine, &mut signals, start(&first, 1)).await);
    stop_agent(&engine, &mut signals, &id).await;
    let admin = std::path::PathBuf::from(git_output(&path, &["rev-parse", "--absolute-git-dir"]));
    let hooks = repos.path().join("hooks");
    fs::create_dir(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    fs::write(&hook, "#!/bin/sh\ntouch hook-ran\nexit 1\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    git_output(
        &path,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );
    fs::write(path.join("notes.txt"), "keep").unwrap();
    for (n, case) in [
        "tracked",
        "staged",
        "untracked",
        "ignored",
        "merge",
        "rebase",
        "missing",
        "branch",
    ]
    .into_iter()
    .enumerate()
    {
        let file = match case {
            "tracked" | "staged" => "seed.txt",
            "untracked" | "ignored" => "note",
            _ => "notes.txt",
        };
        let local = path.join(file);
        fs::write(&local, "keep").unwrap();
        let merge = admin.join("MERGE_HEAD");
        let rebase = admin.join("rebase-merge");
        match case {
            "staged" => {
                git_output(&path, &["add", "seed.txt"]);
            }
            "ignored" => fs::write(path.join(".gitignore"), "note\n").unwrap(),
            "merge" => fs::write(&merge, format!("{target}\n")).unwrap(),
            "rebase" => fs::create_dir(&rebase).unwrap(),
            "branch" => {
                git_output(&path, &["branch", "unexpected", &first]);
                git_output(&path, &["symbolic-ref", "HEAD", "refs/heads/unexpected"]);
            }
            _ => {}
        }
        let index = fs::read(admin.join("index")).unwrap();
        let head = fs::read(admin.join("HEAD")).unwrap();
        let missing = "ab".repeat(20);
        let outcome = spawn_outcome(
            &engine,
            &mut signals,
            start(
                if case == "missing" { &missing } else { &target },
                n as u64 + 2,
            ),
        )
        .await;
        assert!(
            matches!(outcome,Signal::SpawnFailed{ref error,..} if error.contains("ReviewCheckoutFailed")),
            "{case}: {outcome:?}"
        );
        assert_eq!(fs::read(admin.join("HEAD")).unwrap(), head);
        assert_eq!(fs::read(admin.join("index")).unwrap(), index, "{case}");
        assert_eq!(fs::read(&local).unwrap(), b"keep");
        assert_eq!(fs::read(path.join("notes.txt")).unwrap(), b"keep");
        assert!(!path.join("hook-ran").exists());
        match case {
            "tracked" | "staged" => {
                git_output(&path, &["reset", "--hard", &first]);
            }
            "untracked" | "ignored" => fs::remove_file(local).unwrap(),
            "merge" => {
                assert_eq!(fs::read_to_string(&merge).unwrap(), format!("{target}\n"));
                fs::remove_file(merge).unwrap();
            }
            "rebase" => fs::remove_dir(rebase).unwrap(),
            "branch" => {
                git_output(&path, &["update-ref", "--no-deref", "HEAD", &first]);
            }
            _ => {}
        }
    }
    assert_eq!(
        checkout_path(&spawn_outcome(&engine, &mut signals, start(&target, 10)).await),
        path
    );
    assert!(!path.join("hook-ran").exists());
    assert_eq!(git_head(&path), target);
    assert_eq!(fs::read(path.join("notes.txt")).unwrap(), b"keep");
}

#[tokio::test]
async fn review_fences_live_and_parked_checkout_identity_even_at_the_same_commit() {
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    let url = origin.path().to_str().unwrap();
    git_output(origin.path(), &["branch", "release"]);
    let sha = git_head(origin.path());
    let other = tempfile::tempdir().unwrap();
    let other_url = other.path().to_str().unwrap();
    git_output(origin.path(), &["clone", url, other_url]);
    git_output(other.path(), &["branch", "release"]);
    let repos = tempfile::tempdir().unwrap();
    let engine = durable_engine(repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let id = AgentId::new("review-proof");
    let token = uuid::Uuid::new_v4();
    let path = checkout_path(
        &spawn_outcome(
            &engine,
            &mut signals,
            review_spawn_command(&id, url, &sha, 1, token, None),
        )
        .await,
    );
    let other_path = checkout_path(
        &spawn_outcome(
            &engine,
            &mut signals,
            review_spawn_command(
                &AgentId::new("other"),
                other_url,
                &sha,
                1,
                uuid::Uuid::new_v4(),
                None,
            ),
        )
        .await,
    );
    assert_eq!(git_head(&other_path), sha);
    let parked = repos.path().join("parked");
    fs::write(path.join("notes"), "keep").unwrap();
    fs::rename(&path, &parked).unwrap();
    fs::create_dir(&path).unwrap();
    fs::copy(parked.join(".git"), path.join(".git")).unwrap();
    assert_eq!(git_head(&path), sha);
    for cmd in [
        Command::CheckoutReviewHead {
            agent_id: id.clone(),
            sha: sha.clone(),
            expected_execution_generation: 1,
            expected_spawn_incarnation_id: token,
        },
        send_review_input(&id, &sha, 1, token),
    ] {
        let error = engine.handle_command(cmd).await.unwrap_err();
        assert!(
            error.to_string().starts_with("ReviewCheckoutFailed:"),
            "{error}"
        );
    }
    fs::remove_dir_all(&path).unwrap();
    fs::rename(&parked, &path).unwrap();
    stop_agent(&engine, &mut signals, &id).await;
    let result = spawn_outcome(
        &engine,
        &mut signals,
        review_spawn_command(&id, other_url, &sha, 2, uuid::Uuid::new_v4(), None),
    )
    .await;
    assert!(matches!(result, Signal::SpawnFailed { .. }), "{result:?}");
    assert!(!other_path.parent().unwrap().join(&id.0).exists());
    assert_eq!(fs::read(path.join("notes")).unwrap(), b"keep");

    let start =
        |generation| review_spawn_command(&id, url, &sha, generation, uuid::Uuid::new_v4(), None);
    let restarted = spawn_outcome(&engine, &mut signals, start(3)).await;
    assert_eq!(checkout_path(&restarted), path);
    assert_eq!(fs::read(path.join("notes")).unwrap(), b"keep");
    stop_agent(&engine, &mut signals, &id).await;
    let answer = engine
        .handle_command(Command::RemoveCheckout {
            agent_id: id.clone(),
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(answer["done"], true, "{answer}");
    assert!(!path.exists());
    let fresh = spawn_outcome(&engine, &mut signals, start(4)).await;
    assert_eq!(checkout_path(&fresh), path);
    assert_eq!(git_head(&path), sha);
    assert!(!path.join("notes").exists());
}

/// An old store without an owner record, plus hand-made worktrees wherever an
/// agent can put one.
struct HandMade {
    _origin: tempfile::TempDir,
    _outside: tempfile::TempDir,
    repos: tempfile::TempDir,
    url: String,
    bare: std::path::PathBuf,
    scratch: std::path::PathBuf,
}

fn hand_made_worktrees() -> HandMade {
    use unc_runtime::repo;
    let origin = tempfile::tempdir().unwrap();
    init_repo(origin.path());
    git_output(origin.path(), &["branch", "release"]);
    let url = origin.path().to_str().unwrap().to_owned();
    let repos = v35_tempdir();
    let outside = tempfile::tempdir().unwrap();
    let bare = legacy_repo::seed_bare(repos.path(), origin.path());
    let scratch = repos.path().join("agents/99/scratch/by-hand");
    fs::create_dir_all(scratch.parent().unwrap()).unwrap();
    for (branch, path) in [
        ("hand/scratch", scratch.clone()),
        ("hand/inside", bare.join("by-hand")),
        ("hand/outside", outside.path().join("by-hand")),
    ] {
        git_output(
            &bare,
            &["worktree", "add", "-b", branch, path.to_str().unwrap()],
        );
    }
    let quarantine = repos.path().join(".unc-repo-stores/quarantine");
    fs::create_dir_all(&quarantine).unwrap();
    let bucket = repo::normalize_repo_name(&url);
    fs::write(quarantine.join(format!("{bucket}.json")), "{}").unwrap();
    HandMade {
        _origin: origin,
        _outside: outside,
        repos,
        url,
        bare,
        scratch,
    }
}

#[tokio::test]
async fn hand_made_worktrees_do_not_block_a_task_start() {
    let f = hand_made_worktrees();
    let engine = durable_engine(f.repos.path()).await;
    let mut signals = engine.subscribe_signals();
    let head = git_head(&f.scratch);
    let start = |id: &AgentId, branch: &str| {
        let mut command = branch_spawn_command(id, &f.url, branch, false, false, None);
        let Command::SpawnAgent { spawn, .. } = &mut command else {
            unreachable!()
        };
        spawn.execution_generation = Some(1);
        spawn.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
        command
    };
    // The second branch is checked out in one of them.
    for (id, branch) in [("41", "task/new"), ("42", "hand/scratch")] {
        let command = start(&AgentId::new(id), branch);
        let path = checkout_path(&spawn_outcome(&engine, &mut signals, command).await);
        assert_eq!(path, legacy_repo::checkout_path(f.repos.path(), &f.url, id));
        assert_eq!(git_output(&path, &["branch", "--show-current"]), branch);
        assert_eq!(git_head(&f.scratch), head);
        assert_eq!(
            git_output(&f.scratch, &["branch", "--show-current"]),
            "hand/scratch"
        );
    }
    let listed = git_output(&f.bare, &["worktree", "list", "--porcelain"]);
    // The bare repository, three hand-made worktrees and the two new ones.
    assert_eq!(listed.matches("worktree ").count(), 6, "{listed}");

    // Another agent's workdir does hold its branch.
    let command = start(&AgentId::new("43"), "hand/scratch");
    let Signal::SpawnFailed { error, .. } = spawn_outcome(&engine, &mut signals, command).await
    else {
        panic!("a branch in use must not be taken over");
    };
    let holder = legacy_repo::checkout_path(f.repos.path(), &f.url, "42");
    assert!(error.contains(holder.to_str().unwrap()), "{error}");
    assert!(!legacy_repo::checkout_path(f.repos.path(), &f.url, "43").exists());
    engine.stop_all_agents().await;
}

#[tokio::test]
async fn v35_joint_first_use_resumes_each_assigned_branch() {
    use unc_runtime::repo::{RepoBinding, RepoStore};
    use unc_runtime::safe_remove::PinnedRoot;
    use unc_runtime::types::{LegacyPark, LocalBranch};
    let runtime = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    for case in [
        "first",
        "reverse",
        "concurrent",
        "wrong-tip",
        "wrong-branch",
        "restarted",
        "fetched-tip",
        "fetched-other-tip",
    ] {
        let root = v35_tempdir();
        let repos = root.path().join("repos");
        let origin = root.path().join("origin");
        fs::create_dir(&origin).unwrap();
        init_repo(&origin);
        git_output(&origin, &["checkout", "-qb", "release"]);
        let url = origin.to_str().unwrap();
        let bare = legacy_repo::seed_bare(&repos, &origin);
        let base = git_head(&origin);
        let ids = [AgentId::new("5711"), AgentId::new("5712")];
        let keys = [uuid::Uuid::new_v4(), uuid::Uuid::new_v4()];
        let branches = ["task/a", "task/b"];
        let paths = ids
            .each_ref()
            .map(|id| legacy_repo::checkout_path(&repos, url, &id.0));
        fs::create_dir_all(paths[0].parent().unwrap()).unwrap();
        for (i, cwd) in paths.iter().enumerate() {
            git_output(
                &bare,
                &[
                    "worktree",
                    "add",
                    "-b",
                    branches[i],
                    cwd.to_str().unwrap(),
                    &base,
                ],
            );
            git_output(cwd, &["commit", "--allow-empty", "-m", "unpublished"]);
            write_v35_parked_exit(root.path(), runtime, &repos, cwd, &bare, &ids[i], keys[i]);
            fs::write(cwd.join("seed.txt"), branches[i]).unwrap();
            fs::write(cwd.join("notes"), case).unwrap();
        }
        let pins = paths
            .each_ref()
            .map(|p| PinnedRoot::admit(p, false).unwrap());
        let mut heads = paths.each_ref().map(|p| git_head(p));
        let recorded = heads.clone();
        let command = |i: usize| {
            let mut cmd = branch_spawn_command(&ids[i], url, branches[i], false, false, None);
            let Command::SpawnAgent { spawn, .. } = &mut cmd else {
                unreachable!()
            };
            spawn.execution_generation = Some(1 + i as u64);
            spawn.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
            spawn.assigned_branch_only = true;
            spawn.legacy_park = Some(LegacyPark {
                frozen_repo_url: url.into(),
                runtime_id: runtime.into(),
                execution_generation: 1,
                wake_generation: (i == 1).then_some(2),
                spawn_incarnation_id: keys[i],
                worktree_path: paths[i].clone(),
                published_heads: vec![],
                local_branch: Some(LocalBranch {
                    branch: if case == "wrong-branch" {
                        "wrong".into()
                    } else {
                        branches[i].into()
                    },
                    head_sha: Some(if case == "wrong-tip" {
                        base.clone()
                    } else {
                        recorded[i].clone()
                    }),
                }),
                siblings: vec![],
            });
            cmd
        };
        let reopen = || {
            RuntimeEngine::new()
                .with_runtime_id(Some(runtime.into()))
                .with_repos_dir(Some(repos.clone()))
        };
        let mut engine = reopen();
        engine
            .install_durable_signal_store_at(root.path(), runtime, root.path().join("codex"))
            .await
            .unwrap();
        let mut a = engine.subscribe_signals();
        let mut b = engine.subscribe_signals();
        if case == "concurrent" {
            let (left, right) = tokio::join!(
                spawn_outcome(&engine, &mut a, command(0)),
                spawn_outcome(&engine, &mut b, command(1))
            );
            assert_eq!(checkout_path(&left), paths[0]);
            assert_eq!(checkout_path(&right), paths[1]);
        } else {
            let first = usize::from(case == "reverse");
            let result = spawn_outcome(&engine, &mut a, command(first)).await;
            if case.starts_with("fetched") {
                // The clone is recorded; only origin still has the other branch.
                assert_eq!(checkout_path(&result), paths[0], "{case}");
                let name = "refs/heads/task/b";
                if case == "fetched-tip" {
                    git_output(&paths[1], &["push", url, &format!("HEAD:{name}")]);
                } else {
                    git_output(&origin, &["branch", "task/b", &base]);
                    heads[1] = base.clone();
                }
                git_output(&bare, &["update-ref", "-d", name]);
                fs::create_dir_all(bare.join("refs/heads/task")).unwrap();
                fs::write(bare.join(name), "").unwrap();
                let second = spawn_outcome(&engine, &mut b, command(1)).await;
                if case == "fetched-tip" {
                    assert_eq!(checkout_path(&second), paths[1]);
                } else {
                    // Refused after the fetch, and again now that a branch is there.
                    assert!(matches!(second, Signal::SpawnFailed { .. }), "{second:?}");
                    let again = spawn_outcome(&engine, &mut b, command(1)).await;
                    assert!(matches!(again, Signal::SpawnFailed { .. }), "{again:?}");
                }
            } else if matches!(case, "first" | "reverse" | "restarted") {
                assert_eq!(checkout_path(&result), paths[first], "{case}");
                if case == "restarted" {
                    engine.stop_all_agents().await;
                    drop(engine);
                    let empty = paths[0].parent().unwrap().join("5713");
                    fs::create_dir(&empty).unwrap();
                    for _ in 0..2 {
                        let store =
                            RepoStore::open(PinnedRoot::admit(&repos, false).unwrap()).unwrap();
                        assert!(store
                            .lookup(&RepoBinding::local(&origin).unwrap())
                            .unwrap()
                            .is_some());
                        assert!(empty.is_dir());
                    }
                    engine = reopen();
                    engine
                        .install_durable_signal_store_at(
                            root.path(),
                            runtime,
                            root.path().join("codex"),
                        )
                        .await
                        .unwrap();
                    b = engine.subscribe_signals();
                }
                let second = spawn_outcome(&engine, &mut b, command(1 - first)).await;
                assert_eq!(checkout_path(&second), paths[1 - first]);
            } else {
                assert!(
                    matches!(result, Signal::SpawnFailed { .. }),
                    "{case}: {result:?}"
                );
            }
        }
        for i in 0..2 {
            assert_eq!(
                pins[i].identity().unwrap(),
                PinnedRoot::admit(&paths[i], false)
                    .unwrap()
                    .identity()
                    .unwrap()
            );
            assert_eq!(git_head(&paths[i]), heads[i]);
            assert_eq!(fs::read(paths[i].join("notes")).unwrap(), case.as_bytes());
            assert_eq!(
                fs::read(paths[i].join("seed.txt")).unwrap(),
                branches[i].as_bytes()
            );
        }
        engine.stop_all_agents().await;
    }
}
