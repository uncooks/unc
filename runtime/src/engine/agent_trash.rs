use super::{
    agent_sessions::list::{Entry, Key, SessionLists, TRASH_LIST},
    RuntimeEngine,
};
use crate::safe_remove::PinnedRoot;
use futures_util::future::BoxFuture;
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs,
    future::Future,
    io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::Notify;
use uuid::Uuid;

pub(super) const RUNTIME_TRASH: &str = ".trash";
pub(super) const OPENCODE_TRASH: &str = ".unc-trash";
const RETRY: Duration = Duration::from_secs(60 * 60);

type FileJob = Box<dyn FnOnce() + Send>;
type Delete = dyn Fn(Vec<Entry>) -> BoxFuture<'static, BTreeSet<Key>> + Send + Sync;

/// Independent file capacity, including when launch and removal workers are busy.
#[derive(Clone)]
pub(super) struct TrashFiles(mpsc::Sender<FileJob>);

impl TrashFiles {
    pub(super) fn start() -> io::Result<Self> {
        let (send, receive) = mpsc::channel::<FileJob>();
        std::thread::Builder::new()
            .name("unc-agent-trash".into())
            .spawn(move || {
                crate::priority::Tier::Workload.enter();
                for job in receive {
                    job();
                }
            })?;
        Ok(Self(send))
    }

    pub(super) async fn run<T: Send + 'static>(
        &self,
        job: impl FnOnce() -> T + Send + 'static,
    ) -> io::Result<T> {
        let (done, result) = tokio::sync::oneshot::channel();
        let span = tracing::Span::current();
        self.0
            .send(Box::new(move || {
                if !done.is_closed() {
                    let _ = done.send(span.in_scope(job));
                }
            }))
            .map_err(|_| io::Error::other("agent trash file worker stopped"))?;
        result.await.map_err(io::Error::other)
    }
}

#[derive(Default)]
pub(super) struct TrashWake {
    changed: Notify,
    final_pass: AtomicBool,
    reserved: Mutex<HashSet<Uuid>>,
    #[cfg(test)]
    waiting_hourly: Notify,
    #[cfg(test)]
    file_gate: Mutex<Option<Arc<crate::blocking::DelayGate>>>,
}

impl TrashWake {
    pub(super) fn reserve(self: &Arc<Self>) -> Arc<Reservation> {
        let id = Uuid::new_v4();
        self.reserved.lock().unwrap().insert(id);
        Arc::new(Reservation {
            id,
            wake: self.clone(),
        })
    }

    fn reserved(&self, id: Uuid) -> bool {
        self.reserved.lock().unwrap().contains(&id)
    }
}

pub(super) struct Reservation {
    pub(super) id: Uuid,
    wake: Arc<TrashWake>,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.wake.reserved.lock().unwrap().remove(&self.id);
        self.wake.changed.notify_one();
    }
}

pub(crate) struct TrashTask {
    task: tokio::task::JoinHandle<()>,
    wake: Arc<TrashWake>,
}

impl TrashTask {
    pub(crate) async fn finish(&mut self) {
        self.wake.final_pass.store(true, Ordering::Release);
        self.wake.changed.notify_one();
        if let Err(error) = (&mut self.task).await {
            tracing::warn!(%error, "agent trash worker stopped");
        }
    }
}

impl Drop for TrashTask {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl RuntimeEngine {
    pub(crate) fn start_agent_trash<F>(
        &self,
        delete: impl Fn(Vec<Entry>) -> F + Send + Sync + 'static,
    ) -> Option<TrashTask>
    where
        F: Future<Output = BTreeSet<Key>> + Send + 'static,
    {
        let roots = self.cleanup_roots.clone()?;
        let lists = self.session_lists()?;
        let files = TrashFiles::start()
            .map_err(|error| {
                tracing::error!(%error, "cannot start agent trash file worker");
            })
            .ok()?;
        let worker = Arc::new(TrashWorker {
            files,
            opencode: opencode_path(&roots.runtime_private),
            runtime: roots.runtime_private,
            lists,
            wake: self.trash_wake.clone(),
            delete: Box::new(move |entries| Box::pin(delete(entries))),
        });
        let wake = worker.wake.clone();
        let task = tokio::spawn(worker.run());
        Some(TrashTask { task, wake })
    }

