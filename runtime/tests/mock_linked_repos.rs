//! Linked-repo checkouts in a repo-less agent's scratch workspace.
//!
//! The control plane sends `SpawnAgent.linkedRepos` for the manager of a project
//! that has no repository of its own but links projects that do. The runtime
//! checks each one out read-only at `<scratch>/<dirName>` and remembers what it
//! created in `.unc-linked-repos.json`.
//!
//! The manifest is the whole point of these tests. The scratch workspace is the
//! AGENT's directory and it survives every respawn, so "delete what is no longer
//! linked" and "never touch what the agent made itself" are the two behaviours
//! that must not regress: without the first, revoking a project link leaves its
//! code readable forever; without the second, linking a project whose slug
//! matches a directory the agent created deletes the agent's work.

#[path = "support/repo_owner.rs"]
mod repo_owner;

use std::fs;
use std::path::Path;
use std::process::Command as StdCommand;
use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, Command, GitConfig, LinkedRepo, McpConfig, Signal, SpawnConfig, WorktreeKind,
};

/// A local repo with one commit on `main`, usable as a `repoUrl` with an empty
/// token (`auth_url` passes a token-free URL through untouched).
fn init_repo(dir: &Path, file: &str) {
    let git = |args: &[&str]| {
        StdCommand::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .status()
            .unwrap();
    };
    StdCommand::new("git")
        .arg("init")
        .args(["--initial-branch", "main"])
        .arg(dir)
        .status()
        .unwrap();
    git(&["config", "user.email", "t@t.c"]);
    git(&["config", "user.name", "t"]);
    fs::write(dir.join(file), "hello").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "init"]);
}

fn linked(dir_name: &str, repo: &Path) -> LinkedRepo {
    LinkedRepo {
        dir_name: dir_name.to_string(),
        repo_url: repo.to_string_lossy().to_string(),
        verified_owner: repo_owner::local(),
        git_token: Default::default(),
        auth_scheme: None,
        default_branch: "main".to_string(),
    }
}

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

fn spawn_command(agent_id: &str, linked_repos: Vec<LinkedRepo>) -> Command {
    Command::SpawnAgent {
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
        linked_repos,
        initial_prompt: None,
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    }
}

async fn spawn(
    eng: &RuntimeEngine,
    sig: &mut tokio::sync::broadcast::Receiver<Signal>,
    agent_id: &str,
    linked_repos: Vec<LinkedRepo>,
) -> std::path::PathBuf {
    eng.handle_command(spawn_command(agent_id, linked_repos))
        .await
        .expect("spawn");
    let spawned = wait_for(sig, Duration::from_secs(20), |s| {
        matches!(s, Signal::AgentSpawned { .. })
    })
    .await
    .expect("expected AgentSpawned");
    match spawned {
        Signal::AgentSpawned { worktree_path, .. } => worktree_path.expect("scratch workspace"),
        other => panic!("expected AgentSpawned, got {other:?}"),
    }
}

/// Stop keeping the workspace — the dormancy path a respawn comes back through.
async fn expect_spawn_refused(
    engine: &RuntimeEngine,
    signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    command: Command,
) {
    engine.handle_command(command).await.expect("spawn ACK");
    let result = wait_for(signals, Duration::from_secs(10), |signal| {
        matches!(
            signal,
            Signal::SpawnFailed { .. } | Signal::AgentSpawned { .. }
        )
    })
    .await;
    assert!(
        matches!(result, Some(Signal::SpawnFailed { .. })),
        "{result:?}"
    );
}

async fn stop_keeping_workspace(eng: &RuntimeEngine, agent_id: &str) {
    eng.handle_command(Command::StopAgent {
        agent_id: AgentId::new(agent_id),
        reason: None,
        keep_worktree: true,
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
    })
    .await
    .expect("stop");
    // The engine drops the handle on the stop path; give it a beat so the
    // respawn below is not refused by the duplicate-spawn guard.
    tokio::time::sleep(Duration::from_millis(300)).await;
}

/// The manifest lives in runtime-owned space, NOT in the agent's workspace —
/// the whole point being that the agent cannot rewrite the record that
/// authorises deleting its directories.
fn manifest_path(repos_dir: &Path, agent_id: &str) -> std::path::PathBuf {
    unc_runtime::repo::linked_repos_manifest_for(repos_dir, agent_id)
}

