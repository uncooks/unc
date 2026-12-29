#[path = "../../tests/support/legacy_repo.rs"]
mod legacy_repo;

use super::*;
use crate::git_transport::test_forge::git;
use crate::ws_client::{
    DurableSignalStore, ExitedAgentDisposition, ExitedAgentPhase, ExitedAgentTerminalKind,
    ReviewProof,
};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use uuid::Uuid;

fn test_engine(root: &std::path::Path) -> RuntimeEngine {
    let mut engine = RuntimeEngine::new().with_repos_dir(Some(root.join("repos")));
    engine.cleanup_roots.as_mut().unwrap().codex_home =
        crate::safe_remove::PinnedRoot::admit(&root.join("codex"), true).unwrap();
    engine
}

const TRANSCRIPT: &str = "{\"payload\":{\"id\":\"sess-1\"},\"type\":\"session_meta\"}\n";

fn rollout(engine: &RuntimeEngine) -> PathBuf {
    let path = engine
        .cleanup_roots
        .as_ref()
        .unwrap()
        .codex_home
        .path()
        .join("sessions/rollout-sess-1.jsonl");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, TRANSCRIPT).unwrap();
    path
}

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
    ParkBeforeAssignment,
    Review,
    Conflict,
    ChangedIdentity,
    LaunchFailure,
    FetchFailure,
    HttpFailure,
    HttpRejected,
    LegacyRefusal,
    LegacyUpgrade,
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

// The full dispatcher is large. Keep nested socket/cleanup fixtures off
// the async test driver's stack.
impl RuntimeEngine {
    fn review_command(
        &self,
        command: Command,
    ) -> impl std::future::Future<Output = Result<Option<serde_json::Value>>> + '_ {
        Box::pin(self.handle_command(command))
    }
}

impl Fixture {
    async fn prepare_installed_review(&self) {
        let binding = repo::RepoBinding::local(Path::new(&self.url)).unwrap();
        let roots = self.engine.cleanup_roots.clone().unwrap();
        let layout = roots.repo_store.provisional(&binding).unwrap();
        let (resolved, workspace) = git_blocking_phase({
            let binding = binding.clone();
            let roots = roots.clone();
            let relative = layout.worktree_relative(&self.id.0).unwrap();
            let path = self.path.clone();
            let first = self.first.clone();
            move || {
                let transport = repo::RepoTransport::from_binding(&binding, "", None, None, None)?;
                let resolved = roots.repo_store.initialize(&layout, &binding, |stage| {
                    transport.clone_into(stage, crate::git_transport::SPAWN_NETWORK_RETRY, None)
                })?;
                fs::create_dir_all(path.parent().unwrap())?;
                worktree::add_detached_to_absent_path(
                    &resolved.bare().descriptor_path(),
                    &path,
                    &first,
                )?;
                Ok((resolved, roots.worktrees.child(&relative, false)?))
            }
        })
        .await
        .unwrap();
        let incarnation = Some(Uuid::from_u128(1));
        self.store
            .register_agent_task(&self.id.0, "1")
            .await
            .unwrap();
        self.engine
            .begin_session_attempt(&self.id, "1", Some(1), incarnation)
            .await
            .unwrap();
        self.engine
            .record_session_cwd(
                &self.id,
                "1",
                Some(1),
                incarnation,
                Some(session_paths::session_repo(&binding)),
                &self.path,
            )
            .await
            .unwrap();
        let execution = self
            .store
            .session_execution(self.id.0.clone())
            .await
            .unwrap()
            .unwrap();
        self.store
            .record_review(
                review::proof(&roots, execution, resolved.marker(), &workspace, true).unwrap(),
            )
            .await
            .unwrap();
        let rollout = rollout(&self.engine);
        self.engine
            .session_lists()
            .unwrap()
            .started(
                &self.id,
                agent_sessions::Provider::Codex,
                "sess-1",
                Some(&self.path),
                true,
                None,
            )
            .unwrap();
        let key = CleanupExecutionKey {
            agent_id: self.id.clone(),
            execution_generation: Some(1),
            spawn_incarnation_id: incarnation,
        };
        let exit = Signal::AgentExited {
            agent_id: self.id.clone(),
            execution_generation: Some(1),
            spawn_incarnation_id: incarnation,
            exit_code: Some(0),
            signal: None,
            exit_reason: crate::types::ExitReason::Stopped,
        };
        let lease = self.engine.claim_agent_operation(&self.id).await;
        let mut record = self
            .engine
            .exited_agent_record_from_input(
                &key,
                &exit,
                RetirementInput {
                    checkout: None,
                    git_worktree: true,
                    roots: Some(roots),
                    worktree_relative: Some(
                        resolved.layout().worktree_relative(&self.id.0).unwrap(),
                    ),
                    bare_relative: Some(resolved.layout().bare_relative()),
                    session: agent_supervisor::SessionExportFacts {
                        session_id: Some("sess-1".into()),
                        codex_rollout_path: Some(rollout),
                        ..Default::default()
                    },
                },
                lease.agent_proof(&self.id),
            )
            .await
            .unwrap();
        record.installed_checkout = true;
        let prepared = self
            .store
            .prepare_exited_agent(record, exit.clone())
            .await
            .unwrap();
        let published = self.store.publish_exited_agent(&prepared).await.unwrap();
        self.engine
            .record_published_exit(&self.store, key, published)
            .await;
        drop(lease);
        self.wait_for_ack(1, exit, false).await;
    }

    fn checkout_removal(&self) -> Command {
        Command::RemoveCheckout {
            agent_id: self.id.clone(),
        }
    }

    async fn remove_checkout(&self, engine: &RuntimeEngine) {
        let answer = engine
            .review_command(self.checkout_removal())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(answer["done"], true, "{}: {answer}", self.id);
    }

