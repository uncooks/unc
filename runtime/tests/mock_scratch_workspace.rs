//! Repo-less ("scratch workspace") agents: no clone, no git, a private cwd per
//! agent that is REUSED across respawns.
//!
//! The control plane opts in by sending `SpawnAgent` with no `gitConfig`; the
//! runtime places the agent at `<repos_dir>/agents/<agent_id>/scratch`.
//! There is no e2e coverage for this path (the e2e harness's fake runtime never
//! creates a worktree), so these tests are the entire gate.

use std::fs;
use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, McpConfig, McpServerEntry, Signal, SpawnConfig, SpawnFile,
};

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

/// Spawn a repo-less agent (no `gitConfig`) and wait for it to come up.
/// Returns the `AgentSpawned` signal.
async fn spawn_scratch_agent(
    eng: &RuntimeEngine,
    sig: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &str,
    session_id: Option<String>,
) -> Signal {
    spawn_scratch_agent_for(eng, sig, agent_id, session_id, (1, uuid::Uuid::nil())).await
}

async fn spawn_scratch_agent_for(
    eng: &RuntimeEngine,
    sig: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &str,
    session_id: Option<String>,
    identity: (u64, uuid::Uuid),
) -> Signal {
    match scratch_spawn_outcome(eng, sig, agent_id, session_id, identity).await {
        Some(spawned @ Signal::AgentSpawned { .. }) => spawned,
        outcome => panic!("expected AgentSpawned, got {outcome:?}"),
    }
}

async fn scratch_spawn_outcome(
    eng: &RuntimeEngine,
    sig: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &str,
    session_id: Option<String>,
    (generation, incarnation): (u64, uuid::Uuid),
) -> Option<Signal> {
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new(agent_id),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            // Exactly what the wire decodes today — the value the engine must
            // replace with a per-agent path.
            working_dir: std::path::PathBuf::from("."),
            inactivity_idle_secs: 3600,
            execution_generation: Some(generation),
            spawn_incarnation_id: Some(incarnation),
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        initial_prompt: None,
        session_id,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn");

    wait_for(sig, Duration::from_secs(10), |s| {
        matches!(
            s,
            Signal::AgentSpawned { agent_id: id, execution_generation, spawn_incarnation_id, .. }
                | Signal::SpawnFailed { agent_id: id, execution_generation, spawn_incarnation_id, .. }
                if id.0 == agent_id
                    && *execution_generation == Some(generation)
                    && *spawn_incarnation_id == Some(incarnation)
        )
    })
    .await
}

fn spawned_parts(sig: &Signal) -> (u32, Option<std::path::PathBuf>, Option<String>) {
    match sig {
        Signal::AgentSpawned {
            pid,
            worktree_path,
            worktree_name,
            ..
        } => (*pid, worktree_path.clone(), worktree_name.clone()),
        other => panic!("expected AgentSpawned, got {other:?}"),
    }
}

async fn stop(eng: &RuntimeEngine, agent_id: &str) {
    stop_execution(eng, agent_id, (1, uuid::Uuid::nil())).await;
}

async fn stop_execution(
    eng: &RuntimeEngine,
    agent_id: &str,
    (generation, incarnation): (u64, uuid::Uuid),
) {
    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new(agent_id),
        reason: None,
        expected_execution_generation: Some(generation),
        expected_spawn_incarnation_id: Some(incarnation),
    })
    .await
    .expect("stop");
}

/// A repo-less agent gets its own directory under the worktrees root, and the
/// agent process actually runs there — the whole point being that the wire's
/// hardcoded `"."` (and the `--workdir` fallback behind it) never reaches a
/// repo-less agent's cwd.
#[tokio::test]
async fn scratch_agent_runs_in_its_own_directory() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    let spawned = spawn_scratch_agent(&eng, &mut sig, "701", None).await;
    let (pid, worktree_path, worktree_name) = spawned_parts(&spawned);

    let expected = unc_runtime::repo::scratch_workspace_dir_for(repos_dir.path(), "701");
    assert_eq!(
        worktree_path.as_deref(),
        Some(expected.as_path()),
        "AgentSpawned must report the scratch workspace so the control plane can tear it down"
    );
    assert!(expected.is_dir(), "scratch workspace must exist on disk");
    assert!(
        worktree_name.is_none(),
        "a repo-less agent is on no branch: {worktree_name:?}"
    );

    // The agent process itself must be *in* that directory, not merely told
    // about it. `/proc/<pid>/cwd` is fully resolved, so canonicalise both sides
    // (TempDir can sit under a symlinked /tmp).
    #[cfg(target_os = "linux")]
    {
        let cwd = fs::read_link(format!("/proc/{pid}/cwd")).expect("read /proc/<pid>/cwd");
        assert_eq!(
            cwd,
            fs::canonicalize(&expected).unwrap(),
            "the agent CLI must run inside its scratch workspace"
        );
    }
    let _ = pid;

    stop(&eng, "701").await;
}

