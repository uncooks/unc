use super::*;
use crate::git_transport::test_forge::git;
use crate::ws_client::{
    DurableSignalStore, ExitedAgentDisposition, ExitedAgentTerminalKind, ReviewProof,
};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use uuid::Uuid;

struct Fixture {
    engine: Arc<RuntimeEngine>,
    store: Arc<DurableSignalStore>,
    id: AgentId,
    url: String,
    path: PathBuf,
    first: String,
    second: String,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Attempt {
    Ordinary,
    Review,
    Conflict,
    ChangedIdentity,
    LaunchFailure,
    FetchFailure,
    StopBeforeCreation,
    DiscardAfterVerification,
    KeepDuringToolchains,
    DiscardDuringToolchains,
    StopBeforeLaunch,
}

struct Gate(Arc<crate::blocking::DelayGate>);
impl Drop for Gate {
    fn drop(&mut self) {
        self.0.release();
    }
}

impl Fixture {
    fn stop(&self, n: u64, keep_worktree: bool) -> Command {
        Command::StopAgent {
            agent_id: self.id.clone(),
            reason: None,
            keep_worktree,
            expected_execution_generation: Some(n),
            expected_spawn_incarnation_id: Some(Uuid::from_u128(n.into())),
        }
    }

    async fn run_until_terminal(&self, n: u64, sha: &str, kind: Attempt) -> Signal {
        use Attempt::*;
        let token = Uuid::from_u128(n.into());
        let mut command = tests::mock_spawn_command(&self.id, n, token);
        let mut config = tests::git_for_expected_parent(false, None);
        config.repo_url = self.url.clone();
        config.verified_owner = tests::spawn_test_owner("local");
        let WorktreeKind::Branch {
            review_head_sha,
            branch,
            ..
        } = &mut config.worktree
        else {
            unreachable!()
        };
        *branch = format!("validator/{}", self.id.0);
        *review_head_sha = (kind != Ordinary).then(|| sha.into());
        let Command::SpawnAgent { git, .. } = &mut command else {
            unreachable!()
        };
        *git = Some(config);
        let gate = Gate(Arc::default());
        match kind {
            StopBeforeCreation | DiscardAfterVerification => {
                *self.engine.spawn_git_gate.lock().unwrap() = Some(gate.0.clone())
            }
            StopBeforeLaunch => self.engine.hold_launch_for_test(gate.0.clone()),
            LaunchFailure => self.engine.fail_next_launch.store(true, Ordering::SeqCst),
            _ => {}
        }
        let mut signals = self.engine.subscribe_signals();
        // An ACK can retire the durable key before its cleanup releases the lease.
        let lease = self.engine.claim_agent_operation(&self.id).await;
        self.engine.assert_spawn_settled_for_test(&self.id).await;
        drop(lease);
        let waiting = matches!(kind, KeepDuringToolchains | DiscardDuringToolchains);
        if waiting {
            let home = tempfile::tempdir().unwrap();
            let state = crate::toolchain::ToolchainState::with_home(
                home.path().join("hook"),
                home.path().to_owned(),
            );
            state.mark_admitted();
            let engine = self.engine.as_ref().clone().with_toolchains(Some(state));
            engine.handle_command(command).await.unwrap();
            engine
                .handle_command(self.stop(n, kind == KeepDuringToolchains))
                .await
                .unwrap();
        } else {
            self.engine.handle_command(command).await.unwrap();
        }
        if matches!(
            kind,
            StopBeforeCreation | StopBeforeLaunch | DiscardAfterVerification
        ) {
            while gate.0.entered() == 0 {
                tokio::task::yield_now().await;
            }
            if kind == DiscardAfterVerification {
                assert_eq!(
                    self.proof().await.workspace.target_inode,
                    fs::metadata(&self.path).unwrap().ino()
                );
                assert!(self
                    .store
                    .session_execution(self.id.0.clone())
                    .await
                    .unwrap()
                    .is_none());
            }
            let cancel = self.engine.spawning.read().await[&self.id].cancel.clone();
            let (stop, ()) = tokio::join!(
                self.engine
                    .handle_command(self.stop(n, kind != DiscardAfterVerification)),
                async {
                    while !cancel.load(Ordering::SeqCst) {
                        tokio::task::yield_now().await;
                    }
                    gate.0.release();
                }
            );
            stop.unwrap();
        }
        let outcome = loop {
            let signal = signals.recv().await.unwrap();
            match &signal {
                Signal::AgentSpawned {
                    agent_id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                }
                | Signal::SpawnFailed {
                    agent_id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                }
                | Signal::AgentExited {
                    agent_id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } if agent_id == &self.id
                    && *execution_generation == Some(n)
                    && *spawn_incarnation_id == Some(token) =>
                {
                    break signal
                }
                _ => {}
            }
        };
        match (&outcome, kind) {
            (
                Signal::AgentSpawned {
                    worktree_path: Some(path),
                    ..
                },
                Ordinary | Review,
            ) => {
                assert_eq!(path, &self.path);
                if kind == Ordinary {
                    assert!(self
                        .store
                        .review_proof(self.id.0.clone())
                        .await
                        .unwrap()
                        .is_none());
                    self.engine
                        .handle_command(Command::CheckoutReviewHead {
                            agent_id: self.id.clone(),
                            sha: sha.into(),
                            expected_execution_generation: n,
                            expected_spawn_incarnation_id: token,
                        })
                        .await
                        .unwrap();
                    self.engine
                        .handle_command(Command::SendInput {
                            agent_id: self.id.clone(),
                            text: "review".into(),
                            triggering_event_id: None,
                            delivery_attempt_id: None,
                            review_head_sha: Some(sha.into()),
                            expected_execution_generation: n,
                            expected_spawn_incarnation_id: token,
                        })
                        .await
                        .unwrap();
                }
                assert!(worktree::review_head_matches(path, sha));
                self.engine
                    .handle_command(self.stop(n, true))
                    .await
                    .unwrap();
            }
            (Signal::SpawnFailed { error, .. }, FetchFailure) => {
                assert!(error.to_lowercase().contains("fetch"), "{error}")
            }
            (Signal::SpawnFailed { error, .. }, LaunchFailure) => {
                assert!(error.contains("injected adapter launch failure"), "{error}")
            }
            (Signal::SpawnFailed { error, .. }, Conflict) => {
                assert!(error.contains("ReviewCheckoutFailed"), "{error}")
            }
            (Signal::SpawnFailed { error, .. }, ChangedIdentity) => assert!(
                error.contains("identity") || error.contains("owns this workspace"),
                "{error}"
            ),
            (
                Signal::AgentExited {
                    exit_reason: crate::types::ExitReason::Stopped,
                    ..
                },
                StopBeforeCreation
                | StopBeforeLaunch
                | KeepDuringToolchains
                | DiscardDuringToolchains
                | DiscardAfterVerification,
            ) => {}
            _ => panic!("{n} {kind:?}: {outcome:?}"),
        }
        outcome
    }