    fn stop(&self, n: u64) -> Command {
        Command::StopAgent {
            agent_id: self.id.clone(),
            reason: None,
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
        *review_head_sha = (!matches!(kind, Ordinary | ParkBeforeAssignment)).then(|| sha.into());
        let Command::SpawnAgent {
            git: git_config, ..
        } = &mut command
        else {
            unreachable!()
        };
        *git_config = Some(config);
        if kind == LegacyUpgrade {
            let Command::SpawnAgent { spawn, .. } = &mut command else {
                unreachable!()
            };
            spawn.legacy_park = Some(crate::types::LegacyPark {
                wake_generation: None,
                local_branch: None,
                siblings: vec![],
                frozen_repo_url: self.url.clone(),
                runtime_id: "01TEST00000000000000000000".into(),
                execution_generation: 1,
                spawn_incarnation_id: Uuid::from_u128(42),
                worktree_path: self.path.clone(),
                published_heads: vec![],
            });
        }
        let gate = Gate(Arc::default());
        match kind {
            StopBeforeCreation | DiscardAfterVerification => {
                *self.engine.spawn_git_gate.lock().unwrap() = Some(gate.0.clone())
            }
            StopBeforeLaunch => self.engine.hold_launch_for_test(gate.0.clone()),
            LaunchFailure | LegacyUpgrade => {
                self.engine.fail_next_launch.store(true, Ordering::SeqCst)
            }
            _ => {}
        }
        let mut server = None;
        if matches!(kind, HttpFailure | HttpRejected) {
            let script = if kind == HttpFailure {
                "exit 1".to_owned()
            } else {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let url = listener.local_addr().unwrap();
                let app = axum::Router::new()
                    .route("/global/health", axum::routing::get(|| async { "ok" }));
                server = Some(tokio::spawn(async move {
                    axum::serve(listener, app).await.unwrap()
                }));
                format!("echo 'opencode server listening on http://{url}'; exec tail -f /dev/null")
            };
            *self.engine.http_review_script.lock().unwrap() = Some(script);
        }
        let mut signals = self.engine.subscribe_signals();
        // An ACK can retire the durable key before its cleanup releases the lease.
        let lease = self.engine.claim_agent_operation(&self.id).await;
        self.engine.assert_spawn_settled_for_test(&self.id).await;
        drop(lease);
        let waiting = matches!(
            kind,
            KeepDuringToolchains | DiscardDuringToolchains | LegacyRefusal
        );
        if waiting {
            let home = tempfile::tempdir().unwrap();
            let state = crate::toolchain::ToolchainState::with_home(
                home.path().join("hook"),
                home.path().to_owned(),
            );
            state.mark_admitted();
            let engine = self.engine.as_ref().clone().with_toolchains(Some(state));
            engine.review_command(command).await.unwrap();
            engine.review_command(self.stop(n)).await.unwrap();
        } else {
            self.engine.review_command(command).await.unwrap();
        }
        if matches!(
            kind,
            StopBeforeCreation | StopBeforeLaunch | DiscardAfterVerification
        ) {
            gate.0.wait_for_entries(1).await;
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
            let (cancel, changed) = {
                let spawning = self.engine.spawning.read().await;
                let reservation = &spawning[&self.id];
                (
                    reservation.cancel.clone(),
                    reservation.filesystem_notify.clone(),
                )
            };
            let (stop, ()) = tokio::join!(self.engine.review_command(self.stop(n)), async {
                loop {
                    let notified = changed.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    if cancel.load(Ordering::SeqCst) {
                        break;
                    }
                    notified.await;
                }
                gate.0.release();
            });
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
        if let Some(server) = server {
            server.abort();
        }
        match (&outcome, kind) {
            (Signal::SpawnFailed { error, .. }, HttpFailure) => {
                assert!(error.contains("listen URL"), "{error}")
            }
            (Signal::SpawnFailed { error, .. }, HttpRejected) => {
                assert!(error.contains("opencode session resolve"), "{error}")
            }
            (
                Signal::AgentSpawned {
                    worktree_path: Some(path),
                    ..
                },
                Ordinary | ParkBeforeAssignment | Review,
            ) => {
                assert_eq!(path, &self.path);
                if kind == Ordinary {
                    if self.id.0 == "delayed-discard" {
                        self.engine.agents.read().await[&self.id]
                            .live_facts
                            .set_session("sess-1", Some(&rollout(&self.engine)));
                        self.engine
                            .session_lists()
                            .unwrap()
                            .started(
                                &self.id,
                                agent_sessions::Provider::Codex,
                                "sess-1",
                                Some(&self.path),
                                true,
                                None,
                            )
                            .unwrap();
                    }
                    assert!(self
                        .store
                        .review_proof(self.id.0.clone())
                        .await
                        .unwrap()
                        .is_none());
                    self.engine
                        .review_command(Command::CheckoutReviewHead {
                            agent_id: self.id.clone(),
                            sha: sha.into(),
                            expected_execution_generation: n,
                            expected_spawn_incarnation_id: token,
                        })
                        .await
                        .unwrap();
                    self.engine
                        .review_command(Command::SendInput {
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
                if kind != ParkBeforeAssignment {
                    assert!(worktree::review_head_matches(path, sha));
                }
                if n == 1 && matches!(self.id.0.as_str(), "4715" | "4717") {
                    let bare = self.engine.agents.read().await[&self.id]
                        .repo_root
                        .clone()
                        .unwrap();
                    let saved = bare.parent().unwrap().parent().unwrap().join("before-park");
                    fs::write(path.join("notes"), "keep").unwrap();
                    fs::rename(path, &saved).unwrap();
                    fs::create_dir(path).unwrap();
                    fs::copy(saved.join(".git"), path.join(".git")).unwrap();
                    fs::write(path.join("other"), "untouched").unwrap();
                }
                if self.id.0 == "ack-stale" && n == 2 {
                    let recovered = self.reopen().await;
                    let installed = self.proof().await;
                    assert!(installed.installed);
                    assert_eq!(installed.execution.key.generation, n);
                    recovered.review_command(self.stop(1)).await.unwrap();
                    assert_eq!(fs::read(path.join("notes")).unwrap(), b"keep");
                    assert_eq!(
                        fs::metadata(path).unwrap().ino(),
                        installed.workspace.target_inode
                    );
                }
                self.engine.review_command(self.stop(n)).await.unwrap();
            }
            (Signal::SpawnFailed { error, .. }, FetchFailure) => {
                assert!(error.to_lowercase().contains("fetch"), "{error}")
            }
            (Signal::SpawnFailed { error, .. }, LaunchFailure | LegacyUpgrade) => {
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
                | LegacyRefusal
                | KeepDuringToolchains
                | DiscardDuringToolchains
                | DiscardAfterVerification,
            ) => {}
            _ => panic!("{n} {kind:?}: {outcome:?}"),
        }
        outcome
    }

    async fn attempt(&self, n: u64, sha: &str, kind: Attempt) {
        let outcome = Box::pin(self.run_until_terminal(n, sha, kind)).await;
        self.wait_for_ack(n, outcome, false).await;
    }

    async fn wait_for_ack(&self, n: u64, outcome: Signal, supersedes: bool) {
        let token = Uuid::from_u128(n.into());
        // Stop may clean services before ACK. AckObserved then has a cleaned
        // disposition even while the socket teardown has its claim pending.
        loop {
            let key = (self.id.0.clone(), Some(n), Some(token));
            if let Some(record) = self.store.exited_agent(key).await.unwrap() {
                if record.phase == ExitedAgentPhase::ServicesCleaned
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

    async fn assert_export(&self, engine: &RuntimeEngine) {
        let entry = engine
            .session_lists()
            .unwrap()
            .check_source(&self.id, agent_sessions::Provider::Codex, "sess-1")
            .unwrap();
        assert_eq!(entry.folder.as_deref(), Some(self.path.as_path()));
        let (server, events, mut uploaded) = tests::export_test_server().await;
        // The terminal signal or previous upload can precede release of
        // the agent claim. Wait for that release before the one-shot export.
        drop(engine.claim_agent_operation(&self.id).await);
        engine
            .review_command(Command::ExportAgentSession {
                agent_id: self.id.clone(),
                adapter: "codex".into(),
                session_id: Some("sess-1".into()),
                repo_url: Some(self.url.clone()),
                verified_owner: Some(tests::spawn_test_owner("local")),
                worktree_path: self
                    .path
                    .exists()
                    .then(|| self.path.to_str().unwrap().into()),
                export_id: Uuid::new_v4().to_string(),
                events_url: format!("{server}/events"),
                upload_url: format!("{server}/upload"),
                manifest: "{}".into(),
            })
            .await
            .unwrap();
        events.add_permits(1);
        let zip = tests::read_export_test_zip(&mut uploaded).await;
        assert_eq!(zip["transcript/codex/rollout-sess-1.jsonl"], TRANSCRIPT);
    }

    async fn reopen(&self) -> RuntimeEngine {
        let repos = self.engine.repos_dir.as_ref().unwrap();
        let root = repos.parent().unwrap();
        let engine = test_engine(root);
        let store = DurableSignalStore::open(root, "01TEST00000000000000000000")
            .await
            .unwrap();
        engine
            .install_durable_signal_store(Arc::new(store))
            .await
            .unwrap();
        engine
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

#[tokio::test(start_paused = true)]
async fn review_deadline_waits_for_accepted_install() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(
        DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
            .await
            .unwrap(),
    );
    let gate = Gate(Arc::default());
    let stalled = tokio::spawn({
        let store = store.clone();
        let gate = gate.0.clone();
        async move { store.pause_writer_for_test(gate).await }
    });
    while gate.0.entered() == 0 {
        tokio::task::yield_now().await;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    let installer = tokio::spawn({
        let store = store.clone();
        async move {
            review::spawn_deadline(
                deadline,
                &AtomicBool::new(true),
                store.register_agent_task("validator", "1"),
            )
            .await
        }
    });
    while store.queued_requests_for_test() == 0 {
        tokio::task::yield_now().await;
    }
    tokio::time::advance(Duration::from_secs(2)).await;
    tokio::task::yield_now().await;
    assert!(!installer.is_finished());
    drop(gate);
    stalled.await.unwrap();
    installer.await.unwrap().unwrap().unwrap();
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
    let engine = Arc::new(test_engine(root.path()));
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
        ("first-assignment", ParkBeforeAssignment),
        ("conflict", Conflict),
        ("prelaunch", StopBeforeLaunch),
        ("failed", LaunchFailure),
        ("first-failure", LaunchFailure),
        ("first-stop", StopBeforeLaunch),
        ("before", StopBeforeCreation),
        ("discard", LaunchFailure),
        ("early-discard", DiscardDuringToolchains),
        ("discard-conflict", Conflict),
        ("ack-stale", Review),
        ("ack-failed", Conflict),
        ("ack-candidate", LaunchFailure),
        ("http-failure", HttpFailure),
        ("http-rejection", HttpRejected),
        ("discard-missing", Conflict),
        ("cancel-first-assignment", ParkBeforeAssignment),
        ("remove-without-repo", Review),
        // Reopen against the same volume only after all other cases.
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
        let transcript = matches!(name, "ack-failed" | "ack-candidate");
        let case = Box::pin(async {
            if kind == ParkBeforeAssignment {
                r.attempt(1, &r.first, kind).await;
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                let inode = fs::metadata(&r.path).unwrap().ino();
                fs::write(r.path.join("notes"), b"keep").unwrap();
                if name == "cancel-first-assignment" {
                    r.attempt(2, &r.second, KeepDuringToolchains).await;
                    assert_eq!(
                        store
                            .session_attempt(name.into())
                            .await
                            .unwrap()
                            .unwrap()
                            .generation,
                        2
                    );
                    assert!(store.review_proof(name.into()).await.unwrap().is_none());
                    assert_eq!(fs::metadata(&r.path).unwrap().ino(), inode);
                    assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
                    r.remove_checkout(&engine).await;
                    assert!(!r.path.exists());
                    r.attempt(3, &r.second, Review).await;
                    assert_eq!(r.proof().await.execution.key.generation, 3);
                    assert!(!r.path.join("notes").exists());
                    return;
                }
                r.attempt(2, &r.first, Review).await;
                assert_eq!(r.proof().await.execution.key.generation, 2);
                assert_eq!(fs::metadata(&r.path).unwrap().ino(), inode);
                assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
                return;
            }
            if name == "discard-missing" {
                r.attempt(1, &"ab".repeat(20), kind).await;
                assert!(!r.proof().await.installed);
                assert!(store
                    .session_execution(name.into())
                    .await
                    .unwrap()
                    .is_none());
                r.remove_checkout(&engine).await;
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
            if transcript {
                r.prepare_installed_review().await;
            } else {
                r.attempt(1, &r.first, Ordinary).await;
            }
            let proof = r.proof().await;
            assert!(proof.installed);
            fs::write(r.path.join("notes"), "keep").unwrap();
            if name == "remove-without-repo" {
                r.remove_checkout(&engine).await;
                assert!(!r.path.exists());
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                r.attempt(2, &r.second, Review).await;
                assert_eq!(r.proof().await.execution.key.generation, 2);
                assert!(!r.path.join("notes").exists());
                return;
            }
            if kind == Conflict {
                fs::write(r.path.join("seed"), "dirty").unwrap();
            }
            if name == "4712" || name.starts_with("ack-") || name.starts_with("http-") {
                let hold = ack_gate.lock().await;
                let outcome = Box::pin(r.run_until_terminal(2, &r.second, kind)).await;
                engine.review_command(r.stop(2)).await.unwrap();
                if transcript {
                    Box::pin(r.assert_export(&engine)).await;
                }
                drop(hold);
                r.wait_for_ack(2, outcome, kind == Review).await;
                assert_eq!(
                    store
                        .exited_agent((name.into(), Some(1), Some(Uuid::from_u128(1))))
                        .await
                        .unwrap()
                        .is_none(),
                    kind == Review
                );
                let installed = r.proof().await;
                if kind == Review {
                    for _ in 0..2 {
                        engine.review_command(r.stop(1)).await.unwrap();
                        assert_eq!(installed, r.proof().await);
                        assert_eq!(installed.workspace, proof.workspace);
                        assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
                    }
                    engine
                        .review_command(Command::CleanWorktree {
                            worktree_path: r.path.to_str().unwrap().into(),
                            command: "exec tail -f /dev/null".into(),
                            expected_agent_id: r.id.clone(),
                            expected_execution_generation: 2,
                            timeout_secs: 30,
                        })
                        .await
                        .unwrap();
                } else {
                    assert_eq!(installed, proof);
                    assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
                }
                if transcript {
                    return;
                }
                r.remove_checkout(&engine).await;
                assert!(!r.path.exists());
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                r.attempt(3, &r.second, Review).await;
                return;
            }
            r.attempt(2, &r.second, kind).await;
            if kind == DiscardDuringToolchains {
                assert_eq!(r.proof().await, proof);
                assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
                r.remove_checkout(&engine).await;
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
                assert_eq!(r.proof().await, proof);
                r.remove_checkout(&engine).await;
                assert!(!r.path.exists());
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                r.attempt(3, &r.second, Review).await;
            } else {
                r.refuse_replacement_then_retry(3, &r.second).await;
            }
        });
        tokio::time::timeout(Duration::from_secs(30), case)
            .await
            .unwrap_or_else(|_| panic!("review transition timed out: {name}"));
        if transcript {
            // The after-ACK export, removal, and reopen are a separate phase
            // from the candidate's launch and the export while its ACK is held.
            let case = Box::pin(async {
                Box::pin(r.assert_export(&engine)).await;
                r.remove_checkout(&engine).await;
                assert!(!r.path.exists());
                Box::pin(r.assert_export(&engine)).await;
                Box::pin(r.assert_export(&r.reopen().await)).await;
                assert!(store.review_proof(name.into()).await.unwrap().is_none());
                r.attempt(3, &r.second, Review).await;
            });
            tokio::time::timeout(Duration::from_secs(30), case)
                .await
                .unwrap_or_else(|_| panic!("review export after ACK timed out: {name}"));
        }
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

#[tokio::test]
async fn review_legacy_first_use_survives_candidate_failure_and_ack() {
    legacy_review_transition(Attempt::LegacyUpgrade).await;
}

#[tokio::test]
async fn review_legacy_candidate_failure_exports_after_reopen() {
    legacy_review_transition(Attempt::LaunchFailure).await;
}

async fn publish_legacy_park(
    engine: &RuntimeEngine,
    store: &Arc<DurableSignalStore>,
    id: &AgentId,
    token: Uuid,
    path: &std::path::Path,
    bare: &std::path::Path,
    session_id: Option<String>,
    claude: bool,
) {
    let roots = engine.cleanup_roots.as_ref().unwrap();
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
        bare.strip_prefix(roots.repos.path()).unwrap(),
        None,
    )
    .unwrap();
    let record = RuntimeEngine::exited_agent_record(
        id,
        Some(1),
        Some(token),
        &exit,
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
        crate::ws_client::DurableLiveSessionFacts {
            session_id,
            codex_rollout: (!claude).then(|| {
                RuntimeEngine::durable_relative_path(
                    &roots.codex_home,
                    rollout(engine)
                        .strip_prefix(roots.codex_home.path())
                        .unwrap(),
                    None,
                )
                .unwrap()
            }),
        },
    )
    .unwrap();
    store.register_agent_task(&id.0, "1").await.unwrap();
    let prepared = store.prepare_exited_agent(record, exit).await.unwrap();
    store.publish_exited_agent(&prepared).await.unwrap();
    engine
        .install_durable_signal_store(store.clone())
        .await
        .unwrap();
}

#[tokio::test]
async fn checkout_removal_preserves_park_only_export_across_restart() {
    const RUNTIME: &str = "01TEST00000000000000000000";
    let dir = tempfile::tempdir().unwrap();
    let agent = AgentId::new("4971");
    let engine = test_engine(dir.path());
    let (url, owner, binding, checkout) = tests::init_export_git_checkout(&engine, &agent);
    let roots = engine.cleanup_roots.as_ref().unwrap();
    let bare = roots
        .repo_store
        .lookup(&binding)
        .unwrap()
        .unwrap()
        .layout()
        .bare_path();
    let codex = roots.codex_home.path().to_path_buf();
    let store = Arc::new(
        DurableSignalStore::open_with_codex_home(dir.path(), RUNTIME, codex.clone())
            .await
            .unwrap(),
    );
    publish_legacy_park(
        &engine,
        &store,
        &agent,
        Uuid::new_v4(),
        &checkout,
        &bare,
        Some("sess-1".into()),
        false,
    )
    .await;
    assert!(store
        .session_execution(agent.0.clone())
        .await
        .unwrap()
        .is_none());
    drop((engine, store));
    let engine = test_engine(dir.path());
    let store = Arc::new(
        DurableSignalStore::open_with_session_lists(
            dir.path(),
            RUNTIME,
            codex.clone(),
            engine.session_list_recovery(),
            crate::blocking::short_executor().clone(),
            #[cfg(feature = "test-support")]
            None,
        )
        .await
        .unwrap(),
    );
    engine
        .install_durable_signal_store(store.clone())
        .await
        .unwrap();
    let remove = Command::RemoveCheckout {
        agent_id: agent.clone(),
    };
    let done = Box::pin(engine.handle_command(remove))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(done["done"], true);
    assert!(!checkout.exists());
    assert!(store
        .legacy_review(agent.0.clone())
        .await
        .unwrap()
        .is_none());
    assert!(
        store.pending().await.unwrap().is_some(),
        "the unacknowledged terminal must remain queued"
    );
    drop((engine, store));

    let reopened = test_engine(dir.path());
    let store = Arc::new(
        DurableSignalStore::open_with_session_lists(
            dir.path(),
            RUNTIME,
            codex,
            reopened.session_list_recovery(),
            crate::blocking::short_executor().clone(),
            #[cfg(feature = "test-support")]
            None,
        )
        .await
        .unwrap(),
    );
    reopened
        .install_durable_signal_store(store.clone())
        .await
        .unwrap();
    assert_eq!(
        reopened
            .session_lists()
            .unwrap()
            .check_source(&agent, agent_sessions::Provider::Codex, "sess-1")
            .unwrap()
            .folder
            .as_deref(),
        Some(checkout.as_path()),
    );
    let (server, events, mut uploaded) = tests::export_test_server().await;
    Box::pin(reopened.handle_command(Command::ExportAgentSession {
        agent_id: agent,
        adapter: "codex".into(),
        session_id: Some("sess-1".into()),
        repo_url: Some(url),
        verified_owner: Some(owner),
        worktree_path: None,
        export_id: "removed-park".into(),
        events_url: format!("{server}/events"),
        upload_url: format!("{server}/upload"),
        manifest: "{}".into(),
    }))
    .await
    .unwrap();
    events.add_permits(1);
    let zip = tests::read_export_test_zip(&mut uploaded).await;
    assert!(
        zip.iter()
            .any(|(path, content)| path.starts_with("transcript/codex/")
                && content.contains("sess-1"))
    );
}

#[tokio::test]
async fn checkout_removal_allows_a_normal_launch_after_a_legacy_review_park() {
    const RUNTIME: &str = "01TEST00000000000000000000";
    let dir = tempfile::tempdir().unwrap();
    let origin = dir.path().join("origin");
    let repos = dir.path().join("repos");
    fs::create_dir(&origin).unwrap();
    fs::create_dir(&repos).unwrap();
    git(&origin, &["init", "-b", "goal/source"]);
    git(&origin, &["commit", "--allow-empty", "-m", "seed"]);
    let url = origin.to_str().unwrap();
    let agent_id = AgentId::new("4972");
    let bare = legacy_repo::seed_bare(&repos, &origin);
    let checkout = legacy_repo::checkout_path(&repos, url, &agent_id.0);
    fs::create_dir_all(checkout.parent().unwrap()).unwrap();
    git(
        &bare,
        &[
            "worktree",
            "add",
            "-b",
            "goal/replacement",
            checkout.to_str().unwrap(),
            "HEAD",
        ],
    );
    let engine = test_engine(dir.path());
    engine
        .repo_store()
        .unwrap()
        .lookup(&repo::RepoBinding::local(&origin).unwrap())
        .unwrap()
        .unwrap();
    let store = Arc::new(
        DurableSignalStore::open_with_session_lists(
            dir.path(),
            RUNTIME,
            dir.path().join("codex"),
            engine.session_list_recovery(),
            crate::blocking::short_executor().clone(),
            #[cfg(feature = "test-support")]
            None,
        )
        .await
        .unwrap(),
    );
    publish_legacy_park(
        &engine,
        &store,
        &agent_id,
        Uuid::new_v4(),
        &checkout,
        &bare,
        None,
        true,
    )
    .await;
    let remove = Command::RemoveCheckout {
        agent_id: agent_id.clone(),
    };
    assert_eq!(
        Box::pin(engine.handle_command(remove.clone()))
            .await
            .unwrap()
            .unwrap()["done"],
        true
    );
    assert!(!checkout.exists());
    let inc = Uuid::new_v4();
    let mut launch = tests::mock_spawn_command(&agent_id, 2, inc);
    if let Command::SpawnAgent { git, .. } = &mut launch {
        let mut config = tests::git_for_expected_parent(false, None);
        config.repo_url = url.into();
        config.verified_owner = tests::spawn_test_owner("local");
        *git = Some(config);
    }
    let mut signals = engine.subscribe_signals();
    Box::pin(engine.handle_command(launch)).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            match signals.recv().await.unwrap() {
                Signal::AgentSpawned {
                    spawn_incarnation_id: Some(found),
                    ..
                } if found == inc => break,
                Signal::SpawnFailed { error, .. } => panic!("{error}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(checkout.join(".git").exists());
    assert_eq!(
        Box::pin(engine.handle_command(remove))
            .await
            .unwrap()
            .unwrap()["done"],
        true
    );
    assert!(!checkout.exists());
}

#[tokio::test]
async fn legacy_plan_wake_reopens_the_parked_checkout() {
    legacy_wake(ParkedWake::Plan).await;
}

#[tokio::test]
async fn legacy_ordinary_wake_reopens_only_the_assigned_branch() {
    for kind in [ParkedWake::Ordinary, ParkedWake::Detached] {
        legacy_wake(kind).await;
    }
}

#[tokio::test]
async fn parked_codex_installs_only_after_exact_resume() {
    legacy_wake(ParkedWake::Codex).await;
}

#[tokio::test]
async fn parked_claude_installs_only_after_exact_resume() {
    let _guard = claude_config_guard_for_test();
    legacy_wake(ParkedWake::Claude).await;
}

#[derive(PartialEq)]
enum ParkedWake {
    Claude,
    Plan,
    Ordinary,
    Detached,
    Codex,
}

async fn legacy_wake(kind: ParkedWake) {
    use crate::adapter::codex::tests::{parked_app_server, ParkedReply};
    use crate::git_transport::test_forge::{seed_repo, ForgeOptions, TestForge, TOKEN};
    const EXPIRED: &str = "ghs_expired_installation";
    const RUNTIME: &str = "01TEST00000000000000000000";
    let ordinary = kind != ParkedWake::Plan;
    let detach = kind == ParkedWake::Detached;
    let codex = kind == ParkedWake::Codex;
    let claude = kind == ParkedWake::Claude;
    let root = tempfile::tempdir().unwrap();
    let repos = root.path().join("repos");
    let (forge, head) = crate::blocking::run_blocking(|| {
        let forge = TestForge::start(ForgeOptions::default());
        let head = seed_repo(&forge, "group/repo");
        forge.set_repository_identity(1, "group/repo");
        (forge, head)
    })
    .await
    .unwrap();
    let url = forge.url("group/repo");
    let frozen = url.replace("localhost", "LOCALHOST");
    let owner = tests::spawn_test_owner(
        &url::Url::parse(&url)
            .unwrap()
            .origin()
            .ascii_serialization(),
    );
    let id = AgentId::new("4718");
    let bare = legacy_repo::bare_path(&repos, &frozen);
    let path = legacy_repo::checkout_path(&repos, &frozen, &id.0);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    git(
        &repos,
        &[
            "clone",
            "--bare",
            forge.repo_path("group/repo").to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    git(&bare, &["remote", "set-url", "origin", &frozen]);
    git(
        &bare,
        &["worktree", "add", "--detach", path.to_str().unwrap(), &head],
    );
    if ordinary {
        git(&path, &["switch", "-c", "goal/replacement"]);
        git(&path, &["commit", "--allow-empty", "-m", "unpublished"]);
    }
    let head = git(&path, &["rev-parse", "HEAD"]);
    let inode = fs::metadata(&path).unwrap().ino();
    fs::write(path.join("notes"), "keep").unwrap();
    let engine = Arc::new(test_engine(root.path()).with_runtime_id(Some(RUNTIME.into())));
    let store = Arc::new(
        DurableSignalStore::open(root.path(), RUNTIME)
            .await
            .unwrap(),
    );
    let park = Uuid::from_u128(42);
    let transcript = crate::adapter::claude_jsonl::jsonl_path_for(&path, "sess-1");
    if claude {
        fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        fs::write(
            &transcript,
            format!("{}\n", serde_json::json!({"sessionId":"sess-1","cwd":path})),
        )
        .unwrap();
    }
    publish_legacy_park(&engine, &store, &id, park, &path, &bare, None, claude).await;
    let (_peer, _) =
        crate::ws_client::review_ack_peer(root.path(), engine.clone(), store.clone()).await;
    let mut signals = engine.subscribe_signals();
    let stores = engine.repo_store().unwrap();
    let binding = repo_binding_for_command(&url, &owner).unwrap();
    let case = Box::pin(async {
        let mut predecessor = park;
        let attempts = if codex || claude {
            vec![
                (TOKEN, true, Some(ParkedReply::Reject)),
                (TOKEN, true, Some(ParkedReply::WrongThread)),
                (TOKEN, true, Some(ParkedReply::Accept)),
                (TOKEN, false, None),
            ]
        } else {
            // Reopening a parked checkout does not need the forge.
            vec![(EXPIRED, true, None), (TOKEN, false, None)]
        };
        let mut attempts = attempts;
        if claude {
            attempts.insert(1, (TOKEN, true, Some(ParkedReply::Reject)));
        }
        for (index, (token, handoff, reply)) in attempts.into_iter().enumerate() {
            loop {
                let record = store
                    .exited_agent((id.0.clone(), Some(1), Some(predecessor)))
                    .await
                    .unwrap();
                if let Some(ack) = record.filter(|r| {
                    r.phase.is_acknowledged()
                        && r.service_disposition == ExitedAgentDisposition::Cleaned
                }) {
                    assert!(ack.envelope_json.is_none());
                    if ordinary && !claude && predecessor == park {
                        assert!(ack.live_session_facts.session_id.is_none());
                        let roots = engine.cleanup_roots.as_ref().unwrap();
                        session_paths::verify_parked_session(
                            roots,
                            &ack.live_session_facts,
                            &path,
                            session_paths::ParkedSessionSource::Codex,
                            "sess-1",
                        )
                        .unwrap();
                        assert!(session_paths::verify_parked_session(
                            roots,
                            &ack.live_session_facts,
                            &path,
                            session_paths::ParkedSessionSource::Codex,
                            "stale"
                        )
                        .is_err());
                    }
                    if !handoff {
                        assert!(ack.superseded.contains(&(Some(1), Some(park))));
                    }
                    break;
                }
                tokio::task::yield_now().await;
            }
            drop(engine.claim_agent_operation(&id).await);
            if (claude || codex) && handoff && predecessor != park {
                let retained = store.legacy_review(id.0.clone()).await.unwrap().unwrap();
                assert_eq!(retained.spawn_incarnation_id, Some(park));
                let proof = store.review_proof(id.0.clone()).await.unwrap().unwrap();
                assert!(!proof.installed);
                assert_eq!(proof.execution.key.incarnation, park);
                assert!(!engine.agents.read().await.contains_key(&id));
            }
            if !handoff {
                assert!(store.legacy_review(id.0.clone()).await.unwrap().is_none());
                let proof = store.review_proof(id.0.clone()).await.unwrap().unwrap();
                assert!(proof.installed);
                assert_eq!(proof.execution.key.incarnation, predecessor);
                assert_eq!(proof.workspace.target_inode, inode);
            }
            let restarted = if ordinary && !handoff {
                if detach {
                    git(&path, &["checkout", "--detach"]);
                }
                let restarted = test_engine(root.path()).with_runtime_id(Some(RUNTIME.into()));
                let recovered = DurableSignalStore::open(root.path(), RUNTIME)
                    .await
                    .unwrap();
                Box::pin(restarted.install_durable_signal_store(Arc::new(recovered)))
                    .await
                    .unwrap();
                signals = restarted.subscribe_signals();
                Some(restarted)
            } else {
                None
            };
            forge.set_read_token(token);
            predecessor = Uuid::new_v4();
            let mut command = tests::mock_spawn_command(&id, 1, predecessor);
            let Command::SpawnAgent {
                spawn,
                git: command_git,
                adapter,
                session_id,
                session_resume_policy,
                ..
            } = &mut command
            else {
                unreachable!()
            };
            if claude && handoff {
                *adapter = "claude".into();
                *session_id = Some("sess-1".into());
                *session_resume_policy = crate::types::SessionResumePolicy::Provisional;
                let script = match index {
                    0 => "echo broken; exit 42".to_string(),
                    1 => {
                        // A suppressed hook never connects. Expire the installer
                        // without advancing the clock for Git or the CLI.
                        engine.expire_next_install.store(true, Ordering::SeqCst);
                        "exec tail -f /dev/null".to_string()
                    }
                    _ => {
                        let peer = include_str!("../../tests/support/claude_resume_cli.sh");
                        let wrong = if reply == Some(ParkedReply::WrongThread) {
                            "export WRONG_SESSION=wrong"
                        } else {
                            ""
                        };
                        format!("export EXPECT_RESUME=sess-1\n{wrong}\n{peer}")
                    }
                };
                *engine.http_review_script.lock().unwrap() = Some(script);
            } else if let Some(reply) = reply {
                *adapter = "codex".into();
                *session_id = Some("sess-1".into());
                *session_resume_policy = crate::types::SessionResumePolicy::Provisional;
                let base = parked_app_server(root.path().join("codex/sessions"), reply).await;
                *engine.http_review_script.lock().unwrap() = Some(format!(
                    "echo 'readyz: {base}/readyz'; exec tail -f /dev/null"
                ));
            }
            spawn.assigned_branch_only = ordinary;
            spawn.legacy_park = handoff.then(|| crate::types::LegacyPark {
                wake_generation: None,
                local_branch: ordinary.then(|| crate::types::LocalBranch {
                    branch: "goal/replacement".into(),
                    head_sha: Some(head.clone()),
                }),
                siblings: vec![],
                frozen_repo_url: frozen.clone(),
                runtime_id: RUNTIME.into(),
                execution_generation: 1,
                spawn_incarnation_id: park,
                worktree_path: path.clone(),
                published_heads: vec![],
            });
            let mut config = tests::git_for_expected_parent(false, None);
            if let WorktreeKind::Branch { parent_branch, .. } = &mut config.worktree {
                *parent_branch = "main".into();
            }
            *command_git = Some(GitConfig {
                repo_url: url.clone(),
                verified_owner: owner.clone(),
                git_token: token.into(),
                auth_scheme: Some(crate::types::GitAuthScheme::GitlabPrivateToken),
                ..config
            });
            restarted
                .as_ref()
                .unwrap_or(&engine)
                .review_command(command)
                .await
                .unwrap();
            let mut established = false;
            let mut installed = false;
            loop {
                match signals.recv().await.unwrap() {
                    Signal::SessionStarted { session_id, .. } if reply.is_some() => {
                        assert_eq!(reply, Some(ParkedReply::Accept));
                        assert_eq!(session_id, "sess-1");
                        established = true;
                        if installed {
                            break;
                        }
                    }
                    Signal::SpawnFailed {
                        error_class, error, ..
                    } => {
                        if let Some(reply) = reply {
                            if claude {
                                assert_ne!(reply, ParkedReply::Accept, "{error}");
                                assert_eq!(error, "Claude resume could not be verified");
                                assert_eq!(error_class, Some(ErrorClass::Permanent));
                                break;
                            }
                            let expected = match reply {
                                ParkedReply::Reject => "no rollout found",
                                ParkedReply::WrongThread => "different thread",
                                ParkedReply::Accept => panic!("exact resume failed: {error}"),
                            };
                            assert!(error.contains(expected), "{error}");
                            break;
                        }
                        if detach && !handoff {
                            break;
                        }
                        panic!("parked checkout did not reopen: {error}");
                    }
                    Signal::AgentSpawned { worktree_path, .. } => {
                        if reply.is_some() {
                            assert_eq!(reply, Some(ParkedReply::Accept));
                            if !claude {
                                assert!(established);
                            }
                        }
                        assert!(!detach || handoff);
                        assert_eq!(worktree_path.as_ref(), Some(&path));
                        assert!(stores.lookup(&binding).unwrap().is_some());
                        installed = true;
                        if !claude || !handoff || established {
                            break;
                        }
                    }
                    _ => {}
                }
            }
            assert_eq!(fs::metadata(&path).unwrap().ino(), inode);
            if ordinary {
                assert_eq!(git(&path, &["rev-parse", "HEAD"]), head);
                assert_eq!(
                    git(&path, &["branch", "--show-current"]),
                    if detach && !handoff {
                        ""
                    } else {
                        "goal/replacement"
                    }
                );
            } else {
                assert!(worktree::review_head_matches(&path, &head));
            }
            if let Some(restarted) = restarted {
                Box::pin(restarted.stop_all_agents()).await;
            }
            assert_eq!(fs::read(path.join("notes")).unwrap(), b"keep");
            if handoff && reply.is_none_or(|r| r == ParkedReply::Accept) {
                fs::write(path.join("plan-notes"), "second wake").unwrap();
                engine
                    .review_command(Command::StopAgent {
                        agent_id: id.clone(),
                        reason: None,
                        expected_execution_generation: Some(1),
                        expected_spawn_incarnation_id: Some(predecessor),
                    })
                    .await
                    .unwrap();
            } else if !handoff {
                assert_eq!(fs::read(path.join("plan-notes")).unwrap(), b"second wake");
            }
        }
    });
    tokio::time::timeout(Duration::from_secs(30), case)
        .await
        .unwrap();
    Box::pin(engine.stop_all_agents()).await;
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
    let id = AgentId::new("4711");
    let bare = legacy_repo::seed_bare(&repos, &origin);
    let path = legacy_repo::checkout_path(&repos, url, &id.0);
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
    let engine = Arc::new(
        test_engine(root.path()).with_runtime_id(Some("01TEST00000000000000000000".into())),
    );
    let roots = engine.cleanup_roots.as_ref().unwrap();
    let binding = repo::RepoBinding::local(&origin).unwrap();
    if transition != Attempt::LegacyUpgrade {
        roots.repo_store.lookup(&binding).unwrap().unwrap();
    }
    let store = Arc::new(
        DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
            .await
            .unwrap(),
    );
    let token = Uuid::from_u128(if transition == Attempt::LegacyUpgrade {
        42
    } else {
        1
    });
    publish_legacy_park(
        &engine,
        &store,
        &id,
        token,
        &path,
        &bare,
        Some("sess-1".into()),
        false,
    )
    .await;
    // The parked checkout was written by the released runtime. Open it
    // through startup recovery before the first review command can use it.
    let runtime_id = "01TEST00000000000000000000";
    let codex = engine
        .cleanup_roots
        .as_ref()
        .unwrap()
        .codex_home
        .path()
        .to_owned();
    drop((engine, store));
    let engine = Arc::new(test_engine(root.path()).with_runtime_id(Some(runtime_id.into())));
    let store = Arc::new(
        DurableSignalStore::open_with_session_lists(
            root.path(),
            runtime_id,
            codex,
            engine.session_list_recovery(),
            crate::blocking::short_executor().clone(),
            #[cfg(feature = "test-support")]
            None,
        )
        .await
        .unwrap(),
    );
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
    let case = Box::pin(async {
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
        let lease = r.engine.claim_agent_operation(&r.id).await;
        drop(lease);
        if transition == Attempt::LegacyUpgrade {
            r.attempt(1, &r.second, transition).await;
            let proof = r.proof().await;
            assert_eq!(proof.execution.key.incarnation, token);
            assert_eq!(proof.workspace.target_inode, inode);
            Box::pin(r.assert_export(&r.reopen().await)).await;
            r.attempt(2, &r.second, Attempt::Review).await;
            assert_eq!(fs::metadata(&r.path).unwrap().ino(), inode);
            assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
            return;
        }
        if transition == Attempt::LaunchFailure {
            r.attempt(2, &r.second, transition).await;
            assert_eq!(r.proof().await.execution.key.generation, 1);
            r.remove_checkout(&r.engine).await;
            assert!(!r.path.exists());
            Box::pin(r.assert_export(&r.reopen().await)).await;
            return;
        }
        let early = if transition == Attempt::FetchFailure {
            Attempt::LegacyRefusal
        } else {
            Attempt::KeepDuringToolchains
        };
        r.attempt(2, &r.second, early).await;
        assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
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
            Box::pin(r.run_until_terminal(3, &r.second, transition)).await;
            assert_eq!(r.proof().await.execution.key.generation, 1);
            assert_eq!(fs::read(r.path.join("notes")).unwrap(), b"keep");
            r.remove_checkout(&r.engine).await;
            assert!(!r.path.exists());
            let key = (r.id.0.clone(), Some(3), Some(Uuid::from_u128(3)));
            let pending = r.store.exited_agent(key.clone()).await.unwrap().unwrap();
            assert!(!pending.phase.is_acknowledged());
            assert_eq!(
                pending.worktree_disposition,
                ExitedAgentDisposition::Cleaned
            );
            drop(hold);
            while r.store.exited_agent(key.clone()).await.unwrap().is_some() {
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
    });
    tokio::time::timeout(Duration::from_secs(30), case)
        .await
        .unwrap();
}