fn manifest_dirs(repos_dir: &Path, agent_id: &str) -> Vec<String> {
    let text = fs::read_to_string(manifest_path(repos_dir, agent_id)).expect("manifest");
    let v: serde_json::Value = serde_json::from_str(&text).expect("manifest json");
    v["repos"]
        .as_array()
        .expect("repos array")
        .iter()
        .map(|e| {
            e["repo_url"]
                .as_str()
                .map(|_| ())
                .map(|_| e["dir"].as_str().expect("dir").to_string())
                .expect("entry")
        })
        .collect()
}

fn head_is_detached(worktree: &Path) -> bool {
    let out = StdCommand::new("git")
        .arg("-C")
        .arg(worktree)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).trim() == "HEAD"
}

#[tokio::test]
async fn linked_repos_are_checked_out_detached_and_recorded() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let be = src.path().join("be");
    let fe = src.path().join("fe");
    fs::create_dir_all(&be).unwrap();
    fs::create_dir_all(&fe).unwrap();
    init_repo(&be, "server.rs");
    init_repo(&fe, "app.tsx");

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(
        &eng,
        &mut sig,
        "5101",
        vec![linked("be", &be), linked("fe", &fe)],
    )
    .await;

    assert_eq!(
        fs::read_to_string(scratch.join("be/server.rs")).unwrap(),
        "hello"
    );
    assert_eq!(
        fs::read_to_string(scratch.join("fe/app.tsx")).unwrap(),
        "hello"
    );
    assert!(
        head_is_detached(&scratch.join("be")),
        "a linked checkout is detached — it is for reading, not for committing"
    );
    assert_eq!(
        manifest_dirs(repos_dir.path(), "5101"),
        vec!["be".to_string(), "fe".to_string()]
    );
    assert!(
        !scratch.join(".unc-linked-repos.json").exists(),
        "the ownership record must not sit in the agent's own writable workspace"
    );
}

/// Revocation. Dropping a project link shrinks the incoming set; the manifest is
/// what knows the old checkout is still on disk, so it is what gets it deleted.
#[tokio::test]
async fn a_revoked_link_is_reclaimed_on_the_next_spawn() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let be = src.path().join("be");
    let fe = src.path().join("fe");
    fs::create_dir_all(&be).unwrap();
    fs::create_dir_all(&fe).unwrap();
    init_repo(&be, "server.rs");
    init_repo(&fe, "app.tsx");

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(
        &eng,
        &mut sig,
        "5102",
        vec![linked("be", &be), linked("fe", &fe)],
    )
    .await;
    // Whatever the agent itself put in its workspace must outlive every one of
    // these reconciles.
    fs::write(scratch.join("notes.md"), "mine").unwrap();
    stop_keeping_workspace(&eng, "5102").await;

    let scratch = spawn(&eng, &mut sig, "5102", vec![linked("be", &be)]).await;
    assert!(
        scratch.join("be/server.rs").exists(),
        "the still-linked repo stays"
    );
    assert!(
        !scratch.join("fe").exists(),
        "the revoked repo's checkout must be gone, not merely stale"
    );
    assert_eq!(
        manifest_dirs(repos_dir.path(), "5102"),
        vec!["be".to_string()]
    );
    assert_eq!(
        fs::read_to_string(scratch.join("notes.md")).unwrap(),
        "mine"
    );

    // Every link revoked: an empty set is an instruction, not a no-op.
    stop_keeping_workspace(&eng, "5102").await;
    let scratch = spawn(&eng, &mut sig, "5102", vec![]).await;
    assert!(!scratch.join("be").exists());
    assert!(
        !manifest_path(repos_dir.path(), "5102").exists(),
        "owning nothing means recording nothing"
    );
    assert_eq!(
        fs::read_to_string(scratch.join("notes.md")).unwrap(),
        "mine"
    );
}

fn is_root() -> bool {
    StdCommand::new("id")
        .arg("-u")
        .output()
        .map(|out| String::from_utf8_lossy(&out.stdout).trim() == "0")
        .unwrap_or(false)
}

fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