    pub(super) fn wake_agent_trash(&self) {
        self.trash_wake.changed.notify_one();
    }
}

struct TrashWorker {
    files: TrashFiles,
    runtime: PinnedRoot,
    opencode: PathBuf,
    lists: Arc<SessionLists>,
    wake: Arc<TrashWake>,
    delete: Box<Delete>,
}

#[derive(Default)]
struct Sweep {
    folders: Vec<Uuid>,
    entries: BTreeMap<Key, Entry>,
    remaining: bool,
}

impl TrashWorker {
    async fn run(self: Arc<Self>) {
        loop {
            let final_pass = self.wake.final_pass.load(Ordering::Acquire);
            let remaining = self.pass().await;
            if final_pass {
                break;
            }
            #[cfg(test)]
            if remaining {
                self.wake.waiting_hourly.notify_one();
            }
            tokio::select! {
                _ = self.wake.changed.notified() => {}
                _ = tokio::time::sleep(RETRY), if remaining => {}
            }
        }
    }

    async fn pass(self: &Arc<Self>) -> bool {
        let worker = self.clone();
        let mut sweep = match self.files.run(move || worker.sweep()).await {
            Ok(sweep) => sweep,
            Err(error) => {
                tracing::error!(%error, "cannot sweep agent trash");
                return true;
            }
        };
        if sweep.entries.is_empty() {
            return sweep.remaining;
        }
        let mut entries: Vec<_> = std::mem::take(&mut sweep.entries).into_values().collect();
        let offset = rand::random_range(0..entries.len());
        entries.rotate_left(offset);
        let gone = (self.delete)(entries).await;
        let worker = self.clone();
        let result = self.files.run(move || worker.settle(sweep, &gone)).await;
        result.and_then(|result| result).unwrap_or_else(|error| {
            tracing::error!(%error, "cannot settle agent trash");
            true
        })
    }

    fn settle(&self, sweep: Sweep, gone: &BTreeSet<Key>) -> io::Result<bool> {
        let Some(root) = optional(self.runtime.child(Path::new(RUNTIME_TRASH), false))? else {
            return Ok(sweep.remaining);
        };
        let mut remaining = sweep.remaining;
        for id in sweep.folders {
            remaining |=
                trash_remains(id, &root, finish_folder(&root, id, Some(&self.lists), gone));
        }
        Ok(remaining)
    }

    fn sweep(&self) -> Sweep {
        let mut sweep = Sweep::default();
        for (keep_list, root) in [
            (
                false,
                PinnedRoot::admit(&self.opencode, false)
                    .and_then(|root| root.child(Path::new(OPENCODE_TRASH), false)),
            ),
            (true, self.runtime.child(Path::new(RUNTIME_TRASH), false)),
        ] {
            let result = root.and_then(|root| {
                for entry in fs::read_dir(root.descriptor_path())? {
                    let name = entry?.file_name();
                    let Some(id) = name
                        .to_str()
                        .and_then(|name| Uuid::parse_str(name).ok())
                        .filter(|id| name == id.to_string().as_str())
                    else {
                        continue;
                    };
                    let result = self.clear(&root, id, keep_list, &mut sweep);
                    sweep.remaining |= trash_remains(id, &root, result);
                }
                Ok(())
            });
            if let Err(error) = optional(result) {
                tracing::error!(%error, keep_list, "cannot read agent trash");
                sweep.remaining = true;
            }
        }
        sweep
    }

