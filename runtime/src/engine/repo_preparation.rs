//! Best-effort project warmup and spawn-scoped repository progress observation.
use super::*;
use crate::repo::{Preparation, RepoProgress, SpawnProgressPhase};
use std::future::Future;

const PREPARE_REPO_TIMEOUT: Duration = Duration::from_secs(300);
type WarmKey = (String, crate::types::VerifiedRepoOwner);
pub(super) type WarmRegistry = Arc<std::sync::Mutex<HashMap<WarmKey, Arc<AtomicBool>>>>;
pub(super) type ProgressTx = watch::Sender<Option<(SpawnProgressPhase, Option<u8>)>>;

struct WarmGuard {
    registry: WarmRegistry,
    key: WarmKey,
}
impl Drop for WarmGuard {
    fn drop(&mut self) {
        self.registry.lock().unwrap().remove(&self.key);
    }
}

/// Initialize the reserved layout without switching paths. The caller owns
/// the physical bucket lock for the whole blocking operation.
pub(super) fn clone_or_resolve(
    stores: &repo::RepoStore,
    layout: &repo::RepoLayout,
    binding: &repo::RepoBinding,
    transport: &repo::RepoTransport,
    preparation: &Preparation,
) -> std::result::Result<repo::ResolvedRepo, crate::types::WorktreeCliError> {
    stores.adopt_unmarked(layout, binding, transport, preparation)?;
    stores.initialize(layout, binding, |staged| {
        transport.clone_into(
            staged,
            crate::git_transport::SPAWN_NETWORK_RETRY,
            Some(preparation),
        )
    })
}

impl RuntimeEngine {
    pub(super) async fn prepare_repo(
        &self,
        url: String,
        owner: crate::types::VerifiedRepoOwner,
        token: crate::kbs::SecretString,
        auth: Option<crate::types::GitAuthScheme>,
        command_id: Option<String>,
    ) -> Result<()> {
        let binding = repo_binding_for_command(&url, &owner)?;
        let stores = self.repo_store()?.clone();
        let layout = stores.provisional(&binding)?;
        let bucket = layout.bucket().to_owned();
        let key = (bucket.clone(), owner);
        let ca = self.upstream_transport().ca_bundle;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut tasks = self.warm_repos.lock().unwrap();
            if self.shutting_down.load(Ordering::SeqCst) {
                return Err(RuntimeError::Other("runtime shutting down".into()));
            }
            if tasks.contains_key(&key) {
                return Ok(());
            }
            tasks.insert(key.clone(), cancel.clone());
        }
        let guard = WarmGuard {
            registry: self.warm_repos.clone(),
            key,
        };
        let locks = self.repo_locks.clone();
        let deadline = std::time::Instant::now() + PREPARE_REPO_TIMEOUT;
        let reporter = self.signal_tx.clone();
        tokio::spawn(async move {
            let running_cancel = cancel.clone();
            let failure = async move {
                // Guard ownership moves into the blocking job: cancellation must not admit a second clone.
                let progress = locks.progress(&bucket).await;
                let lock = tokio::select! {
                    lock = locks.acquire_normalized(&bucket) => lock,
                    _ = wait_cancelled(&cancel, deadline) => {
                        return Some((RuntimeFailureCause::Timeout, "repository warmup waited too long for its repository lock".into()));
                    },
                };
                let waiting_cancel = cancel.clone();
                let job = crate::blocking::run_blocking(move || {
                    let _guard = guard;
                    let _lock = lock;
                    if cancel.load(Ordering::SeqCst) {
                        return Ok(());
                    }
                    let preparation = Preparation {
                        control: crate::git_transport::OperationControl {
                            deadline,
                            cancelled: vec![cancel],
                            progress: None,
                        },
                        progress,
                    };
                    let transport = repo::RepoTransport::from_binding(&binding, &token, auth, None, ca.as_deref())?;
                    let resolved = clone_or_resolve(&stores, &layout, &binding, &transport, &preparation)?;
                    transport.fetch_observed(
                        &resolved.bare().descriptor_path(),
                        crate::git_transport::SPAWN_NETWORK_RETRY,
                        &preparation,
                    )
                });
                tokio::pin!(job);
                let result = tokio::select! {
                    result = &mut job => Some(result),
                    _ = wait_cancelled(&waiting_cancel, deadline) => None,
                };
                match result {
                    Some(Ok(Ok(()))) => None,
                    Some(Ok(Err(error))) => Some((worktree_failure_cause(&error), error.to_string())),
                    Some(Err(error)) => Some((RuntimeFailureCause::Unknown, format!("repository warmup worker failed: {error}"))),
                    None => Some((RuntimeFailureCause::Timeout, "repository warmup deadline elapsed".into())),
                }
            }.await;
            if !running_cancel.load(Ordering::SeqCst) {
                if let Some((cause, error)) = failure {
                    if let Some(command_id) = command_id {
                        reporter
                            .report_operation_failure(RuntimeOperationFailure::new(
                                RuntimeOperation::PrepareRepo,
                                RuntimeFailureScope::Command { command_id },
                                cause,
                                error,
                            ))
                            .await;
                    } else {
                        tracing::warn!(?cause, "repository warmup failed");
                    }
                }
            }
        });
        Ok(())
    }

    pub(crate) fn cancel_repo_preparations(&self) {
        for cancel in self.warm_repos.lock().unwrap().values() {
            cancel.store(true, Ordering::SeqCst);
        }
    }
}

