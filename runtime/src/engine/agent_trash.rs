use super::{
    agent_sessions::list::{Entry, Key, SessionLists, TRASH_LIST},
    RuntimeEngine,
};
use crate::safe_remove::PinnedRoot;
use futures_util::future::BoxFuture;
use std::{
    collections::{BTreeSet, HashSet},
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
        let worker = TrashWorker {
            files,
            opencode: opencode_path(&roots.runtime_private),
            runtime: roots.runtime_private,
            lists,
            wake: self.trash_wake.clone(),
            delete: Box::new(move |entries| Box::pin(delete(entries))),
        };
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

impl TrashWorker {
    async fn run(self) {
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

    async fn pass(&self) -> bool {
        let mut remaining = false;
        for keep_list in [false, true] {
            let runtime = self.runtime.clone();
            let opencode = self.opencode.clone();
            let folders = self
                .files
                .run(move || {
                    let root = if keep_list {
                        runtime.child(Path::new(RUNTIME_TRASH), false)?
                    } else {
                        PinnedRoot::admit(&opencode, false)?
                            .child(Path::new(OPENCODE_TRASH), false)?
                    };
                    let mut ids = Vec::new();
                    for entry in fs::read_dir(root.descriptor_path())? {
                        let name = entry?.file_name();
                        if let Some(id) = name
                            .to_str()
                            .and_then(|name| Uuid::parse_str(name).ok())
                            .filter(|id| name == id.to_string().as_str())
                        {
                            ids.push(id);
                        }
                    }
                    Ok((root, ids))
                })
                .await
                .and_then(|result| result);
            let (root, ids) = match optional(folders) {
                Ok(Some(folders)) => folders,
                Ok(None) => continue,
                Err(error) => {
                    remaining = true;
                    tracing::error!(%error, keep_list, "cannot read agent trash");
                    continue;
                }
            };
            for id in ids {
                if self.wake.reserved(id) {
                    remaining = true;
                    continue;
                }
                match self.clean(&root, id, keep_list).await {
                    Ok(done) => remaining |= !done,
                    Err(error) => {
                        remaining = true;
                        tracing::error!(%id, path = %root.path().display(), %error, "agent trash remains");
                    }
                }
            }
        }
        remaining
    }

    async fn clean(&self, root: &PinnedRoot, id: Uuid, keep_list: bool) -> io::Result<bool> {
        let parent = root.clone();
        let lists = self.lists.clone();
        #[cfg(test)]
        let file_gate = self.wake.file_gate.lock().unwrap().take();
        let Some((dir, pending)) = self
            .files
            .run(move || {
                let Some(dir) = optional(parent.child(Path::new(&id.to_string()), false))? else {
                    return Ok(None);
                };
                #[cfg(test)]
                if let Some(gate) = file_gate {
                    gate.wait();
                }
                parent.clear_dir_except(
                    Path::new(&id.to_string()),
                    std::ffi::OsStr::new(if keep_list { TRASH_LIST } else { "" }),
                )?;
                dir.sync_directory()?;
                let pending = if keep_list {
                    lists.pending(id)?
                } else {
                    Vec::new()
                };
                Ok::<_, io::Error>(Some((dir, pending)))
            })
            .await??
        else {
            return Ok(true);
        };
        let gone = if pending.is_empty() {
            BTreeSet::new()
        } else {
            (self.delete)(pending).await
        };
        let root = root.clone();
        let lists = self.lists.clone();
        self.files
            .run(move || {
                if keep_list && !lists.settle(id, &gone)? {
                    tracing::info!(%id, "conversations remain in agent trash");
                    return Ok(false);
                }
                let name = id.to_string();
                if root.directory_identity(Path::new(&name))? != Some(dir.identity()?) {
                    return Err(io::Error::other("trash folder identity changed"));
                }
                fs::remove_dir(root.descriptor_path().join(name))?;
                root.sync_directory()?;
                Ok(true)
            })
            .await?
    }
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
    ) -> TrashWorker {
        let runtime = PinnedRoot::admit(&root.join("runtime"), true).unwrap();
        let lists = Arc::new(SessionLists::load(&runtime).unwrap());
        TrashWorker {
            files: TrashFiles::start().unwrap(),
            runtime,
            opencode: root.join("opencode"),
            lists,
            wake: Arc::default(),
            delete: Box::new(delete),
        }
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
        worker.lists = Arc::new(SessionLists::load(&worker.runtime).unwrap());

        assert!(worker.pass().await);
        assert!(!plain.exists());
        assert!(!pending.join("payload").exists());
        assert!(pending.join(TRASH_LIST).exists());
    }

    #[tokio::test]
    async fn refusal_does_not_block_another_folder_and_idle_worker_retries_hourly() {
        crate::test_clock::frozen(async {
            let temp = tempfile::tempdir().unwrap();
            let (attempts, mut observed) = tokio::sync::mpsc::unbounded_channel();
            let refuse = Arc::new(AtomicBool::new(true));
            let original = refuse.clone();
            let worker = worker(temp.path(), move |entries| {
                let key = entries.into_iter().next().unwrap().key;
                let gone = key.id != "retry" || !original.load(Ordering::Acquire);
                attempts.send(key.id.clone()).unwrap();
                Box::pin(async move { gone.then_some(key).into_iter().collect() })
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