    fn clear(
        &self,
        root: &PinnedRoot,
        id: Uuid,
        keep_list: bool,
        sweep: &mut Sweep,
    ) -> io::Result<bool> {
        if self.wake.reserved(id) {
            return Ok(true);
        }
        let name = id.to_string();
        let name = Path::new(&name);
        let Some(dir) = optional(root.child(name, false))? else {
            return Ok(false);
        };
        #[cfg(test)]
        if let Some(gate) = self.wake.file_gate.lock().unwrap().take() {
            gate.wait();
        }
        root.clear_dir_except(
            name,
            std::ffi::OsStr::new(if keep_list { TRASH_LIST } else { "" }),
        )?;
        dir.sync_directory()?;
        let lists = keep_list.then_some(self.lists.as_ref());
        if let Some(lists) = lists {
            let pending = lists.pending(id)?;
            if !pending.is_empty() {
                sweep
                    .entries
                    .extend(pending.into_iter().map(|entry| (entry.key.clone(), entry)));
                sweep.folders.push(id);
                return Ok(false);
            }
        }
        finish_folder(root, id, lists, &BTreeSet::new())
    }
}

fn finish_folder(
    root: &PinnedRoot,
    id: Uuid,
    lists: Option<&SessionLists>,
    gone: &BTreeSet<Key>,
) -> io::Result<bool> {
    if let Some(lists) = lists {
        if optional(lists.settle(id, gone))? == Some(false) {
            tracing::info!(%id, "conversations remain in agent trash");
            return Ok(true);
        }
    }
    optional(fs::remove_dir(root.descriptor_path().join(id.to_string())))?;
    root.sync_directory()?;
    Ok(false)
}

fn trash_remains(id: Uuid, root: &PinnedRoot, result: io::Result<bool>) -> bool {
    result.unwrap_or_else(|error| {
        tracing::error!(%id, path = %root.path().display(), %error, "agent trash remains");
        true
    })
}

pub(super) fn optional<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn opencode_path(_runtime: &PinnedRoot) -> PathBuf {
    #[cfg(test)]
    {
        _runtime.path().join(".test-opencode")
    }
    #[cfg(not(test))]
    {
        crate::agent_env::provider_homes()
            .opencode_data
            .join("opencode")
    }
}

pub(super) fn opencode_root(runtime: &PinnedRoot) -> io::Result<Option<PinnedRoot>> {
    optional(PinnedRoot::admit(&opencode_path(runtime), false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{engine::agent_sessions::Provider, types::AgentId};

    fn worker(
        root: &Path,
        delete: impl Fn(Vec<Entry>) -> BoxFuture<'static, BTreeSet<Key>> + Send + Sync + 'static,
    ) -> Arc<TrashWorker> {
        let runtime = PinnedRoot::admit(&root.join("runtime"), true).unwrap();
        let lists = Arc::new(SessionLists::load(&runtime).unwrap());
        Arc::new(TrashWorker {
            files: TrashFiles::start().unwrap(),
            runtime,
            opencode: root.join("opencode"),
            lists,
            wake: Arc::default(),
            delete: Box::new(delete),
        })
    }

    fn folder(root: &Path, id: Uuid) -> PathBuf {
        let dir = root.join(id.to_string());
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("payload"), "data").unwrap();
        dir
    }

    fn conversation(worker: &TrashWorker, agent: &str, session: &str) -> PathBuf {
        let id = Uuid::new_v4();
        let dir = folder(&worker.runtime.path().join(RUNTIME_TRASH), id);
        let agent = AgentId::new(agent);
        worker
            .lists
            .started(&agent, Provider::Opencode, session, None, false, None)
            .unwrap();
        worker.lists.hand_off(&agent, id).unwrap();
        dir
    }

    #[tokio::test]
    async fn skips_active_batch_on_both_volumes() {
        let temp = tempfile::tempdir().unwrap();
        let worker = worker(temp.path(), |_| unreachable!("files only"));
        let reservation = worker.wake.reserve();
        let runtime = worker.runtime.path().join(RUNTIME_TRASH);
        let opencode = worker.opencode.join(OPENCODE_TRASH);
        let active = [
            folder(&runtime, reservation.id),
            folder(&opencode, reservation.id),
        ];
        let inactive = [
            folder(&runtime, Uuid::new_v4()),
            folder(&opencode, Uuid::new_v4()),
        ];
        assert!(worker.pass().await);
        assert!(active.iter().all(|dir| dir.join("payload").exists()));
        assert!(inactive.iter().all(|dir| !dir.exists()));
        drop(reservation);
        assert!(!worker.pass().await);
        assert!(active.iter().all(|dir| !dir.exists()));
    }

    #[tokio::test]
    async fn files_are_removed_even_with_an_unreadable_live_list() {
        let temp = tempfile::tempdir().unwrap();
        let mut worker = worker(temp.path(), |_| {
            unreachable!("an opaque owner blocks providers")
        });
        let pending = conversation(&worker, "123", "pending");
        let plain = folder(&worker.runtime.path().join(RUNTIME_TRASH), Uuid::new_v4());
        fs::write(worker.runtime.path().join(".sessions/124"), b"not-json").unwrap();
        Arc::get_mut(&mut worker).unwrap().lists =
            Arc::new(SessionLists::load(&worker.runtime).unwrap());

        assert!(worker.pass().await);
        assert!(!plain.exists());
        assert!(!pending.join("payload").exists());
        assert!(pending.join(TRASH_LIST).exists());
    }

    #[tokio::test]
    async fn clears_all_files_then_calls_a_hung_provider_once_with_deduplicated_entries() {
        let temp = tempfile::tempdir().unwrap();
        let (seen, observed) = tokio::sync::oneshot::channel();
        let seen = Mutex::new(Some(seen));
        let worker = worker(temp.path(), move |entries| {
            seen.lock()
                .unwrap()
                .take()
                .expect("one provider call per pass")
                .send(entries)
                .unwrap();
            Box::pin(std::future::pending())
        });
        let owners = [AgentId::new("123"), AgentId::new("124")];
        for (agent, id) in owners.iter().zip(["first", "second"]) {
            for id in [id, "shared"] {
                worker
                    .lists
                    .started(agent, Provider::Opencode, id, None, false, None)
                    .unwrap();
            }
        }
        let batches = owners.map(|agent| {
            let batch = Uuid::new_v4();
            let dir = folder(&worker.runtime.path().join(RUNTIME_TRASH), batch);
            worker.lists.hand_off(&agent, batch).unwrap();
            dir
        });
        let files_only = folder(&worker.opencode.join(OPENCODE_TRASH), Uuid::new_v4());
        let task = tokio::spawn(worker.run());
        let entries = observed.await.unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(
            entries
                .into_iter()
                .map(|entry| entry.key.id)
                .collect::<BTreeSet<_>>(),
            BTreeSet::from(["first".into(), "second".into(), "shared".into()])
        );
        assert!(!files_only.exists());
        for batch in batches {
            assert!(!batch.join("payload").exists());
            assert!(batch.join(TRASH_LIST).exists());
        }
        assert!(!task.is_finished());
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }

    #[tokio::test]
    async fn remove_agent_confirms_and_launches_continue_while_provider_hangs() {
        use crate::{engine::tests, types::Command};

        let temp = tempfile::tempdir().unwrap();
        let repos = temp.path().join("repos");
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        let removed = AgentId::new("41");
        let unrelated = AgentId::new("42");
        let (seen, observed) = tokio::sync::oneshot::channel();
        let seen = Mutex::new(Some(seen));
        let lists = engine.session_lists().unwrap();
        lists
            .started(
                &removed,
                Provider::Opencode,
                "ses_retired",
                None,
                false,
                None,
            )
            .unwrap();
        let worker = engine
            .start_agent_trash(move |entries| {
                seen.lock().unwrap().take().unwrap().send(entries).unwrap();
                std::future::pending()
            })
            .unwrap();
        let scratch = repos.join("agents/41");
        fs::create_dir_all(&scratch).unwrap();
        fs::write(scratch.join("old"), "removed payload").unwrap();

        tokio::time::timeout(Duration::from_secs(10), async {
            let result = engine
                .handle_command(Command::RemoveAgent {
                    agent_id: removed.clone(),
                })
                .await
                .unwrap()
                .unwrap();
            assert_eq!(result["done"], true, "{result}");
            assert!(!scratch.exists());
            let pending = observed.await.unwrap();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].key.id, "ses_retired");

            let mut first = engine.subscribe_signals();
            let mut second = engine.subscribe_signals();
            let (same, other) = tokio::join!(
                engine.handle_command(tests::mock_spawn_command(&removed, 2, Uuid::new_v4())),
                engine.handle_command(tests::mock_spawn_command(&unrelated, 1, Uuid::new_v4())),
            );
            same.unwrap();
            other.unwrap();
            tokio::join!(
                tests::wait_for_replacement_spawn(&removed, &mut first),
                tests::wait_for_replacement_spawn(&unrelated, &mut second),
            );
        })
        .await
        .expect("removal and launches must not wait for provider deletion");
        assert!(!worker.task.is_finished());
        drop(worker);
        engine.stop_all_agents().await;
    }