#[tokio::test]
async fn scratch_spawn_refuses_to_replace_a_regular_file() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    eng.install_durable_signal_store_at(
        repos_dir.path(),
        "01TEST00000000000000000000",
        repos_dir.path().join("codex-home"),
    )
    .await
    .unwrap();
    let mut sig = eng.subscribe_signals();
    let scratch = unc_runtime::repo::scratch_workspace_dir_for(repos_dir.path(), "702");
    fs::create_dir_all(scratch.parent().unwrap()).unwrap();
    fs::write(&scratch, b"keep this file").unwrap();

    let outcome = scratch_spawn_outcome(&eng, &mut sig, "702", None, (1, uuid::Uuid::nil())).await;
    if matches!(outcome, Some(Signal::AgentSpawned { .. })) {
        stop(&eng, "702").await;
    }
    assert!(fs::symlink_metadata(&scratch).unwrap().is_file());
    assert_eq!(fs::read(&scratch).unwrap(), b"keep this file");
    let not_directory =
        std::io::Error::from_raw_os_error(rustix::io::Errno::NOTDIR.raw_os_error()).to_string();
    assert!(
        matches!(&outcome, Some(Signal::SpawnFailed { error, .. }) if error.contains(&not_directory)),
        "expected the regular file to block spawn, got {outcome:?}"
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        while !eng.active_agents().await.is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("a published failure must release the spawn reservation");

    // No WebSocket client acknowledges the failure here, so an exact stop
    // settles it. Its cleanup must also leave the occupied path alone.
    stop(&eng, "702").await;
    eng.assert_spawn_settled_for_test(&AgentId::new("702"))
        .await;
    assert_eq!(fs::read(&scratch).unwrap(), b"keep this file");

    fs::remove_file(&scratch).unwrap();
    let replacement = (2, uuid::Uuid::new_v4());
    let spawned = spawn_scratch_agent_for(&eng, &mut sig, "702", None, replacement).await;
    assert_eq!(
        spawned_parts(&spawned).1.as_deref(),
        Some(scratch.as_path())
    );
    assert!(scratch.is_dir());
    stop_execution(&eng, "702", replacement).await;
}

#[tokio::test]
async fn spawn_provisions_files_and_exports_only_agent_dir_env() {
    let repos = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new("711"),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            env: [
                ("UNC_AGENT_TMP_DIR".into(), "old".into()),
                ("UNC_ARTIFACTS_DIR".into(), "old".into()),
            ]
            .into(),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(uuid::Uuid::nil()),
            ..Default::default()
        }),
        mcp: McpConfig {
            servers: [(
                "unc".to_string(),
                McpServerEntry {
                    url: "http://127.0.0.1:1/mcp".into(),
                    headers: [("Authorization".into(), "Bearer launch-env".into())].into(),
                },
            )]
            .into(),
        },
        git: None,
        linked_repos: vec![],
        initial_prompt: None,
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".into(),
        files: vec![SpawnFile {
            path: "unc/wireframe/schema.json".into(),
            content: "{\"type\":\"object\"}".into(),
        }],
    })
    .await
    .unwrap();
    let spawned = wait_for(&mut sig, Duration::from_secs(10), |s| {
        matches!(s, Signal::AgentSpawned { .. })
    })
    .await
    .unwrap();
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    let (pid, _, _) = spawned_parts(&spawned);
    let agent_dir = repos.path().join("agents/711");
    assert_eq!(
        fs::read_to_string(agent_dir.join("unc/wireframe/schema.json")).unwrap(),
        "{\"type\":\"object\"}"
    );
    assert!(repos.path().join("runtime/711/spawn/config.json").is_file());
    #[cfg(target_os = "linux")]
    {
        let env = fs::read(format!("/proc/{pid}/environ")).unwrap();
        let vars: Vec<_> = env
            .split(|byte| *byte == 0)
            .filter_map(|entry| std::str::from_utf8(entry).ok())
            .collect();
        assert!(vars
            .iter()
            .any(|entry| *entry == format!("UNC_AGENT_DIR={}", agent_dir.display())));
        assert!(vars.contains(&"UNC_PROJECT_SLUG=unc"));
        // MCP header values reach the CLI only through its env.
        assert!(vars.contains(&"UNC_MCP_HEADER_0=Bearer launch-env"));
        assert!(!vars
            .iter()
            .any(|entry| entry.starts_with("UNC_AGENT_TMP_DIR=")
                || entry.starts_with("UNC_ARTIFACTS_DIR=")));
    }
    stop(&eng, "711").await;
}