/// A `go build` inside a linked checkout leaves Go's module cache there:
/// `0555` directories and `0444` files. Revocation still removes it all.
#[tokio::test]
async fn a_revoked_checkout_holding_a_read_only_module_cache_is_reclaimed() {
    if is_root() {
        return;
    }
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let fe = src.path().join("fe");
    fs::create_dir_all(&fe).unwrap();
    init_repo(&fe, "app.tsx");

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(&eng, &mut sig, "5106", vec![linked("fe", &fe)]).await;
    let module = scratch.join("fe/gopath/pkg/mod/example.com/m@v1.0.0");
    fs::create_dir_all(&module).unwrap();
    fs::write(module.join("go.mod"), "module example.com/m").unwrap();
    set_mode(&module.join("go.mod"), 0o444);
    // `m@v1.0.0`, `example.com`, `mod`, `pkg`, deepest first.
    for dir in module.ancestors().take(4) {
        set_mode(dir, 0o555);
    }
    stop_keeping_workspace(&eng, "5106").await;

    let scratch = spawn(&eng, &mut sig, "5106", vec![]).await;
    assert!(!scratch.join("fe").exists());
    assert!(!manifest_path(repos_dir.path(), "5106").exists());
}

/// A denied walk repairs runtime-owned directories in-process and retries, so a
/// revoked checkout holding an own directory nobody can search is gone on the
/// first reconcile. A tree owned by another uid on a runtime without an owned
/// daemon fails, and keeps its claim and `.git` for the retry.
#[tokio::test]
async fn an_unsearchable_checkout_dir_is_repaired_and_removed() {
    if is_root() {
        return;
    }
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let fe = src.path().join("fe");
    fs::create_dir_all(&fe).unwrap();
    init_repo(&fe, "app.tsx");

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(&eng, &mut sig, "5107", vec![linked("fe", &fe)]).await;
    let sealed = scratch.join("fe/sealed");
    fs::create_dir_all(&sealed).unwrap();
    fs::write(sealed.join("held"), "x").unwrap();
    set_mode(&sealed, 0o000);
    stop_keeping_workspace(&eng, "5107").await;

    let scratch = spawn(&eng, &mut sig, "5107", vec![]).await;
    assert!(!scratch.join("fe").exists());
    assert!(!manifest_path(repos_dir.path(), "5107").exists());
}

/// The destructive case this design exists to prevent: a linked project whose
/// slug collides with a directory the agent created itself.
#[tokio::test]
async fn a_directory_the_agent_made_is_never_clobbered() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let be = src.path().join("be");
    fs::create_dir_all(&be).unwrap();
    init_repo(&be, "server.rs");

    // The agent's own `be/` directory, in place before the link exists.
    let (scratch_pre, _) =
        unc_runtime::repo::ensure_scratch_workspace(repos_dir.path(), "5103").unwrap();
    fs::create_dir_all(scratch_pre.join("be")).unwrap();
    fs::write(scratch_pre.join("be/draft.md"), "agent's own work").unwrap();

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(&eng, &mut sig, "5103", vec![linked("be", &be)]).await;

    assert_eq!(
        fs::read_to_string(scratch.join("be/draft.md")).unwrap(),
        "agent's own work",
        "an unmanaged directory must survive untouched"
    );
    assert!(
        !scratch.join("be/server.rs").exists(),
        "and nothing may be checked out over it"
    );
    assert!(
        !manifest_path(repos_dir.path(), "5103").exists(),
        "a refused checkout is not owned, so it must not be recorded"
    );
}

/// The manifest alone must never condemn a directory.
///
/// It lives outside the workspace, but suppose it is forged anyway (a bad
/// write, a hand edit, an agent that reached up out of its cwd): an entry
/// naming a directory the agent created is not evidence, because git has no
/// worktree registration for it. Ownership needs both halves to agree.
#[tokio::test]
async fn a_forged_manifest_entry_cannot_delete_the_agents_own_directory() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let be = src.path().join("be");
    fs::create_dir_all(&be).unwrap();
    init_repo(&be, "server.rs");

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(&eng, &mut sig, "5108", vec![linked("be", &be)]).await;
    fs::create_dir_all(scratch.join("notes")).unwrap();
    fs::write(scratch.join("notes/plan.md"), "months of work").unwrap();
    stop_keeping_workspace(&eng, "5108").await;

    // Claim ownership of the agent's `notes/` — and of a checkout of the WRONG
    // repo for `be/`, the other way a record can lie.
    let forged = format!(
        r#"{{"version":1,"repos":[{{"dir":"notes","repo_url":"{url}"}},{{"dir":"be","repo_url":"https://example.com/o/somewhere-else"}}]}}"#,
        url = be.to_string_lossy()
    );
    fs::write(manifest_path(repos_dir.path(), "5108"), &forged).unwrap();

    // Nothing is linked any more, so a manifest-trusting reconcile would delete
    // both directories.
    let restarted = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut restarted_signals = restarted.subscribe_signals();
    expect_spawn_refused(
        &restarted,
        &mut restarted_signals,
        spawn_command("5108", vec![]),
    )
    .await;
    assert_eq!(
        fs::read_to_string(manifest_path(repos_dir.path(), "5108")).unwrap(),
        forged
    );
    assert_eq!(
        fs::read_to_string(scratch.join("notes/plan.md")).unwrap(),
        "months of work",
        "a directory git never registered as a worktree is not ours to delete"
    );
    assert!(
        scratch.join("be/server.rs").exists(),
        "a checkout recorded against the wrong repo is not ours to delete either"
    );
}