    async fn attempt(&self, n: u64, sha: &str, kind: Attempt) {
        use Attempt::*;
        let outcome = Box::pin(self.run_until_terminal(n, sha, kind)).await;
        if matches!(kind, DiscardDuringToolchains | DiscardAfterVerification) {
            self.engine.assert_spawn_settled_for_test(&self.id).await;
            return;
        }
        let supersedes = matches!(
            kind,
            Conflict | StopBeforeLaunch | LaunchFailure | FetchFailure
        ) && n > 1;
        self.wait_for_ack(n, outcome, supersedes).await;
    }

    async fn wait_for_ack(&self, n: u64, outcome: Signal, supersedes: bool) {
        let token = Uuid::from_u128(n.into());
        // Wait on the ACKed key and its service disposition, never resubmit a spawn.
        loop {
            let key = (self.id.0.clone(), Some(n), Some(token));
            if let Some(record) = self.store.exited_agent(key).await.unwrap() {
                if record.phase.is_acknowledged()
                    && record.service_disposition == ExitedAgentDisposition::Cleaned
                {
                    assert!(record.envelope_json.is_none());
                    assert_eq!(
                        record.terminal_kind,
                        if matches!(outcome, Signal::SpawnFailed { .. }) {
                            ExitedAgentTerminalKind::SpawnFailed
                        } else {
                            ExitedAgentTerminalKind::AgentExited
                        }
                    );
                    if supersedes {
                        assert!(
                            record
                                .superseded
                                .contains(&(Some(n - 1), Some(Uuid::from_u128((n - 1).into())))),
                            "{record:?}"
                        );
                    }
                    break;
                }
            }
            tokio::task::yield_now().await;
        }
        let lease = self.engine.claim_agent_operation(&self.id).await;
        self.engine.assert_spawn_settled_for_test(&self.id).await;
        drop(lease);
    }

    async fn proof(&self) -> ReviewProof {
        self.store
            .review_proof(self.id.0.clone())
            .await
            .unwrap()
            .unwrap()
    }