/// Two repo-less agents must never share a cwd — the collision (one shared
/// `.claude/settings.json`, one shared session-file namespace) this whole
/// layout exists to prevent.
#[tokio::test]
async fn two_scratch_agents_get_separate_directories() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    let a = spawn_scratch_agent(&eng, &mut sig, "801", None).await;
    let b = spawn_scratch_agent(&eng, &mut sig, "802", None).await;
    let (_, path_a, _) = spawned_parts(&a);
    let (_, path_b, _) = spawned_parts(&b);

    let path_a = path_a.expect("agent 801 worktree path");
    let path_b = path_b.expect("agent 802 worktree path");
    assert_ne!(path_a, path_b);
    assert!(path_a.is_dir() && path_b.is_dir());

    // Same-named file in each: writing one must not be visible in the other.
    fs::write(path_a.join("settings.json"), b"a").unwrap();
    fs::write(path_b.join("settings.json"), b"b").unwrap();
    assert_eq!(fs::read(path_a.join("settings.json")).unwrap(), b"a");
    assert_eq!(fs::read(path_b.join("settings.json")).unwrap(), b"b");

    stop(&eng, "801").await;
    stop(&eng, "802").await;
}

/// The load-bearing one. Dormancy stops the agent and
/// blanks `worktreePath`; the wake path respawns the SAME agent id and re-sends
/// a spawn with no path of its own. The agent must land back in its old
/// directory with its files intact — otherwise every dormancy cycle silently
/// deletes the agent's local work, and collab tasks rest and wake constantly by
/// design.
#[tokio::test]
async fn respawn_reuses_the_same_scratch_workspace_and_its_contents() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    let first = spawn_scratch_agent(&eng, &mut sig, "901", None).await;
    let (_, first_path, _) = spawned_parts(&first);
    let first_path = first_path.expect("worktree path");

    // Files the agent accumulated while awake — a draft, a nested dir, and the
    // `.claude` config the adapter writes into its cwd.
    fs::write(first_path.join("draft.md"), b"# spec draft").unwrap();
    fs::create_dir_all(first_path.join("nested/deep")).unwrap();
    fs::write(first_path.join("nested/deep/notes.txt"), b"keep me").unwrap();

    // Park it, the way the dream/dormancy path does.
    stop(&eng, "901").await;
    assert!(
        first_path.is_dir(),
        "StopAgent must leave the scratch workspace on disk"
    );

    // Wake: same agent id, a resume session id, no path supplied.
    let replacement = (2, uuid::Uuid::new_v4());
    let second = spawn_scratch_agent_for(
        &eng,
        &mut sig,
        "901",
        Some("session-abc".into()),
        replacement,
    )
    .await;
    let (_, second_path, _) = spawned_parts(&second);

    assert_eq!(
        second_path.as_deref(),
        Some(first_path.as_path()),
        "a woken agent must land in its old scratch workspace"
    );
    assert_eq!(
        fs::read(first_path.join("draft.md")).unwrap(),
        b"# spec draft",
        "dormancy must not lose the agent's files"
    );
    assert_eq!(
        fs::read(first_path.join("nested/deep/notes.txt")).unwrap(),
        b"keep me"
    );

    stop_execution(&eng, "901", replacement).await;
}