fn manifest_entries(repos_dir: &Path, agent_id: &str) -> Vec<(String, String)> {
    let path = manifest_path(repos_dir, agent_id);
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let v: serde_json::Value = serde_json::from_str(&text).expect("manifest json");
    v["repos"]
        .as_array()
        .expect("repos array")
        .iter()
        .map(|e| {
            (
                e["dir"].as_str().expect("dir").to_string(),
                e["repo_url"].as_str().expect("repo_url").to_string(),
            )
        })
        .collect()
}

/// A linked project keeps its slug when its repository URL changes, so the
/// same directory must move to the new repository instead of keeping the old
/// checkout forever.
#[tokio::test]
async fn a_repo_url_change_replaces_the_checkout_at_the_same_dir() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let old = src.path().join("old");
    let new = src.path().join("new");
    fs::create_dir_all(&old).unwrap();
    fs::create_dir_all(&new).unwrap();
    init_repo(&old, "old.rs");
    init_repo(&new, "new.rs");

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(&eng, &mut sig, "5110", vec![linked("be", &old)]).await;
    assert!(scratch.join("be/old.rs").exists());
    stop_keeping_workspace(&eng, "5110").await;

    let scratch = spawn(&eng, &mut sig, "5110", vec![linked("be", &new)]).await;
    assert!(
        scratch.join("be/new.rs").exists(),
        "the new repository is checked out at the unchanged directory"
    );
    assert!(
        !scratch.join("be/old.rs").exists(),
        "the old repository's tree is gone"
    );
    assert_eq!(
        manifest_entries(repos_dir.path(), "5110"),
        vec![("be".to_string(), new.to_string_lossy().to_string())]
    );
}

/// The old tree goes before the new repository is prepared: a replacement
/// whose clone fails must not leave the old checkout at the slug.
#[tokio::test]
async fn a_repo_url_change_reclaims_the_old_checkout_even_when_the_new_clone_fails() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let old = src.path().join("old");
    let unreachable = src.path().join("missing");
    fs::create_dir_all(&old).unwrap();
    init_repo(&old, "old.rs");

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(&eng, &mut sig, "5114", vec![linked("be", &old)]).await;
    assert!(scratch.join("be/old.rs").exists());
    stop_keeping_workspace(&eng, "5114").await;

    let scratch = spawn(&eng, &mut sig, "5114", vec![linked("be", &unreachable)]).await;
    assert!(
        !scratch.join("be").exists(),
        "a failed replacement must not leave the old tree in place"
    );
    assert!(manifest_entries(repos_dir.path(), "5114").is_empty());
}

/// Two different repositories whose URLs flatten to one bare-clone cache key.
/// Each URL gets its own physical store and the revoked checkout disappears.
#[tokio::test]
async fn a_repo_url_change_to_a_colliding_legacy_key_is_isolated() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let old = src.path().join("x-y").join("z");
    let new = src.path().join("x").join("y-z");
    fs::create_dir_all(&old).unwrap();
    fs::create_dir_all(&new).unwrap();
    init_repo(&old, "old.rs");
    init_repo(&new, "new.rs");
    assert_eq!(
        unc_runtime::repo::normalize_repo_name(&old.to_string_lossy()),
        unc_runtime::repo::normalize_repo_name(&new.to_string_lossy()),
        "fixture precondition: one cache key"
    );

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(&eng, &mut sig, "5111", vec![linked("be", &old)]).await;
    assert!(scratch.join("be/old.rs").exists());
    let old_registration = fs::read_to_string(scratch.join("be/.git")).unwrap();
    stop_keeping_workspace(&eng, "5111").await;

    let scratch = spawn(&eng, &mut sig, "5111", vec![linked("be", &new)]).await;
    let new_registration = fs::read_to_string(scratch.join("be/.git")).unwrap();
    assert_ne!(old_registration, new_registration);
    assert!(!scratch.join("be/old.rs").exists());
    assert!(scratch.join("be/new.rs").exists());
}