async fn wait_cancelled(cancel: &AtomicBool, deadline: std::time::Instant) {
    while !cancel.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

pub(super) async fn observe_repo<T>(
    future: impl Future<Output = T>,
    mut progress: watch::Receiver<RepoProgress>,
    tx: &ProgressTx,
) -> T {
    tokio::pin!(future);
    tx.send_replace(None);
    loop {
        let current = progress.borrow_and_update().clone();
        if current.active {
            if let Some(op) = current.op {
                tx.send_replace(Some((op, current.percent)));
            }
        } else {
            tx.send_if_modified(|value| {
                if value.is_some_and(|(phase, _)| phase != SpawnProgressPhase::Launching) {
                    *value = None;
                    true
                } else {
                    false
                }
            });
        }
        tokio::select! {
            biased;
            result = &mut future => return result,
            changed = progress.changed() => { if changed.is_err() { return future.await; } }
        }
    }
}

/// Drive the reporter in the same future as preparation, so cancellation drops both.
pub(super) async fn with_reporter<T>(
    future: impl Future<Output = T>,
    mut progress: watch::Receiver<Option<(SpawnProgressPhase, Option<u8>)>>,
    sender: SignalSender,
    agent: AgentId,
    generation: u64,
    incarnation: uuid::Uuid,
) -> T {
    tokio::pin!(future);
    let mut tick = tokio::time::interval(Duration::from_millis(100));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last: Option<(SpawnProgressPhase, Option<u8>)> = None;
    let mut sent = tokio::time::Instant::now() - Duration::from_secs(5);
    loop {
        tokio::select! {
            biased;
            result = &mut future => return result,
            _ = tick.tick() => {},
            changed = progress.changed() => { if changed.is_err() { return future.await; } }
        }
        let current = *progress.borrow_and_update();
        if let Some((phase, percent)) = current {
            let elapsed = sent.elapsed();
            if last.map(|p| p.0) != Some(phase)
                || (current != last && elapsed >= Duration::from_secs(1))
                || elapsed >= Duration::from_secs(5)
            {
                let _ = sender
                    .send(Signal::SpawnProgress {
                        agent_id: agent.clone(),
                        execution_generation: generation,
                        spawn_incarnation_id: incarnation,
                        phase,
                        percent,
                    })
                    .await;
                last = current;
                sent = tokio::time::Instant::now();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(origin: &str) -> crate::types::VerifiedRepoOwner {
        crate::types::VerifiedRepoOwner {
            provider: crate::types::GitProviderKind::Gitlab,
            forge_origin: origin.into(),
            repository_id: "1".into(),
        }
    }

    #[tokio::test]
    async fn prepare_repo_fast_ack_dedupes_and_shutdown_cancels_waiter() {
        let repos = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
        let mut signals = engine.signal_sender().subscribe();
        let url = "https://example.com/owner/repo";
        let owner = owner("https://example.com");
        let store = engine.repo_store().unwrap();
        let layout = store
            .provisional(&repo_binding_for_command(url, &owner).unwrap())
            .unwrap();
        let _lock = engine.repo_locks.acquire_normalized(layout.bucket()).await;
        for command_id in ["warm-original", "warm-duplicate"] {
            engine
                .handle_command_with_id(
                    Command::PrepareRepo {
                        repo_url: url.into(),
                        verified_owner: owner.clone(),
                        git_token: Default::default(),
                        auth_scheme: None,
                    },
                    Some(command_id),
                )
                .await
                .unwrap();
        }
        assert_eq!(engine.warm_repos.lock().unwrap().len(), 1);
        engine.stop_all_agents().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if engine.warm_repos.lock().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(!layout.bare_path().exists());
        assert!(engine
            .prepare_repo(url.into(), owner, Default::default(), None, None)
            .await
            .is_err());
        assert!(signals.try_recv().is_err());
    }

    #[tokio::test]
    async fn prepare_repo_reports_terminal_failure_with_admitting_command_id() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let repos = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().join("clones")));
        let mut signals = engine.signal_sender().subscribe();
        let url = repos
            .path()
            .join("missing.git")
            .to_string_lossy()
            .into_owned();
        engine
            .handle_command_with_id(
                Command::PrepareRepo {
                    repo_url: url,
                    verified_owner: owner("local"),
                    git_token: Default::default(),
                    auth_scheme: None,
                },
                Some("warmup-1"),
            )
            .await
            .unwrap();
        let signal = tokio::time::timeout(Duration::from_secs(10), signals.recv())
            .await
            .unwrap()
            .unwrap();
        let Signal::RuntimeOperationFailed(failure) = signal else {
            panic!("unexpected signal");
        };
        assert_eq!(failure.operation, RuntimeOperation::PrepareRepo);
        assert!(matches!(failure.scope,
            RuntimeFailureScope::Command { command_id } if command_id == "warmup-1"));
        assert!(signals.try_recv().is_err());
    }

    #[tokio::test]
    async fn waiting_spawn_forwards_warm_clone_progress_with_own_identity() {
        let locks = RepoLockMap::new();
        let _lock = locks.acquire("repo").await;
        let progress = locks.progress("repo").await;
        progress.send_replace(RepoProgress {
            epoch: 1,
            active: true,
            op: Some(SpawnProgressPhase::Cloning),
            percent: Some(42),
        });
        let (tx, mut rx) = watch::channel(None);
        let observed = observe_repo(std::future::pending::<()>(), progress.subscribe(), &tx);
        tokio::pin!(observed);
        tokio::select! { _ = &mut observed => panic!("pending"), _ = rx.changed() => {} }
        assert_eq!(*rx.borrow(), Some((SpawnProgressPhase::Cloning, Some(42))));
    }

    #[tokio::test(start_paused = true)]
    async fn reporter_limits_percentage_repeats_during_launch_and_stops_at_completion() {
        let sender = SignalSender::new(64);
        let mut signals = sender.subscribe();
        let (tx, rx) = watch::channel(Some((SpawnProgressPhase::Cloning, Some(1))));
        let (finish, done) = tokio::sync::oneshot::channel::<()>();
        let reporter = with_reporter(
            async {
                done.await.unwrap();
            },
            rx,
            sender,
            AgentId::new("a"),
            7,
            uuid::Uuid::nil(),
        );
        tokio::pin!(reporter);
        tokio::select! { _ = &mut reporter => panic!("pending"), signal = signals.recv() => assert!(matches!(signal.unwrap(), Signal::SpawnProgress { percent: Some(1), .. })) }
        tx.send_replace(Some((SpawnProgressPhase::Cloning, Some(50))));
        tokio::time::advance(Duration::from_millis(500)).await;
        tokio::select! { biased; _ = &mut reporter => panic!("pending"), _ = tokio::task::yield_now() => {} }
        assert!(signals.try_recv().is_err());
        tx.send_replace(Some((SpawnProgressPhase::Launching, None)));
        tokio::select! { _ = &mut reporter => panic!("pending"), signal = signals.recv() => assert!(matches!(signal.unwrap(), Signal::SpawnProgress { phase: SpawnProgressPhase::Launching, percent: None, .. })) }
        tokio::time::advance(Duration::from_secs(5)).await;
        tokio::select! { _ = &mut reporter => panic!("pending"), signal = signals.recv() => assert!(matches!(signal.unwrap(), Signal::SpawnProgress { phase: SpawnProgressPhase::Launching, .. })) }
        tx.send_replace(None);
        tokio::time::advance(Duration::from_secs(6)).await;
        tokio::select! { biased; _ = &mut reporter => panic!("pending"), _ = tokio::task::yield_now() => {} }
        assert!(
            signals.try_recv().is_err(),
            "no progress after process evidence"
        );
        finish.send(()).unwrap();
        reporter.await;
        tx.send_replace(Some((SpawnProgressPhase::Fetching, Some(10))));
        assert!(signals.try_recv().is_err());
    }

    #[tokio::test]
    async fn reporter_returns_errors_and_cancellation_drops_future() {
        let sender = SignalSender::new(64);
        let (tx, rx) = watch::channel(None);
        let result = with_reporter(
            async { Err::<(), _>("failure") },
            rx,
            sender.clone(),
            AgentId::new("a"),
            7,
            uuid::Uuid::nil(),
        )
        .await;
        assert_eq!(result, Err("failure"));
        let future = with_reporter(
            std::future::pending::<()>(),
            tx.subscribe(),
            sender,
            AgentId::new("a"),
            7,
            uuid::Uuid::nil(),
        );
        assert!(tokio::time::timeout(Duration::from_millis(1), future)
            .await
            .is_err());
        assert_eq!(tx.receiver_count(), 0);
    }
    #[tokio::test]
    async fn prepare_repo_clones_before_agent_and_reuses_the_clone() {
        let source = tempfile::tempdir().unwrap();
        let source_repo = git2::Repository::init_bare(source.path()).unwrap();
        let tree_id = source_repo.treebuilder(None).unwrap().write().unwrap();
        let tree = source_repo.find_tree(tree_id).unwrap();
        let signature = git2::Signature::now("test", "test@example.com").unwrap();
        source_repo
            .commit(Some("HEAD"), &signature, &signature, "initial", &tree, &[])
            .unwrap();
        let repos = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
        let url = source.path().to_string_lossy().into_owned();
        engine
            .prepare_repo(url.clone(), owner("local"), Default::default(), None, None)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if engine.warm_repos.lock().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let stores = engine.repo_store().unwrap();
        let binding = repo_binding_for_command(&url, &owner("local")).unwrap();
        let resolved = stores.lookup(&binding).unwrap().unwrap();
        let bare = resolved.bare().descriptor_path();
        assert_eq!(
            git2::Repository::open_bare(&bare)
                .unwrap()
                .head()
                .unwrap()
                .target(),
            source_repo.head().unwrap().target()
        );
        let progress = engine.repo_locks.progress(resolved.bucket()).await;
        let previous_epoch = progress.borrow().epoch;
        let preparation = Preparation {
            control: crate::git_transport::OperationControl {
                deadline: std::time::Instant::now() + Duration::from_secs(10),
                cancelled: vec![],
                progress: None,
            },
            progress: progress.clone(),
        };
        let transport = repo::RepoTransport::from_binding(&binding, "", None, None, None).unwrap();
        let _lock = engine
            .repo_locks
            .acquire_normalized(resolved.bucket())
            .await;
        let reused = clone_or_resolve(
            stores,
            resolved.layout(),
            &binding,
            &transport,
            &preparation,
        )
        .unwrap();
        assert_eq!(reused.marker(), resolved.marker());
        assert_eq!(
            progress.borrow().epoch,
            previous_epoch,
            "reuse emits no cloning phase"
        );
        assert!(!progress.borrow().active);
        assert!(engine.active_agents().await.is_empty());
    }
}