#[tokio::test]
async fn checkout_removal_stops_a_live_scratch_agent_and_keeps_other_agents_files() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    eng.install_durable_signal_store_at(
        repos_dir.path(),
        "01TEST00000000000000000000",
        repos_dir.path().join("codex-home"),
    )
    .await
    .unwrap();
    let mut sig = eng.subscribe_signals();
    let spawned = spawn_scratch_agent(&eng, &mut sig, "1001", None).await;
    let path = spawned_parts(&spawned).1.unwrap();
    fs::write(path.join("notes"), b"remove").unwrap();
    let other = unc_runtime::repo::scratch_workspace_dir_for(repos_dir.path(), "1002");
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("notes"), b"keep").unwrap();

    let result = eng
        .handle_command(Command::RemoveCheckout {
            agent_id: AgentId::new("1001"),
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["done"], true, "{result}");
    assert!(eng.active_agents().await.is_empty());
    assert!(!repos_dir.path().join("agents/1001").exists());
    assert!(!repos_dir.path().join("runtime/1001").exists());
    assert!(!path.exists());
    assert_eq!(fs::read(other.join("notes")).unwrap(), b"keep");
}

/// A repo-less agent can present files from its scratch workspace and other
/// files under its agent directory.
#[tokio::test]
async fn scratch_agent_can_present_files_from_agent_dir() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    let spawned = spawn_scratch_agent(&eng, &mut sig, "1101", None).await;
    let (_, workspace, _) = spawned_parts(&spawned);
    let workspace = workspace.expect("worktree path");

    let agent_dir = repos_dir.path().join("agents").join("1101");
    assert!(
        agent_dir.is_dir(),
        "agent dir must exist for a scratch agent"
    );
    fs::write(agent_dir.join("shot.png"), b"\x89PNG\r\n\x1a\n").expect("agent dir writable");
    fs::write(workspace.join("mockup.html"), b"<h1>hi</h1>").unwrap();

    for (path, expected_mime) in [
        (workspace.join("mockup.html"), "text/html"),
        (agent_dir.join("shot.png"), "image/png"),
    ] {
        eng.handle_command(Command::PresentFile {
            upload_url: "http://localhost/upload".into(),
            max_bytes: 1_073_741_824,
            agent_id: AgentId::new("1101"),
            expected_execution_generation: 1,
            expected_spawn_incarnation_id: uuid::Uuid::nil(),
            path: path.to_str().unwrap().to_string(),
            title: "t".into(),
            present_id: "p1".into(),
        })
        .await
        .unwrap_or_else(|e| panic!("PresentFile {}: {e}", path.display()));

        let artifact = wait_for(&mut sig, Duration::from_secs(5), |s| {
            matches!(s, Signal::AgentArtifact { .. })
        })
        .await
        .unwrap_or_else(|| panic!("expected AgentArtifact for {}", path.display()));
        match artifact {
            Signal::AgentArtifact { mime_type, .. } => assert_eq!(mime_type, expected_mime),
            other => panic!("expected AgentArtifact, got {other:?}"),
        }
    }

    stop(&eng, "1101").await;
}

/// `ActiveAgents` is what the control plane reconciles against after a runtime
/// reconnect; that snapshot must carry the actual managed cwd.
#[tokio::test]
async fn active_agents_snapshot_reports_the_scratch_workspace_path() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    spawn_scratch_agent(&eng, &mut sig, "1201", None).await;

    let expected = unc_runtime::repo::scratch_workspace_dir_for(repos_dir.path(), "1201");
    let records = eng.active_agents().await;
    let rec = records
        .iter()
        .find(|r| r.id == AgentId::new("1201"))
        .expect("agent in ActiveAgents");
    assert_eq!(rec.worktree_path.as_deref(), Some(expected.as_path()));

    let snap = unc_runtime::wire::agent_record_to_snapshot(rec);
    assert_eq!(snap.worktree_path.as_deref(), expected.to_str());

    stop(&eng, "1201").await;
}

