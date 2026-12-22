//! `PruneBranches`: delete stale local branches of every bare clone.
//!
//! The control plane sends the KEEP set; [`repo::prune_branches_chunk`] holds
//! the deletion rules. This handler inventories the clones, runs their chunks
//! on the blocking executor under each clone's repo lock, and stops starting
//! work once [`repo::PRUNE_BRANCHES_BUDGET`] is spent.
use super::*;
use crate::repo::{PruneBudget, PruneChunk, PruneSkip};
use crate::types::BranchKeepSet;
use std::path::Path;

/// At most this many bare clones per command; the rest count as skipped.
const PRUNE_MAX_CLONES: usize = 1_000;

/// Admission of one chunk job. Only compare-and-swap moves it, once, out of
/// `PENDING`: the job to `RUNNING` when it starts, the handler to `ABANDONED`
/// at expiry. An abandoned job returns without touching the clone.
const JOB_PENDING: u8 = 0;
const JOB_RUNNING: u8 = 1;
const JOB_ABANDONED: u8 = 2;

/// What one chunk job did.
enum ChunkJob {
    Abandoned,
    /// The budget ran out before the job took the repo lock.
    OutOfBudget,
    /// Another operation holds the repo lock.
    Busy,
    Ran(std::result::Result<PruneChunk, PruneSkip>),
}

/// One clone's share of the ACK result.
#[derive(Default)]
struct ClonePass {
    deleted: u64,
    failed: u64,
    /// No chunk of the clone reached its end.
    skipped: bool,
}

/// Overrides for one test run of the handler.
#[cfg(test)]
#[derive(Clone)]
pub(super) struct PruneSeams {
    pub budget: PruneBudget,
    pub chunk: usize,
    /// Receives `submitted`, `awaiting_running_job` and `lock_wait` as the
    /// handler reaches each step.
    pub events: tokio::sync::mpsc::UnboundedSender<&'static str>,
}

#[derive(Clone, Default)]
struct PruneProbe {
    #[cfg(test)]
    events: Option<tokio::sync::mpsc::UnboundedSender<&'static str>>,
}

impl PruneProbe {
    fn note(&self, _event: &'static str) {
        #[cfg(test)]
        if let Some(events) = &self.events {
            let _ = events.send(_event);
        }
    }
}

/// Bare clones under `repos_dir`: directories (not symlinks) named
/// `<name>.git`, sorted by name, with the count of clones past
/// [`PRUNE_MAX_CLONES`].
fn inventory_bare_clones(
    repos_dir: &Path,
    budget: &PruneBudget,
) -> std::io::Result<(Vec<String>, u64)> {
    let entries = match std::fs::read_dir(repos_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), 0)),
        Err(error) => return Err(error),
    };
    let mut clones = Vec::new();
    for entry in entries {
        budget.check()?;
        let entry = entry?;
        // `file_type` does not follow symlinks.
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        if let Some(name) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_suffix(".git"))
            .filter(|name| !name.is_empty())
        {
            clones.push(name.to_owned());
        }
    }
    clones.sort();
    let overflow = clones.len().saturating_sub(PRUNE_MAX_CLONES) as u64;
    clones.truncate(PRUNE_MAX_CLONES);
    Ok((clones, overflow))
}