/// Replacement goes through the same git witness as revocation: a directory
/// the agent put where the old checkout was is never deleted.
#[tokio::test]
async fn a_repo_url_change_never_deletes_an_agent_directory_at_the_dir() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let old = src.path().join("old");
    let new = src.path().join("new");
    fs::create_dir_all(&old).unwrap();
    fs::create_dir_all(&new).unwrap();
    init_repo(&old, "old.rs");
    init_repo(&new, "new.rs");

    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let mut sig = eng.subscribe_signals();
    let scratch = spawn(&eng, &mut sig, "5112", vec![linked("be", &old)]).await;
    stop_keeping_workspace(&eng, "5112").await;
    fs::remove_dir_all(scratch.join("be")).unwrap();
    fs::create_dir_all(scratch.join("be")).unwrap();
    fs::write(scratch.join("be/draft.md"), "agent's own work").unwrap();

    let before = fs::read(manifest_path(repos_dir.path(), "5112")).unwrap();
    expect_spawn_refused(
        &eng,
        &mut sig,
        spawn_command("5112", vec![linked("be", &new)]),
    )
    .await;
    assert_eq!(
        fs::read_to_string(scratch.join("be/draft.md")).unwrap(),
        "agent's own work"
    );
    assert!(!scratch.join("be/new.rs").exists());
    assert_eq!(
        fs::read(manifest_path(repos_dir.path(), "5112")).unwrap(),
        before
    );
}