/// A repo-less agent has no git anywhere in its cwd, so the runtime must not
/// shell git out there: `git rev-parse`/`status` walk *up* the tree, and a
/// scratch workspace nested under some enclosing repository would otherwise
/// report that repository's diffs as the agent's own.
#[tokio::test]
async fn scratch_agent_emits_no_worktree_changed_signals() {
    let enclosing = tempfile::tempdir().unwrap();
    // Put the volume below a dirty Git root. If the monitor
    // ran, `git status` from the scratch workspace would find THIS repo.
    let st = std::process::Command::new("git")
        .arg("-C")
        .arg(enclosing.path())
        .arg("init")
        .status()
        .unwrap();
    assert!(st.success());
    fs::write(enclosing.path().join("enclosing.txt"), b"dirty").unwrap();

    let eng = RuntimeEngine::new().with_repos_dir(Some(enclosing.path().join("repos")));
    let mut sig = eng.subscribe_signals();

    let spawned = spawn_scratch_agent(&eng, &mut sig, "1301", None).await;
    let (_, workspace, _) = spawned_parts(&spawned);
    let workspace = workspace.expect("worktree path");
    // Something a change-monitor would certainly report.
    fs::write(workspace.join("changed.txt"), b"hello").unwrap();

    // `WorktreeChanged` is the one that exercises the `git_backed` gate — flip
    // the flag to `true` and this assertion fails with the enclosing repo's
    // `enclosing.txt` in `changed_files`. `CommitDetected`/`BranchStatus` are
    // additionally gated on `worktree_name` (absent here), so they're belt and
    // braces rather than the thing under test.
    let leaked = wait_for(&mut sig, Duration::from_secs(5), |s| {
        matches!(
            s,
            Signal::WorktreeChanged { .. }
                | Signal::CommitDetected { .. }
                | Signal::BranchStatus { .. }
        )
    })
    .await;
    assert!(
        leaked.is_none(),
        "a repo-less agent must produce no git-derived signals, got: {leaked:?}"
    );

    stop(&eng, "1301").await;
}

/// Reuse must survive a RUNTIME restart, not just a respawn within one process:
/// the directory is found on disk by an engine that has never seen this agent,
/// with no in-memory state to fall back on.
#[tokio::test]
async fn waking_onto_an_existing_workspace_preserves_it() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    // A previous runtime process left this agent's workspace behind.
    let existing = unc_runtime::repo::scratch_workspace_dir_for(repos_dir.path(), "1701");
    fs::create_dir_all(&existing).unwrap();
    fs::write(existing.join("draft.md"), b"# hard-won draft").unwrap();

    let spawned = spawn_scratch_agent(&eng, &mut sig, "1701", Some("session-x".to_string())).await;
    let (_, path, _) = spawned_parts(&spawned);
    assert_eq!(
        path.as_deref(),
        Some(existing.as_path()),
        "a cold engine must adopt the existing workspace, not mint a new one"
    );
    // Park it again, the dormancy shape.
    stop(&eng, "1701").await;

    assert!(existing.is_dir(), "reused workspace must survive");
    assert_eq!(
        fs::read(existing.join("draft.md")).unwrap(),
        b"# hard-won draft"
    );
}

/// The agent id becomes a directory component of the scratch workspace (and of
/// every other per-agent dir), so a traversing id must be refused before any
/// `create_dir_all` runs — rejection is synchronous, on the ack.
#[tokio::test]
async fn spawn_with_a_traversing_agent_id_is_rejected() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));

    for bad in ["../escape", "a/b", ".."] {
        let err = eng
            .handle_command(Command::SpawnAgent {
                task_id: "1".into(),
                agent_id: AgentId::new(bad),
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
            .expect_err("a traversing agent id must be refused");
        assert!(err.to_string().contains("invalid agent id"), "got: {err}");
    }
    let worktrees = repos_dir.path().join("worktrees");
    assert!(
        worktrees.is_dir(),
        "runtime admission intentionally creates and pins the owned root"
    );
    assert_eq!(
        fs::read_dir(&worktrees).unwrap().count(),
        0,
        "a rejected spawn must create no workspace below the admitted root"
    );
    assert!(
        !repos_dir.path().parent().unwrap().join("escape").exists(),
        "traversal must not create anything outside the admitted root"
    );
}

#[tokio::test]
async fn no_repos_dir_rejects_spawn() {
    let eng = RuntimeEngine::new();
    let error = eng
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: AgentId::new("1501"),
            adapter: "mock".into(),
            spawn: Box::new(SpawnConfig::default()),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt: None,
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".into(),
            files: Vec::new(),
        })
        .await
        .expect_err("spawn requires repos dir");
    assert!(error.to_string().contains("--repos-dir"));
}

/// Agent state is reached normally in a scratch workspace — the adapter's
/// per-cwd config writes (`.claude/settings.json` and friends) land in the
/// private directory rather than a shared one.
#[tokio::test]
async fn scratch_agent_reaches_idle() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();

    spawn_scratch_agent(&eng, &mut sig, "1601", None).await;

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

    stop(&eng, "1601").await;
}