    #[tokio::test]
    async fn refusal_does_not_block_another_folder_and_idle_worker_retries_hourly() {
        crate::test_clock::frozen(async {
            let temp = tempfile::tempdir().unwrap();
            let (attempts, mut observed) = tokio::sync::mpsc::unbounded_channel();
            let refuse = Arc::new(AtomicBool::new(true));
            let original = refuse.clone();
            let worker = worker(temp.path(), move |entries| {
                let gone = entries
                    .into_iter()
                    .filter_map(|entry| {
                        let key = entry.key;
                        let gone = key.id != "retry" || !original.load(Ordering::Acquire);
                        attempts.send(key.id.clone()).unwrap();
                        gone.then_some(key)
                    })
                    .collect();
                Box::pin(async move { gone })
            });
            let retry = conversation(&worker, "123", "retry");
            let completed = conversation(&worker, "124", "done");
            let bad_root = worker.opencode.join(OPENCODE_TRASH);
            fs::create_dir_all(&bad_root).unwrap();
            let bad = bad_root.join(Uuid::new_v4().to_string());
            std::os::unix::fs::symlink("missing", &bad).unwrap();
            let wake = worker.wake.clone();
            let task = tokio::spawn(worker.run());
            assert_ne!(
                observed.recv().await.unwrap(),
                observed.recv().await.unwrap()
            );
            wake.waiting_hourly.notified().await;
            assert!(!completed.exists());
            assert!(!retry.join("payload").exists());
            assert!(retry.join(TRASH_LIST).exists());
            assert!(bad.symlink_metadata().unwrap().is_symlink());
            fs::remove_file(&bad).unwrap();
            fs::create_dir(&bad).unwrap();
            refuse.store(false, Ordering::Release);
            tokio::time::advance(RETRY - Duration::from_secs(1)).await;
            assert!(observed.try_recv().is_err());
            tokio::time::advance(Duration::from_secs(2)).await;
            assert_eq!(observed.recv().await.as_deref(), Some("retry"));
            let mut handle = TrashTask { task, wake };
            handle.finish().await;
            assert!(!retry.exists());
            assert!(!bad.exists());
        })
        .await;
    }