/// An existing bare store that cannot say which repository it holds is
/// refused before any fetch or checkout.
#[tokio::test]
async fn a_linked_checkout_is_refused_when_the_bare_store_has_no_origin() {
    let repos_dir = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let be = src.path().join("be");
    fs::create_dir_all(&be).unwrap();
    init_repo(&be, "server.rs");
    let url = be.to_string_lossy().to_string();
    let bare = unc_runtime::repo::bare_clone_dir_for(repos_dir.path(), &url);
    let status = StdCommand::new("git")
        .args(["clone", "--bare", "--quiet"])
        .arg(&be)
        .arg(&bare)
        .status()
        .unwrap();
    assert!(status.success());
    let status = StdCommand::new("git")
        .arg("-C")
        .arg(&bare)
        .args(["remote", "remove", "origin"])
        .status()
        .unwrap();
    assert!(status.success());

    let git_out = |args: &[&str]| {
        let out = StdCommand::new("git")
            .arg("-C")
            .arg(&bare)
            .args(args)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).to_string()
    };
    let refs_before = git_out(&["for-each-ref"]);
    let config_before = fs::read_to_string(bare.join("config")).unwrap();
    assert!(refs_before.contains("refs/heads/main"));

    use unc_runtime::types::{ExitReason, RuntimeFailureScope, RuntimeOperation};

    let engine = RuntimeEngine::new()
        .try_with_repos_dir(Some(repos_dir.path().to_path_buf()))
        .unwrap();
    let mut signals = engine.subscribe_signals();
    let mut command = spawn_command("5113", vec![linked("be", &be)]);
    let token = uuid::Uuid::new_v4();
    let Command::SpawnAgent { spawn, .. } = &mut command else {
        unreachable!()
    };
    spawn.execution_generation = Some(1);
    spawn.spawn_incarnation_id = Some(token);
    engine
        .handle_command(command)
        .await
        .expect("scratch spawn ACK");

    // Non-auth linked failures are best effort and reported independently
    // of scratch startup. Both must identify this execution.
    let mut reported = false;
    let mut spawned = false;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !reported || !spawned {
            match signals.recv().await.unwrap() {
                Signal::RuntimeOperationFailed(failure) => {
                    assert!(!reported);
                    assert_eq!(failure.operation, RuntimeOperation::LinkedRepoCheckout);
                    assert!(failure.error.contains("unclassified bucket"), "{failure:?}");
                    assert!(matches!(failure.scope, RuntimeFailureScope::Execution {
                        agent_id, execution_generation: 1, spawn_incarnation_id, ..
                    } if agent_id.0 == "5113" && spawn_incarnation_id == token));
                    reported = true;
                }
                Signal::AgentSpawned {
                    agent_id,
                    execution_generation,
                    spawn_incarnation_id,
                    worktree_path,
                    ..
                } => {
                    assert!(!spawned);
                    assert_eq!(agent_id.0, "5113");
                    assert_eq!(execution_generation, Some(1));
                    assert_eq!(spawn_incarnation_id, Some(token));
                    assert_eq!(
                        worktree_path.unwrap(),
                        repos_dir
                            .path()
                            .canonicalize()
                            .unwrap()
                            .join("agents/5113/scratch")
                    );
                    spawned = true;
                }
                signal @ (Signal::SpawnFailed { .. } | Signal::AgentExited { .. }) => {
                    panic!("{signal:?}")
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    engine
        .handle_command(Command::StopAgent {
            agent_id: AgentId::new("5113"),
            reason: None,
            keep_worktree: true,
            expected_execution_generation: Some(1),
            expected_spawn_incarnation_id: Some(token),
        })
        .await
        .unwrap();
    let mut stopped = false;
    while let Ok(signal) = signals.try_recv() {
        match signal {
            Signal::AgentExited {
                agent_id,
                execution_generation: Some(1),
                spawn_incarnation_id: Some(id),
                exit_reason: ExitReason::Stopped,
                ..
            } if agent_id.0 == "5113" && id == token && !stopped => stopped = true,
            Signal::AgentSpawned { .. }
            | Signal::AgentExited { .. }
            | Signal::SpawnFailed { .. }
            | Signal::RuntimeOperationFailed(_) => panic!("unexpected signal: {signal:?}"),
            _ => {}
        }
    }
    assert!(stopped);
    assert!(!repos_dir.path().join("agents/5113/scratch/be").exists());
    assert!(manifest_entries(repos_dir.path(), "5113").is_empty());
    assert_eq!(
        git_out(&["for-each-ref"]),
        refs_before,
        "refusal leaves the store's refs alone"
    );
    assert_eq!(
        fs::read_to_string(bare.join("config")).unwrap(),
        config_before,
        "refusal leaves the store's config alone"
    );
}

#[tokio::test]
async fn ack_rejects_unusable_linked_repo_payloads() {
    let repos_dir = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_path_buf()));
    let src = tempfile::tempdir().unwrap();
    let be = src.path().join("be");
    fs::create_dir_all(&be).unwrap();
    init_repo(&be, "server.rs");

    let mut traversal = linked("be", &be);
    traversal.dir_name = "../escape".into();
    let err = eng
        .handle_command(spawn_command("5104", vec![traversal]))
        .await
        .expect_err("a directory name that is not a single component must be refused");
    assert!(
        err.to_string().contains("invalid linked repo directory"),
        "{err}"
    );

    let err = eng
        .handle_command(spawn_command(
            "5105",
            vec![linked("be", &be), linked("be", &be)],
        ))
        .await
        .expect_err("two checkouts cannot share a directory");
    assert!(
        err.to_string().contains("duplicate linked repo directory"),
        "{err}"
    );

    // With a gitConfig the agent has a real worktree, not a scratch workspace —
    // dropping clones inside it would show up as untracked dirs in its diffs.
    let with_git = Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new("5107"),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: std::path::PathBuf::from("."),
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: Some(GitConfig {
            repo_url: be.to_string_lossy().to_string(),
            verified_owner: repo_owner::local(),
            git_token: Default::default(),
            auth_scheme: None,
            worktree: WorktreeKind::Detached {
                parent_branch: "main".into(),
            },
            user_name: None,
            user_email: None,
        }),
        linked_repos: vec![linked("be", &be)],
        initial_prompt: None,
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    };
    let err = eng
        .handle_command(with_git)
        .await
        .expect_err("linkedRepos belongs to a repo-less spawn only");
    assert!(err.to_string().contains("repo-less spawn"), "{err}");
}

#[tokio::test]
async fn restart_refuses_to_launch_over_a_linked_checkout_with_no_manifest() {
    let repos_dir = tempfile::tempdir().unwrap();
    let source = tempfile::tempdir().unwrap();
    init_repo(source.path(), "source.rs");
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_owned()));
    let mut signals = engine.subscribe_signals();
    let scratch = spawn(
        &engine,
        &mut signals,
        "5116",
        vec![linked("be", source.path())],
    )
    .await;
    stop_keeping_workspace(&engine, "5116").await;
    fs::remove_file(manifest_path(repos_dir.path(), "5116")).unwrap();

    let restarted = RuntimeEngine::new().with_repos_dir(Some(repos_dir.path().to_owned()));
    let mut signals = restarted.subscribe_signals();
    expect_spawn_refused(&restarted, &mut signals, spawn_command("5116", vec![])).await;
    assert!(scratch.join("be/.git").is_file());
    assert!(scratch.join("be/source.rs").is_file());
    assert!(restarted.active_agents().await.is_empty());
}
