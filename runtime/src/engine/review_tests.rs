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
    StopBeforeCreation,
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

    async fn attempt(&self, n: u64, sha: &str, kind: Attempt) {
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
            StopBeforeCreation => {
                *self.engine.spawn_git_gate.lock().unwrap() = Some(gate.0.clone())
            }
            StopBeforeLaunch => self.engine.hold_launch_for_test(gate.0.clone()),
            LaunchFailure => self.engine.fail_next_launch.store(true, Ordering::SeqCst),
            _ => {}
        }
        let mut signals = self.engine.subscribe_signals();
        self.engine.assert_spawn_settled_for_test(&self.id).await;
        self.engine.handle_command(command).await.unwrap();
        if matches!(kind, StopBeforeCreation | StopBeforeLaunch) {
            while gate.0.entered() == 0 {
                tokio::task::yield_now().await;
            }
            let cancel = self.engine.spawning.read().await[&self.id].cancel.clone();
            let (stop, ()) = tokio::join!(self.engine.handle_command(self.stop(n, true)), async {
                while !cancel.load(Ordering::SeqCst) {
                    tokio::task::yield_now().await;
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
                StopBeforeCreation | StopBeforeLaunch,
            ) => {}
            _ => panic!("{n} {kind:?}: {outcome:?}"),
        }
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
                    if matches!(kind, Conflict | StopBeforeLaunch | LaunchFailure) && n > 1 {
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
    let _peer = crate::ws_client::review_ack_peer(root.path(), engine.clone(), store.clone()).await;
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
            r.attempt(2, &r.second, kind).await;
            assert_eq!(r.proof().await, proof);
            if kind == Conflict {
                assert_eq!(fs::read(r.path.join("seed")).unwrap(), b"dirty");
                assert!(worktree::review_head_matches(&r.path, &r.first));
                fs::write(r.path.join("seed"), "first").unwrap();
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
            if name == "discard" {
                engine.handle_command(r.stop(2, false)).await.unwrap();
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