impl RuntimeEngine {
    pub(super) async fn prune_branches(
        &self,
        repos: Vec<BranchKeepSet>,
    ) -> Result<Option<serde_json::Value>> {
        let stores = self.repo_store()?.clone();
        #[cfg(test)]
        let seams = self.prune_seams.lock().unwrap().clone();
        #[cfg(test)]
        let (budget, chunk, probe) = match seams {
            Some(seams) => (
                seams.budget,
                seams.chunk,
                PruneProbe {
                    events: Some(seams.events),
                },
            ),
            None => (
                PruneBudget::new(repo::PRUNE_BRANCHES_BUDGET),
                repo::PRUNE_BRANCHES_CHUNK,
                PruneProbe::default(),
            ),
        };
        #[cfg(not(test))]
        let (budget, chunk, probe) = (
            PruneBudget::new(repo::PRUNE_BRANCHES_BUDGET),
            repo::PRUNE_BRANCHES_CHUNK,
            PruneProbe::default(),
        );

        // Only a proved store marker can attach this endpoint's KEEP set to a
        // physical bucket. Alias variants contribute to the same set.
        let mut keep: HashMap<String, HashSet<String>> = HashMap::new();
        for entry in repos {
            budget.check()?;
            let key = repo::prune_endpoint_key(&entry.repo_url).map_err(|_| {
                RuntimeError::Other("PruneBranches has an invalid KEEP endpoint".into())
            })?;
            keep.entry(key).or_default().extend(entry.keep_branches);
        }
        let keep = Arc::new(keep);
        let inventory_root = stores.root().clone();
        let inventory_budget = budget.clone();
        let (clones, overflow) = tokio::select! {
            result = crate::blocking::run_short_blocking(move || {
                inventory_bare_clones(&inventory_root.descriptor_path(), &inventory_budget)
            }) => result
                .map_err(|e| RuntimeError::Other(format!("PruneBranches inventory panicked: {e}")))?
                .map_err(|e| RuntimeError::Other(format!("PruneBranches inventory: {e}")))?,
            () = budget.expired() => return Err(
                RuntimeError::Other("PruneBranches budget expired during inventory".into()),
            ),
        };

        let (mut deleted, mut failed, mut skipped) = (0u64, 0u64, overflow);
        for clone in clones {
            let pass = self
                .prune_clone(&stores, &clone, &keep, &budget, chunk, &probe)
                .await;
            deleted += pass.deleted;
            failed += pass.failed;
            skipped += u64::from(pass.skipped);
        }
        tracing::info!(
            deleted,
            failed,
            repos_skipped = skipped,
            "PruneBranches: finished"
        );
        Ok(Some(serde_json::json!({
            "deleted": deleted,
            "failed": failed,
            "reposSkipped": skipped,
        })))
    }