    async fn refuse_replacement_then_retry(&self, n: u64, target: &str) {
        let proof = self.proof().await;
        let saved = tempfile::tempdir().unwrap();
        let parked = saved.path().join("original");
        let original = git(&self.path, &["rev-parse", "HEAD"]);
        fs::rename(&self.path, &parked).unwrap();
        fs::create_dir(&self.path).unwrap();
        fs::copy(parked.join(".git"), self.path.join(".git")).unwrap();
        assert_eq!(git(&self.path, &["rev-parse", "HEAD"]), original);
        self.attempt(n, &original, Attempt::ChangedIdentity).await;
        assert_eq!(self.proof().await, proof);
        fs::remove_dir_all(&self.path).unwrap();
        fs::rename(&parked, &self.path).unwrap();
        self.attempt(n + 1, target, Attempt::Review).await;
        assert_eq!(
            fs::metadata(&self.path).unwrap().ino(),
            proof.workspace.target_inode
        );
        assert!(worktree::review_head_matches(&self.path, target));
        assert_eq!(fs::read(self.path.join("notes")).unwrap(), b"keep");
        assert!(self.proof().await.installed);
    }
}

#[tokio::test]
async fn review_provenance_survives_socket_ack_and_compaction() {
    use Attempt::*;
    let root = tempfile::tempdir().unwrap();
    let origin = tempfile::tempdir().unwrap();
    git(origin.path(), &["init", "-b", "goal/source"]);
    fs::write(origin.path().join("seed"), "first").unwrap();
    git(origin.path(), &["add", "seed"]);
    git(origin.path(), &["commit", "-m", "first"]);
    let first = git(origin.path(), &["rev-parse", "HEAD"]);
    fs::write(origin.path().join("seed"), "second").unwrap();
    git(origin.path(), &["commit", "-am", "second"]);
    let second = git(origin.path(), &["rev-parse", "HEAD"]);
    let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos"))));
    let store = Arc::new(
        DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
            .await
            .unwrap(),
    );
    engine
        .install_durable_signal_store(store.clone())
        .await
        .unwrap();
    let (_peer, ack_gate) =
        crate::ws_client::review_ack_peer(root.path(), engine.clone(), store.clone()).await;
    let layout = engine
        .repo_store()
        .unwrap()
        .provisional(&repo::RepoBinding::local(origin.path()).unwrap())
        .unwrap();
    for (name, kind) in [
        ("conflict", Conflict),
        ("prelaunch", StopBeforeLaunch),
        ("failed", LaunchFailure),
        ("first-failure", LaunchFailure),
        ("first-stop", StopBeforeLaunch),
        ("before", StopBeforeCreation),
        ("discard", LaunchFailure),
        ("early-discard", DiscardDuringToolchains),
        ("discard-conflict", Conflict),
        ("delayed-discard", Conflict),
        ("stale-discard", Review),
        ("discard-missing", Conflict),
    ] {
        let r = Fixture {
            engine: engine.clone(),
            store: store.clone(),
            id: AgentId::new(name),
            url: origin.path().to_str().unwrap().into(),
            path: layout.worktree_path(name).unwrap(),
            first: first.clone(),
            second: second.clone(),
        };
        tokio::time::timeout(Duration::from_secs(30), async {
            if name == "discard-missing" {
                r.attempt(1, &"ab".repeat(20), kind).await;
                assert!(!r.proof().await.installed);
                assert!(store
                    .session_execution(name.into())
                    .await
                    .unwrap()
                    .is_none());
                engine.handle_command(r.stop(1, false)).await.unwrap();
                assert!(!r.path.exists());
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                r.attempt(2, &r.first, Review).await;
                return;
            }
            if name == "before" {
                r.attempt(1, &r.first, kind).await;
                assert!(!r.path.exists());
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                r.attempt(2, &r.first, Review).await;
                return;
            }
            if name.starts_with("first-") {
                r.attempt(1, &r.first, kind).await;
                assert!(!r.proof().await.installed);
                fs::write(r.path.join("notes"), "keep").unwrap();
                r.refuse_replacement_then_retry(2, &r.first).await;
                return;
            }
            r.attempt(1, &r.first, Ordinary).await;
            let proof = r.proof().await;
            assert!(proof.installed);
            fs::write(r.path.join("notes"), "keep").unwrap();
            if kind == Conflict {
                fs::write(r.path.join("seed"), "dirty").unwrap();
            }
            if matches!(name, "delayed-discard" | "stale-discard") {
                let hold = ack_gate.lock().await;
                let outcome = Box::pin(r.run_until_terminal(2, &r.second, kind)).await;
                engine.handle_command(r.stop(2, true)).await.unwrap();
                let exit = |n: u64| (name.to_owned(), Some(n), Some(Uuid::from_u128(n.into())));
                assert!(!store
                    .exited_agent(exit(2))
                    .await
                    .unwrap()
                    .unwrap()
                    .phase
                    .is_acknowledged());
                assert!(store.exited_agent(exit(1)).await.unwrap().is_some());
                let stop = engine.handle_command(r.stop(1, false)).await;
                if kind == Conflict {
                    stop.unwrap();
                    assert!(!r.path.exists());
                    assert!(store.review_proof(name.into()).await.unwrap().is_none());
                    assert!(store.exited_agent(exit(1)).await.unwrap().is_none());
                    assert_eq!(
                        store
                            .session_locator(name.into())
                            .await
                            .unwrap()
                            .unwrap()
                            .execution
                            .unwrap()
                            .key
                            .generation,
                        1
                    );
                } else {
                    let err = stop.unwrap_err();
                    assert!(
                        err.to_string()
                            .contains("review checkout cleanup owner changed"),
                        "{err}"
                    );
                    let retained = store.exited_agent(exit(1)).await.unwrap().unwrap();
                    assert!(retained.keep_worktree);
                    assert_eq!(
                        retained.worktree_disposition,
                        ExitedAgentDisposition::Retained
                    );
                    assert_eq!(r.proof().await.execution.key.generation, 2);
                    assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
                }
                drop(hold);
                r.wait_for_ack(2, outcome, kind == Review).await;
                r.attempt(3, &r.second, Review).await;
                if kind == Review {
                    assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
                    assert_eq!(r.proof().await.workspace, proof.workspace);
                }
                return;
            }
            r.attempt(2, &r.second, kind).await;
            if kind == DiscardDuringToolchains {
                assert!(!r.path.exists());
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                r.attempt(3, &r.second, Review).await;
                return;
            }
            assert_eq!(r.proof().await, proof);
            if kind == Conflict {
                assert_eq!(fs::read(r.path.join("seed")).unwrap(), b"dirty");
                assert!(worktree::review_head_matches(&r.path, &r.first));
                if name == "conflict" {
                    fs::write(r.path.join("seed"), "first").unwrap();
                }
            } else {
                assert!(worktree::review_head_matches(&r.path, &r.second));
                assert_eq!(
                    store
                        .session_execution(name.into())
                        .await
                        .unwrap()
                        .unwrap()
                        .key
                        .generation,
                    2
                );
            }
            if name.starts_with("discard") {
                engine.handle_command(r.stop(2, false)).await.unwrap();
                let locator = store.session_locator(name.into()).await.unwrap().unwrap();
                assert_eq!(
                    locator.execution.unwrap().key.generation,
                    if kind == Conflict { 1 } else { 2 }
                );
                assert!(!r.path.exists());
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                r.attempt(3, &r.second, Review).await;
            } else {
                r.refuse_replacement_then_retry(3, &r.second).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("review transition timed out: {name}"));
    }
}

#[tokio::test]
async fn review_legacy_fetch_refusal_retains_proof_through_socket_ack() {
    legacy_review_transition(Attempt::FetchFailure).await;
}

#[tokio::test]
async fn review_legacy_discard_before_socket_ack_permits_fresh_start() {
    legacy_review_transition(Attempt::DiscardAfterVerification).await;
}

async fn legacy_review_transition(transition: Attempt) {
    let root = tempfile::tempdir().unwrap();
    let repos = root.path().join("repos");
    let origin = root.path().join("origin");
    fs::create_dir(&origin).unwrap();
    fs::create_dir(&repos).unwrap();
    git(&origin, &["init", "-b", "goal/source"]);
    git(&origin, &["commit", "--allow-empty", "-m", "legacy"]);
    let first = git(&origin, &["rev-parse", "HEAD"]);
    let url = origin.to_str().unwrap();
    let id = AgentId::new("legacy");
    let bare = repo::ensure_bare_clone(&repos, url, "", None).unwrap();
    let path = repo::worktree_dir_for(&repos, url, &id.0);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    git(
        &bare,
        &[
            "worktree",
            "add",
            "--detach",
            path.to_str().unwrap(),
            &first,
        ],
    );
    fs::write(path.join("notes"), "keep").unwrap();
    let inode = fs::metadata(&path).unwrap().ino();
    let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(repos.clone())));
    let roots = engine.cleanup_roots.as_ref().unwrap();
    let binding = repo::RepoBinding::local(&origin).unwrap();
    roots
        .repo_store
        .record_legacy_offline(&repo::normalize_repo_name(url), &binding, url)
        .unwrap();
    let store = Arc::new(
        DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
            .await
            .unwrap(),
    );
    let token = Uuid::from_u128(1);
    let exit = Signal::AgentExited {
        agent_id: id.clone(),
        execution_generation: Some(1),
        spawn_incarnation_id: Some(token),
        exit_code: Some(0),
        signal: None,
        exit_reason: crate::types::ExitReason::Stopped,
    };
    let relative = path.strip_prefix(roots.worktrees.path()).unwrap();
    let workspace = RuntimeEngine::durable_relative_path(
        &roots.worktrees,
        relative,
        roots.worktrees.directory_identity(relative).unwrap(),
    )
    .unwrap();
    let bare = RuntimeEngine::durable_relative_path(
        &roots.repos,
        bare.strip_prefix(&repos).unwrap(),
        None,
    )
    .unwrap();
    let record = RuntimeEngine::exited_agent_record(
        &id,
        Some(1),
        Some(token),
        &exit,
        true,
        Some(workspace),
        Some(bare),
        Some(
            RuntimeEngine::durable_relative_path(
                &roots.runtime_private,
                std::path::Path::new(&id.0),
                None,
            )
            .unwrap(),
        ),
        Some(
            RuntimeEngine::durable_relative_path(&roots.agents, std::path::Path::new(&id.0), None)
                .unwrap(),
        ),
        Default::default(),
    )
    .unwrap();
    let prepared = store.prepare_exited_agent(record, exit).await.unwrap();
    store.publish_exited_agent(&prepared).await.unwrap();
    engine
        .install_durable_signal_store(store.clone())
        .await
        .unwrap();
    let (_peer, ack_gate) =
        crate::ws_client::review_ack_peer(root.path(), engine.clone(), store.clone()).await;
    git(&origin, &["commit", "--allow-empty", "-m", "published"]);
    let second = git(&origin, &["rev-parse", "HEAD"]);
    let r = Fixture {
        engine,
        store,
        id,
        path,
        url: url.into(),
        first,
        second,
    };
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let record = r
                .store
                .exited_agent((r.id.0.clone(), Some(1), Some(token)))
                .await
                .unwrap()
                .unwrap();
            if record.phase.is_acknowledged()
                && record.service_disposition == ExitedAgentDisposition::Cleaned
            {
                break;
            }
            tokio::task::yield_now().await;
        }
        r.attempt(2, &r.second, Attempt::KeepDuringToolchains).await;
        assert!(r
            .store
            .review_proof(r.id.0.clone())
            .await
            .unwrap()
            .is_none());
        assert!(r
            .store
            .exited_agent((r.id.0.clone(), Some(1), Some(token)))
            .await
            .unwrap()
            .is_some());
        if transition == Attempt::DiscardAfterVerification {
            let hold = ack_gate.lock().await;
            r.attempt(3, &r.second, transition).await;
            assert!(!r.path.exists());
            assert!(r
                .store
                .review_proof(r.id.0.clone())
                .await
                .unwrap()
                .is_none());
            assert!(r
                .store
                .exited_agent((r.id.0.clone(), Some(1), Some(token)))
                .await
                .unwrap()
                .is_none());
            let stopped = (r.id.0.clone(), Some(3), Some(Uuid::from_u128(3)));
            let pending = r
                .store
                .exited_agent(stopped.clone())
                .await
                .unwrap()
                .unwrap();
            assert!(!pending.phase.is_acknowledged());
            assert_eq!(
                pending.worktree_disposition,
                ExitedAgentDisposition::Cleaned
            );
            drop(hold);
            while r
                .store
                .exited_agent(stopped.clone())
                .await
                .unwrap()
                .is_some()
            {
                tokio::task::yield_now().await;
            }
            r.attempt(4, &r.second, Attempt::Review).await;
            assert!(r.proof().await.installed);
            assert!(!r.path.join("notes").exists());
            return;
        }
        let offline = root.path().join("offline");
        fs::rename(&origin, &offline).unwrap();
        r.attempt(3, &r.second, Attempt::FetchFailure).await;
        assert_eq!(r.proof().await.workspace.target_inode, inode);
        assert!(worktree::review_head_matches(&r.path, &r.first));
        fs::rename(offline, &origin).unwrap();
        r.attempt(4, &r.second, Attempt::Review).await;
        assert_eq!(fs::metadata(&r.path).unwrap().ino(), inode);
        assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
    })
    .await
    .unwrap();
}