    #[tokio::test]
    async fn unrelated_launch_runs_while_trash_sweep_holds_its_file_worker() {
        use crate::blocking::{DelayGate, ReleaseGateOnDrop};
        let temp = tempfile::tempdir().unwrap();
        let repos = temp.path().join("repos");
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        let target = folder(&repos.join("runtime/.trash"), Uuid::new_v4());
        for i in 0..256 {
            fs::write(target.join(i.to_string()), b"payload").unwrap();
        }
        let gate = Arc::new(DelayGate::default());
        let release = ReleaseGateOnDrop(gate.clone());
        *engine.trash_wake.file_gate.lock().unwrap() = Some(gate.clone());
        let mut task = engine
            .start_agent_trash(|_| async { BTreeSet::new() })
            .unwrap();
        gate.wait_for_entries(1).await;

        let agent = AgentId::new("123");
        let mut signals = engine.subscribe_signals();
        engine
            .handle_command(crate::engine::tests::mock_spawn_command(
                &agent,
                1,
                Uuid::new_v4(),
            ))
            .await
            .unwrap();
        crate::engine::tests::wait_for_replacement_spawn(&agent, &mut signals).await;
        assert!(target.exists());
        drop(release);
        task.finish().await;
        assert!(!target.exists());
        engine.stop_all_agents().await;
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "requires a local Docker daemon and pgvector/pgvector:pg18 already present"]
    async fn trash_uses_existing_reclaim_for_files_owned_by_another_user() {
        use std::{
            os::unix::fs::MetadataExt, path::PathBuf, process::Command, sync::atomic::AtomicUsize,
        };

        fn docker(path: &Path, script: &str) -> Result<(), String> {
            let output = Command::new("docker")
                .args([
                    "run",
                    "--rm",
                    "--pull=never",
                    "--network=none",
                    "--entrypoint",
                    "/bin/sh",
                    "-v",
                ])
                .arg(format!("{}:/target", path.display()))
                .args(["pgvector/pgvector:pg18", "-ec", script])
                .output()
                .map_err(|error| error.to_string())?;
            if !output.status.success() {
                return Err(String::from_utf8_lossy(&output.stderr).into_owned());
            }
            Ok(())
        }

        struct DockerReclaimer {
            target: PathBuf,
            uid: u32,
            gid: u32,
            calls: AtomicUsize,
        }

        impl crate::safe_remove::ForeignReclaimer for DockerReclaimer {
            fn reclaim(
                &self,
                parent: &PinnedRoot,
                relative: &Path,
                identity: (u64, u64),
                _scope: crate::docker::reclaim::ReclaimScope,
            ) -> Result<(), String> {
                assert_eq!(parent.path().join(relative), self.target);
                assert_eq!(parent.directory_identity(relative).unwrap(), Some(identity));
                self.calls.fetch_add(1, Ordering::SeqCst);
                docker(
                    &self.target,
                    &format!(
                        "chown {}:{} /target/locked; chmod 700 /target/locked",
                        self.uid, self.gid
                    ),
                )
            }
        }

        let uid = rustix::process::geteuid().as_raw();
        if uid == 0 {
            return; // Root does not need the foreign reclaim path.
        }
        let dir = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let worker = worker(dir.path(), |_| unreachable!("files only"));
        let target = folder(&worker.runtime.path().join(RUNTIME_TRASH), Uuid::new_v4());
        fs::create_dir_all(target.join("locked")).unwrap();
        fs::write(target.join("locked/foreign"), b"foreign").unwrap();
        let foreign = if uid == 2001 { 2002 } else { 2001 };
        docker(
            &target,
            &format!("chown {foreign} /target/locked; chmod 700 /target/locked"),
        )
        .unwrap();
        assert_eq!(fs::metadata(target.join("locked")).unwrap().uid(), foreign);
        let reclaimer = Arc::new(DockerReclaimer {
            target: target.clone(),
            uid,
            gid: rustix::process::getegid().as_raw(),
            calls: AtomicUsize::new(0),
        });
        let install = reclaimer.clone();
        worker
            .files
            .run(move || crate::safe_remove::set_thread_foreign_reclaimer_for_test(install))
            .await
            .unwrap();
        assert!(!worker.pass().await);
        assert_eq!(reclaimer.calls.load(Ordering::SeqCst), 1);
        assert!(!target.exists());
    }
}