    /// Run one clone's chunks until none remain or the budget is spent.
    ///
    /// A job takes the repo lock itself, with `try_lock`, only once it runs:
    /// a job queued behind an exhausted executor holds nothing. At expiry the
    /// handler abandons a job that has not started, and awaits and accounts
    /// one that has, so no job runs unaccounted.
    async fn prune_clone(
        &self,
        stores: &repo::RepoStore,
        clone: &str,
        keep: &Arc<HashMap<String, HashSet<String>>>,
        budget: &PruneBudget,
        chunk: usize,
        probe: &PruneProbe,
    ) -> ClonePass {
        let mutex = tokio::select! {
            mutex = self.repo_locks.try_lock_normalized(clone) => mutex,
            () = budget.expired() => return ClonePass { skipped: true, ..ClonePass::default() },
        };
        let spawned = self.repo_locks.spawned().clone();
        // Names a chunk kept or failed to delete; later chunks pass over them.
        let mut settled: Arc<HashSet<String>> = Arc::default();
        let mut pass = ClonePass::default();
        let mut finished_chunk = false;
        loop {
            if budget.spent() {
                pass.skipped = !finished_chunk;
                return pass;
            }
            let state = Arc::new(AtomicU8::new(JOB_PENDING));
            let job = crate::blocking::global_executor().run({
                let state = state.clone();
                let mutex = mutex.clone();
                let bucket = clone.to_owned();
                let stores = stores.clone();
                let keep = keep.clone();
                let spawned = spawned.clone();
                let settled = settled.clone();
                let budget = budget.clone();
                move || {
                    if state
                        .compare_exchange(
                            JOB_PENDING,
                            JOB_RUNNING,
                            Ordering::SeqCst,
                            Ordering::SeqCst,
                        )
                        .is_err()
                    {
                        return ChunkJob::Abandoned;
                    }
                    if budget.spent() {
                        return ChunkJob::OutOfBudget;
                    }
                    let Ok(_guard) = mutex.try_lock_owned() else {
                        return ChunkJob::Busy;
                    };
                    ChunkJob::Ran(repo::prune_verified_branches_chunk(
                        &stores, &bucket, &keep, &spawned, &settled, &budget, chunk,
                    ))
                }
            });
            tokio::pin!(job);
            probe.note("submitted");
            let ran = tokio::select! {
                biased;
                ran = &mut job => ran,
                () = budget.expired() => {
                    if state
                        .compare_exchange(JOB_PENDING, JOB_ABANDONED, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                    {
                        pass.skipped = !finished_chunk;
                        return pass;
                    }
                    probe.note("awaiting_running_job");
                    job.await
                }
            };
            match ran {
                Ok(ChunkJob::Ran(Ok(result))) => {
                    finished_chunk = true;
                    pass.deleted += result.deleted;
                    pass.failed += result.failed;
                    let settled = Arc::make_mut(&mut settled);
                    settled.extend(result.failed_names);
                    settled.extend(result.kept_names);
                    if !result.more {
                        return pass;
                    }
                }
                Ok(ChunkJob::Busy) => {
                    probe.note("lock_wait");
                    let acquired = tokio::select! {
                        guard = tokio::time::timeout(budget.remaining(), mutex.lock()) => guard.is_ok(),
                        () = budget.expired() => false,
                    };
                    if !acquired {
                        pass.skipped = !finished_chunk;
                        return pass;
                    }
                }
                Ok(ChunkJob::Ran(Err(PruneSkip::Rule(reason)))) => {
                    tracing::info!(clone, %reason, "PruneBranches: clone left untouched");
                    pass.skipped = !finished_chunk;
                    return pass;
                }
                Ok(
                    ChunkJob::Abandoned
                    | ChunkJob::OutOfBudget
                    | ChunkJob::Ran(Err(PruneSkip::Budget)),
                ) => {
                    pass.skipped = !finished_chunk;
                    return pass;
                }
                Err(error) => {
                    tracing::warn!(clone, %error, "PruneBranches: chunk worker failed");
                    pass.skipped = !finished_chunk;
                    return pass;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::blocking::{DelayGate, ReleaseGateOnDrop};
    use crate::repo::prune_fixture::PruneRepo;
    use serde_json::json;

    fn engine_in(repos: &Path) -> RuntimeEngine {
        RuntimeEngine::new().with_repos_dir(Some(repos.to_owned()))
    }

    fn verified_owner() -> crate::types::VerifiedRepoOwner {
        crate::types::VerifiedRepoOwner {
            provider: crate::types::GitProviderKind::Gitlab,
            forge_origin: "https://example.com".into(),
            repository_id: "1".into(),
        }
    }

    fn binding(url: &str) -> repo::RepoBinding {
        repo_binding_for_command(url, &verified_owner()).unwrap()
    }

    fn bucket_of(engine: &RuntimeEngine, url: &str) -> String {
        engine
            .repo_store()
            .unwrap()
            .provisional(&binding(url))
            .unwrap()
            .bucket()
            .to_owned()
    }

    fn clone_of(engine: &RuntimeEngine, url: &str) -> PruneRepo {
        let stores = engine.repo_store().unwrap();
        let binding = binding(url);
        let layout = stores.provisional(&binding).unwrap();
        let mut fixture = None;
        stores
            .initialize(&layout, &binding, |stage| {
                let repo = PruneRepo::init(stage.path());
                repo.git(&["config", "remote.origin.url", url]);
                fixture = Some(PruneRepo {
                    bare: layout.bare_path(),
                    ..repo
                });
                Ok(())
            })
            .unwrap();
        fixture.unwrap()
    }

    fn prune_command(repos: &[(&str, &[&str])]) -> Command {
        Command::PruneBranches {
            repos: repos
                .iter()
                .map(|(url, keep)| BranchKeepSet {
                    repo_url: (*url).to_owned(),
                    keep_branches: keep.iter().map(|name| (*name).to_owned()).collect(),
                })
                .collect(),
        }
    }

    fn install(
        engine: &RuntimeEngine,
        budget: &PruneBudget,
        chunk: usize,
    ) -> tokio::sync::mpsc::UnboundedReceiver<&'static str> {
        let (events, received) = tokio::sync::mpsc::unbounded_channel();
        *engine.prune_seams.lock().unwrap() = Some(PruneSeams {
            budget: budget.clone(),
            chunk,
            events,
        });
        received
    }

    async fn reached(
        events: &mut tokio::sync::mpsc::UnboundedReceiver<&'static str>,
        wanted: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while events.recv().await.expect("handler dropped its probe") != wanted {}
        })
        .await
        .unwrap_or_else(|_| panic!("handler never reached {wanted}"));
    }

    fn start(
        engine: &RuntimeEngine,
        command: Command,
    ) -> tokio::task::JoinHandle<Result<Option<serde_json::Value>>> {
        let engine = engine.clone();
        tokio::spawn(async move { engine.handle_command(command).await })
    }

    #[tokio::test]
    async fn prune_inventories_clones_and_unions_keep_sets_of_url_aliases() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let repos = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let engine = engine_in(repos.path());
        let root = engine.repos_dir.clone().unwrap();
        let a = clone_of(&engine, "https://example.com/org/a.git");
        for name in ["first", "second", "gone"] {
            a.branch(name, &a.base);
        }
        let b = clone_of(&engine, "https://example.com/org/b.git");
        b.branch("old", &b.base);
        // A symlinked clone and a file are not inventoried.
        let linked = PruneRepo::init(&outside.path().join("linked.git"));
        linked.branch("old", &linked.base);
        std::os::unix::fs::symlink(&linked.bare, root.join("example.com-org-linked.git")).unwrap();
        std::fs::write(root.join("stray.git"), "").unwrap();

        let value = engine
            .handle_command(prune_command(&[
                ("https://example.com/org/a.git", &["first"]),
                ("https://token@example.com/org/a/", &["second"]),
            ]))
            .await
            .unwrap()
            .unwrap();

        assert_eq!(
            value,
            json!({ "deleted": 2, "failed": 0, "reposSkipped": 0 })
        );
        assert!(a.has_branch("first") && a.has_branch("second"));
        assert!(!a.has_branch("gone"));
        assert!(!b.has_branch("old"));
        assert!(linked.has_branch("old"));
    }

    #[tokio::test]
    async fn prune_requires_attested_legacy_and_keyed_stores_without_mutating_proof() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let repos = tempfile::tempdir().unwrap();
        let engine = engine_in(repos.path());
        let stores = engine.repo_store().unwrap();
        let marked_url = "https://example.com/org/old.git";
        let marked = PruneRepo::init(&repos.path().join("legacy.git"));
        marked.git(&["config", "remote.origin.url", marked_url]);
        marked.branch("parked", &marked.base);
        marked.branch("done", &marked.base);
        stores
            .record_legacy_offline("legacy", &binding(marked_url), marked_url)
            .unwrap();

        let unknown = PruneRepo::init(&repos.path().join("unmarked.git"));
        unknown.git(&[
            "config",
            "remote.origin.url",
            "https://example.com/org/unmarked.git",
        ]);
        unknown.branch("done", &unknown.base);
        let current = clone_of(&engine, "https://example.com/org/current.git");
        let retired = repos.path().join("retired");
        std::fs::rename(&current.bare, &retired).unwrap();
        let replacement = PruneRepo::init(&current.bare);
        replacement.git(&[
            "config",
            "remote.origin.url",
            "https://example.com/org/current.git",
        ]);
        replacement.branch("done", &replacement.base);

        let value = engine
            .handle_command(prune_command(&[(marked_url, &["parked"])]))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            value,
            json!({ "deleted": 1, "failed": 0, "reposSkipped": 2 })
        );
        assert!(marked.has_branch("parked"));
        assert!(!marked.has_branch("done"));
        assert!(unknown.has_branch("done"));
        assert!(replacement.has_branch("done"));
        assert!(
            std::fs::read_dir(repos.path().join(".unc-repo-stores/quarantine"))
                .unwrap()
                .next()
                .is_none()
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn expiry_during_read_only_store_proof_starts_no_deletion() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let repos = tempfile::tempdir().unwrap();
        let engine = engine_in(repos.path());
        let url = "https://example.com/org/a.git";
        let repo = clone_of(&engine, url);
        repo.branch("done", &repo.base);
        let private = repos.path().join(".unc-repo-stores");
        let owner = private
            .join("owners")
            .join(format!("{}.json", bucket_of(&engine, url)));
        let original = std::fs::read(&owner).unwrap();
        let gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(gate.clone());
        let budget = PruneBudget::new(repo::PRUNE_BRANCHES_BUDGET).during_proof({
            let gate = gate.clone();
            move || gate.wait()
        });
        let mut events = install(&engine, &budget, 1);

        let run = start(&engine, prune_command(&[]));
        gate.wait_for_entries(1).await;
        budget.force_expiry();
        reached(&mut events, "awaiting_running_job").await;
        gate.release();

        assert_eq!(
            run.await.unwrap().unwrap().unwrap(),
            json!({ "deleted": 0, "failed": 0, "reposSkipped": 1 })
        );
        assert!(repo.has_branch("done"));
        assert_eq!(std::fs::read(owner).unwrap(), original);
        assert!(std::fs::read_dir(private.join("quarantine"))
            .unwrap()
            .next()
            .is_none());
    }

    #[tokio::test]
    async fn held_repo_lock_leaves_the_clone_skipped_at_expiry() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let repos = tempfile::tempdir().unwrap();
        let engine = engine_in(repos.path());
        let url = "https://example.com/org/a.git";
        let repo = clone_of(&engine, url);
        repo.branch("done", &repo.base);
        let budget = PruneBudget::new(repo::PRUNE_BRANCHES_BUDGET);
        let mut events = install(&engine, &budget, repo::PRUNE_BRANCHES_CHUNK);
        let held = engine
            .repo_locks
            .acquire_normalized(&bucket_of(&engine, url))
            .await;

        let run = start(&engine, prune_command(&[]));
        reached(&mut events, "lock_wait").await;
        budget.force_expiry();
        let value = run.await.unwrap().unwrap().unwrap();

        assert_eq!(
            value,
            json!({ "deleted": 0, "failed": 0, "reposSkipped": 1 })
        );
        drop(held);
        assert!(repo.has_branch("done"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn prune_queued_behind_an_exhausted_executor_never_locks_or_runs() {
        let _executors = crate::blocking::isolate_test_executors(1, 1);
        let gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(gate.clone());
        let occupant = tokio::spawn(crate::blocking::global_executor().run({
            let gate = gate.clone();
            move || gate.wait()
        }));
        gate.wait_for_entries(1).await;
        let repos = tempfile::tempdir().unwrap();
        let engine = engine_in(repos.path());
        let url = "https://example.com/org/a.git";
        let repo = clone_of(&engine, url);
        repo.branch("done", &repo.base);
        let deletion_phases = Arc::new(AtomicUsize::new(0));
        let budget = PruneBudget::new(repo::PRUNE_BRANCHES_BUDGET).before_deletion({
            let deletion_phases = deletion_phases.clone();
            move || {
                deletion_phases.fetch_add(1, Ordering::SeqCst);
            }
        });
        let mut events = install(&engine, &budget, repo::PRUNE_BRANCHES_CHUNK);

        let run = start(&engine, prune_command(&[]));
        reached(&mut events, "submitted").await;
        while crate::blocking::global_executor().waiting() == 0 {
            tokio::task::yield_now().await;
        }
        assert!(
            engine
                .repo_locks
                .try_acquire_bucket(&bucket_of(&engine, url))
                .await
                .is_some(),
            "a queued prune job holds the repo lock"
        );
        budget.force_expiry();
        let value = run.await.unwrap().unwrap().unwrap();

        assert_eq!(
            value,
            json!({ "deleted": 0, "failed": 0, "reposSkipped": 1 })
        );
        assert_eq!(
            crate::blocking::global_executor().waiting(),
            0,
            "the abandoned job left the executor queue"
        );
        gate.release();
        occupant.await.unwrap().unwrap();
        crate::blocking::global_executor().run(|| ()).await.unwrap();
        assert_eq!(deletion_phases.load(Ordering::SeqCst), 0);
        assert!(repo.has_branch("done"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn expiry_after_deletion_admission_accounts_the_chunk_and_starts_no_other() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let repos = tempfile::tempdir().unwrap();
        let engine = engine_in(repos.path());
        let repo = clone_of(&engine, "https://example.com/org/a.git");
        repo.branch("a", &repo.base);
        repo.branch("b", &repo.base);
        let gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(gate.clone());
        let budget = PruneBudget::new(repo::PRUNE_BRANCHES_BUDGET).on_deletion_admitted({
            let gate = gate.clone();
            move || gate.wait()
        });
        let mut events = install(&engine, &budget, 1);

        let run = start(&engine, prune_command(&[]));
        gate.wait_for_entries(1).await;
        budget.force_expiry();
        reached(&mut events, "awaiting_running_job").await;
        gate.release();
        let value = run.await.unwrap().unwrap().unwrap();

        assert_eq!(
            value,
            json!({ "deleted": 1, "failed": 0, "reposSkipped": 0 })
        );
        assert_eq!(gate.entered(), 1, "no second chunk started");
        assert!(!repo.has_branch("a"));
        assert!(repo.has_branch("b"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn expiry_before_deletion_admission_deletes_nothing_and_skips_the_repo() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let repos = tempfile::tempdir().unwrap();
        let engine = engine_in(repos.path());
        let repo = clone_of(&engine, "https://example.com/org/a.git");
        repo.branch("a", &repo.base);
        repo.branch("b", &repo.base);
        let gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(gate.clone());
        let admitted = Arc::new(AtomicUsize::new(0));
        // The chunk's reads are done and its deletion phase has not taken the
        // fence when the budget runs out.
        let budget = PruneBudget::new(repo::PRUNE_BRANCHES_BUDGET)
            .before_deletion({
                let gate = gate.clone();
                move || gate.wait()
            })
            .on_deletion_admitted({
                let admitted = admitted.clone();
                move || {
                    admitted.fetch_add(1, Ordering::SeqCst);
                }
            });
        let mut events = install(&engine, &budget, 1);

        let run = start(&engine, prune_command(&[]));
        gate.wait_for_entries(1).await;
        budget.force_expiry();
        reached(&mut events, "awaiting_running_job").await;
        gate.release();
        let value = run.await.unwrap().unwrap().unwrap();

        assert_eq!(
            value,
            json!({ "deleted": 0, "failed": 0, "reposSkipped": 1 })
        );
        assert_eq!(gate.entered(), 1, "no second chunk started");
        assert_eq!(admitted.load(Ordering::SeqCst), 0, "no deletion admitted");
        assert!(repo.has_branch("a"));
        assert!(repo.has_branch("b"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn spawn_registers_its_branch_until_its_git_job_exits() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let temp = tempfile::tempdir().unwrap();
        let engine = Arc::new(engine_in(&temp.path().join("repos")));
        let gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(gate.clone());
        *engine.spawn_git_gate.lock().unwrap() = Some(gate.clone());
        let agent = AgentId::new("prune-registration");
        let url = "https://example.com/org/registration.git".to_owned();
        let clone = bucket_of(&engine, &url);
        engine
            .handle_command(Command::SpawnAgent {
                task_id: "1".into(),
                agent_id: agent.clone(),
                adapter: "mock".into(),
                spawn: Box::new(SpawnConfig::default()),
                mcp: McpConfig::default(),
                git: Some(GitConfig {
                    repo_url: url.clone(),
                    verified_owner: verified_owner(),
                    git_token: Default::default(),
                    auth_scheme: None,
                    worktree: WorktreeKind::Branch {
                        parent_branch: "main".into(),
                        branch: "task/1".into(),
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
                session_resume_policy: crate::types::SessionResumePolicy::Required,
                fork_from: None,
                project_slug: "unc".into(),
                files: vec![],
            })
            .await
            .unwrap();
        gate.wait_for_entries(1).await;
        let spawned = engine.repo_locks.spawned();
        assert!(spawned
            .excluded(
                &clone,
                std::time::Instant::now() + Duration::from_secs(2 * 3600)
            )
            .contains("task/1"));

        // The registration outlives the aborted caller until the git job exits.
        let abort = engine
            .spawning
            .read()
            .await
            .get(&agent)
            .unwrap()
            .abort
            .clone();
        abort.abort();
        while !abort.is_finished() {
            tokio::task::yield_now().await;
        }
        assert!(spawned
            .excluded(
                &clone,
                std::time::Instant::now() + Duration::from_secs(2 * 3600)
            )
            .contains("task/1"));
        gate.release();
        // The git job holds the repo lock to the end, so this waits for it.
        drop(engine.repo_locks.acquire_normalized(&clone).await);
        let finished = std::time::Instant::now();
        assert!(spawned.excluded(&clone, finished).contains("task/1"));
        assert!(!spawned
            .excluded(&clone, finished + repo::PRUNE_SPAWN_QUARANTINE)
            .contains("task/1"));
        engine.stop_all_agents().await;
    }
}
