//! Runtime-owned durable capture/build/upload queue. Agent lifetimes only own capture requests.
mod builder;
const SNAPSHOT_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);
/// How often contexts whose worktree any path deleted are retired.
const CONTEXT_RECONCILE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);
/// Scopes built from the live worktree; each keeps a content-hash mark.
const LIVE_SCOPES: [&str; 2] = ["uncommitted", "task"];
pub(crate) const FINAL_SNAPSHOT_CAPTURE_BUDGET: Duration = Duration::from_secs(60);

use crate::kbs::SecretString;
use crate::types::{
    AgentId, RuntimeFailureCause, RuntimeFailureScope, RuntimeOperation, RuntimeOperationFailure,
    Signal,
};
use crate::ws_client::DurableSignalStore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, RwLock, Weak,
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub agent_id: String,
    pub execution_generation: u64,
    pub spawn_incarnation_id: Uuid,
    pub worktree: PathBuf,
    pub repository: PathBuf,
    pub branch: String,
    pub base_ref: Option<String>,
    device: u64,
    inode: u64,
}
impl Context {
    fn key(&self) -> String {
        hex(&Sha256::digest(
            format!(
                "{}\0{}\0{}",
                self.agent_id, self.execution_generation, self.spawn_incarnation_id
            )
            .as_bytes(),
        ))
    }
    fn same_worktree(&self, m: &fs::Metadata) -> bool {
        m.dev() == self.device && m.ino() == self.inode && m.is_dir()
    }
    /// The registered worktree is gone, or another directory replaced it.
    fn worktree_gone(&self) -> bool {
        match fs::symlink_metadata(&self.worktree) {
            Err(e) => e.kind() == io::ErrorKind::NotFound,
            Ok(m) => !self.same_worktree(&m),
        }
    }
    fn verify(&self) -> io::Result<()> {
        let m = fs::symlink_metadata(&self.worktree)?;
        if !self.same_worktree(&m) {
            return Err(io::Error::other("snapshot worktree identity changed"));
        }
        Ok(())
    }
    /// A job can never be built again: live scopes lost their worktree (or it was
    /// replaced), commits lost their repository. Other I/O errors stay retryable.
    fn source_gone(&self, scope: &str) -> bool {
        if scope != "commit" {
            return self.worktree_gone();
        }
        matches!(fs::symlink_metadata(&self.repository), Err(e) if e.kind() == io::ErrorKind::NotFound)
    }
}
/// A context file. `supersedes` names the contexts of the same agent and
/// worktree this registration replaced, so a crash before their retirement
/// still retires them at startup. Files without it parse as empty.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContextRecord {
    #[serde(flatten)]
    context: Context,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    supersedes: Vec<String>,
}
/// A context and its change state exist exactly while it is retained.
struct Retained {
    record: ContextRecord,
    state: ChangeState,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    context: Context,
    seq: u64,
    scope: String,
    commit_sha: Option<String>,
    created_at: i64,
    archive: Option<String>,
    content_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    terminal_failure: Option<RuntimeOperationFailure>,
}
struct Config {
    root: PathBuf,
    url: url::Url,
    runtime_id: String,
    key: SecretString,
    cap: Arc<AtomicU64>,
}
#[derive(Default)]
struct ChangeState {
    key: Option<String>,
    last_build: Option<Instant>,
    final_captured: bool,
    final_failure_reported: bool,
}
const BUILD_SLOTS: usize = 2;

#[derive(Default)]
struct AgentTurn {
    id: String,
    gate: Arc<tokio::sync::Mutex<()>>,
}

struct BuildPool {
    slots: Arc<Semaphore>,
    turns: Mutex<VecDeque<AgentTurn>>,
}

impl Default for BuildPool {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(BUILD_SLOTS)),
            turns: Mutex::default(),
        }
    }
}

struct BuildPermit {
    _agent: OwnedMutexGuard<()>,
    _slot: OwnedSemaphorePermit,
}

impl BuildPool {
    async fn slot(&self) -> OwnedSemaphorePermit {
        self.slots.clone().acquire_owned().await.unwrap()
    }

    async fn acquire_agent(&self, id: &str) -> OwnedMutexGuard<()> {
        let gate = {
            let mut turns = self.turns.lock().unwrap();
            match turns.iter().find(|turn| turn.id == id) {
                Some(turn) => turn.gate.clone(),
                None => {
                    let gate = Arc::default();
                    turns.push_back(AgentTurn {
                        id: id.into(),
                        gate: Arc::clone(&gate),
                    });
                    gate
                }
            }
        };
        gate.lock_owned().await
    }

    async fn acquire(&self, id: &str) -> BuildPermit {
        // A final capture behind its own agent must not reserve another slot.
        let agent = self.acquire_agent(id).await;
        BuildPermit {
            _agent: agent,
            _slot: self.slot().await,
        }
    }

    fn claim(
        &self,
        slot: OwnedSemaphorePermit,
        ready: impl Iterator<Item = (PathBuf, Entry)>,
    ) -> Option<(PathBuf, Entry, BuildPermit)> {
        let mut jobs = HashMap::<String, (PathBuf, Entry)>::new();
        for (path, entry) in ready {
            let id = &entry.context.agent_id;
            if jobs
                .get(id)
                .is_none_or(|(_, old)| (entry.created_at, entry.seq) < (old.created_at, old.seq))
            {
                jobs.insert(id.clone(), (path, entry));
            }
        }

        let mut turns = self.turns.lock().unwrap();
        // Keep gates referenced by direct waiters or running jobs even when
        // their sidecar has been superseded. Replacement jobs inherit the turn.
        turns.retain(|turn| jobs.contains_key(&turn.id) || Arc::strong_count(&turn.gate) > 1);
        let mut new: std::collections::BTreeSet<_> = jobs.keys().collect();
        for turn in turns.iter() {
            new.remove(&turn.id);
        }
        turns.extend(new.into_iter().map(|id| AgentTurn {
            id: id.clone(),
            ..Default::default()
        }));

        let (index, agent) = turns.iter().enumerate().find_map(|(i, turn)| {
            jobs.get(&turn.id)?;
            Some((i, turn.gate.clone().try_lock_owned().ok()?))
        })?;
        let turn = turns.remove(index).unwrap();
        let (path, entry) = jobs.remove(&turn.id).unwrap();
        turns.push_back(turn);
        Some((
            path,
            entry,
            BuildPermit {
                _agent: agent,
                _slot: slot,
            },
        ))
    }
}

#[derive(Default)]
pub struct SnapshotRuntime {
    config: RwLock<Option<Arc<Config>>>,
    contexts: Mutex<HashMap<String, Retained>>,
    disk: Mutex<()>,
    reporter: RwLock<Option<Weak<DurableSignalStore>>>,
    // An I/O error recording a disposition may be transient. Retain the
    // outcome in memory and retry its durable transition independently of HTTP.
    pending_dispositions: Mutex<HashMap<PathBuf, Entry>>,
    missing_final_contexts: Mutex<std::collections::HashSet<String>>,
    retries: Mutex<HashMap<PathBuf, (u32, Instant)>>,
    builds: BuildPool,
    notify: Notify,
    report_notify: Notify,
    started: AtomicBool,
    stopped: AtomicBool,
    #[cfg(test)]
    next_build_probe: Mutex<Option<(Arc<crate::blocking::DelayGate>, tracing::Dispatch)>>,
    #[cfg(test)]
    retire_fault: Mutex<Option<(String, RetireStep)>>,
}
/// A retirement step a test can fail once for one key.
#[derive(Clone, Copy, PartialEq)]
enum RetireStep {
    Unlink,
    Sync,
}
impl SnapshotRuntime {
    /// Install only runtime-private credentials. No configuration reaches a harness environment.
    pub fn configure(
        self: &Arc<Self>,
        workdir: &Path,
        ws_url: &url::Url,
        runtime_id: &str,
        key: SecretString,
        cap: Arc<AtomicU64>,
    ) -> io::Result<()> {
        let mut url = ws_url.clone();
        let scheme = match url.scheme() {
            "ws" => "http",
            "wss" => "https",
            _ => return Err(io::Error::other("invalid runtime endpoint")),
        };
        url.set_scheme(scheme)
            .map_err(|_| io::Error::other("invalid runtime origin"))?;
        url.set_path("/api/runtime/diff-snapshots");
        url.set_query(None);
        url.set_fragment(None);
        fs::create_dir_all(workdir)?;
        let private = workdir.join(".unc");
        let root = private.join("snapshots");
        for dir in [
            private,
            root.clone(),
            root.join("queue"),
            root.join("seq"),
            root.join("contexts"),
            root.join("build"),
        ] {
            match fs::create_dir(&dir) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            let metadata = fs::symlink_metadata(&dir)?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(io::Error::other(
                    "snapshot directory is not a private directory",
                ));
            }
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        }
        for dir in [
            root.join("queue"),
            root.join("seq"),
            root.join("contexts"),
            root.join("build"),
        ] {
            for file in fs::read_dir(dir)? {
                let file = file?;
                if file.file_name().to_string_lossy().ends_with(".tmp")
                    || file.file_name().to_string_lossy().starts_with("build-")
                    || file.path().parent() == Some(root.join("build").as_path())
                {
                    if file.file_type()?.is_dir() {
                        fs::remove_dir_all(file.path())?;
                    } else {
                        fs::remove_file(file.path())?;
                    }
                }
            }
        }
        for file in fs::read_dir(root.join("contexts"))? {
            let file = file?;
            if let Ok(bytes) = fs::read(file.path()) {
                if let Ok(record) = serde_json::from_slice::<ContextRecord>(&bytes) {
                    self.contexts.lock().unwrap().insert(
                        record.context.key(),
                        Retained {
                            record,
                            state: ChangeState::default(),
                        },
                    );
                }
            }
        }
        *self.config.write().unwrap() = Some(Arc::new(Config {
            root,
            url,
            runtime_id: runtime_id.into(),
            key,
            cap,
        }));
        if let Some(config) = self.config() {
            let _disk = self.disk.lock().unwrap();
            self.reconcile_locked(&config.root);
            // A counter or mark whose context is not retained can never be
            // used again: its context was retired, or retirement was
            // interrupted after the context file went.
            let retained: std::collections::HashSet<_> =
                self.contexts.lock().unwrap().keys().cloned().collect();
            for item in fs::read_dir(config.root.join("seq"))? {
                let item = item?;
                let name = item.file_name();
                let name = name.to_string_lossy();
                let key = name.split('-').next().unwrap_or_default();
                if !retained.contains(key) {
                    if let Err(error) = fs::remove_file(item.path()) {
                        tracing::warn!(%error, "could not remove retired snapshot mark");
                    }
                }
            }
            drop(_disk);
            let referenced: std::collections::HashSet<_> = entries(&config)?
                .into_iter()
                .filter_map(|(_, e)| e.archive)
                .collect();
            for item in fs::read_dir(config.root.join("queue"))? {
                let item = item?;
                if item.path().extension().is_some_and(|e| e == "zip")
                    && !referenced.contains(&item.file_name().to_string_lossy().into_owned())
                {
                    fs::remove_file(item.path())?;
                }
            }
        }
        Ok(())
    }
    fn config(&self) -> Option<Arc<Config>> {
        self.config.read().ok()?.clone()
    }
    pub(crate) fn install_reporter(&self, store: &Arc<DurableSignalStore>) {
        *self.reporter.write().unwrap() = Some(Arc::downgrade(store));
        self.report_notify.notify_one();
    }

    fn reporter(&self) -> Option<Arc<DurableSignalStore>> {
        self.reporter
            .read()
            .unwrap()
            .as_ref()
            .and_then(Weak::upgrade)
    }

    fn report_capture_failure(
        &self,
        scope: RuntimeFailureScope,
        cause: RuntimeFailureCause,
        error: impl std::fmt::Display,
    ) {
        let failure =
            RuntimeOperationFailure::new(RuntimeOperation::SnapshotCapture, scope, cause, error);
        tracing::warn!(cause = ?failure.cause, error = %failure.error, "snapshot capture failed");
        if let Some(store) = self.reporter() {
            tokio::spawn(async move {
                if let Err(error) = store.persist(Signal::RuntimeOperationFailed(failure)).await {
                    tracing::error!(%error, "snapshot capture failure could not be persisted");
                }
            });
        }
    }

    /// Called with the snapshot disk lock held. Retain one durable report per
    /// failure key until it is appended to the independent signal outbox.
    fn record_terminal_failure(
        &self,
        config: &Config,
        path: &Path,
        entry: &Entry,
        operation: RuntimeOperation,
        cause: RuntimeFailureCause,
        error: impl std::fmt::Display,
    ) -> io::Result<()> {
        let stage = match operation {
            RuntimeOperation::SnapshotCapture => "capture",
            RuntimeOperation::SnapshotUpload => "upload",
            _ => unreachable!("not a snapshot operation"),
        };
        let scope = snapshot_scope(&entry.context);
        let mut failure = RuntimeOperationFailure::new(operation, scope, cause, error);
        let job_id = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .and_then(|stem| Uuid::parse_str(stem).ok())
            .ok_or_else(|| io::Error::other("invalid snapshot job identifier"))?;
        failure.failure_id = format!("snapshot:{job_id}:{stage}");

        // This queue belongs to one runtime. Keep the first report for the
        // exact execution, operation and cause, including its failure ID.
        match self.queue_entries_locked(config) {
            Ok(queued) => {
                if let Some((retained_path, retained)) = queued.into_iter().find_map(|(p, e)| {
                    let existing = e.terminal_failure?;
                    (p != path && disposition_key(&existing) == disposition_key(&failure))
                        .then_some((p, existing))
                }) {
                    // Never retire the new job in favor of a report that is
                    // still only in memory after a failed disk write.
                    let merged = self
                        .flush_pending_disposition_locked(config, &retained_path)
                        .and_then(|()| remove_entry(config, path, entry));
                    match merged {
                        Ok(()) => {
                            self.pending_dispositions.lock().unwrap().remove(path);
                            self.retries.lock().unwrap().remove(path);
                            self.report_notify.notify_one();
                            return Ok(());
                        }
                        Err(error) => {
                            tracing::warn!(%error, "could not coalesce snapshot disposition on disk");
                            if !path.exists() {
                                self.retries.lock().unwrap().remove(path);
                                self.report_notify.notify_one();
                                return Ok(());
                            }
                            // Retain the same id on the fallback path so
                            // publication still describes one episode.
                            failure = retained;
                        }
                    }
                }
            }
            Err(error) => tracing::warn!(%error, "could not scan retained snapshot dispositions"),
        }

        let mut terminal = entry.clone();
        terminal.created_at = chrono::Utc::now().timestamp();
        terminal.terminal_failure = Some(failure);
        if let Err(error) = persist_disposition(config, path, &terminal) {
            tracing::warn!(%error, "snapshot terminal disposition write will retry");
            self.pending_dispositions
                .lock()
                .unwrap()
                .insert(path.to_owned(), terminal);
        }
        self.retries.lock().unwrap().remove(path);
        self.report_notify.notify_one();
        Ok(())
    }

    fn flush_pending_disposition_locked(&self, config: &Config, path: &Path) -> io::Result<()> {
        let mut pending = self.pending_dispositions.lock().unwrap();
        if let Some(disposition) = pending.get(path) {
            persist_disposition(config, path, disposition)?;
            pending.remove(path);
        }
        Ok(())
    }

    async fn report_queued_failure(
        &self,
        config: &Config,
        path: &Path,
        entry: &Entry,
    ) -> io::Result<bool> {
        let Some(failure) = entry.terminal_failure.as_ref() else {
            return Ok(false);
        };
        let Some(store) = self.reporter() else {
            return Ok(false);
        };
        failure.validate().map_err(io::Error::other)?;
        {
            let _disk = self.disk.lock().unwrap();
            if !path.exists() {
                return Ok(true);
            }
            self.flush_pending_disposition_locked(config, path)?;
        }
        // Leave the disposition on disk when capacity is unavailable. The
        // signal writer is independent of both the snapshot disk and uploader.
        if store
            .persist_if_capacity(Signal::RuntimeOperationFailed(failure.clone()))
            .await?
            .is_none()
        {
            return Ok(false);
        }
        let _disk = self.disk.lock().unwrap();
        remove_entry(config, path, entry)?;
        self.retries.lock().unwrap().remove(path);
        tracing::warn!(operation = ?failure.operation, error = %failure.error, "snapshot job ended permanently");
        Ok(true)
    }

    pub fn start(self: &Arc<Self>) {
        if self.config().is_none() || self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        for _ in 0..BUILD_SLOTS {
            tokio::spawn(self.clone().run_builds());
        }
        let this = self.clone();
        tokio::spawn(async move {
            this.run().await;
        });
        let reporter = self.clone();
        tokio::spawn(async move {
            reporter.run_reports().await;
        });
        tokio::spawn(self.clone().run_reconcile());
    }
    pub fn pause_uploads(&self) {
        self.stopped.store(true, Ordering::Release);
        self.notify.notify_waiters();
        self.report_notify.notify_one();
    }
    pub fn register(
        &self,
        agent_id: &str,
        generation: Option<u64>,
        incarnation: Option<Uuid>,
        worktree: Option<&Path>,
        branch: Option<&str>,
        base: Option<&str>,
    ) -> Option<Context> {
        let config = self.config()?;
        let (generation, incarnation, worktree, branch) =
            (generation?, incarnation?, worktree?, branch?);
        let repo = git2::Repository::open(worktree).ok()?;
        let metadata = fs::symlink_metadata(worktree).ok()?;
        let ctx = Context {
            agent_id: agent_id.into(),
            execution_generation: generation,
            spawn_incarnation_id: incarnation,
            worktree: worktree.to_owned(),
            repository: repo.commondir().canonicalize().ok()?,
            branch: branch.into(),
            base_ref: base.map(str::to_owned),
            device: metadata.dev(),
            inode: metadata.ino(),
        };
        let key = ctx.key();
        let _disk = self.disk.lock().unwrap();
        // Every other retained context of this workspace is superseded,
        // including one whose earlier retirement failed, unless it already
        // supersedes this one: supersession never forms a cycle.
        let supersedes = self
            .contexts
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, r)| {
                **k != key
                    && r.record.context.agent_id == ctx.agent_id
                    && r.record.context.worktree == ctx.worktree
                    && !r.record.supersedes.contains(&key)
            })
            .map(|(k, _)| k.clone())
            .collect();
        let record = ContextRecord {
            context: ctx.clone(),
            supersedes,
        };
        if let Err(e) = atomic(
            &config.root.join("contexts").join(format!("{key}.json")),
            &serde_json::to_vec(&record).ok()?,
        ) {
            tracing::warn!(%e,"snapshot context persistence failed");
            return None;
        }
        self.contexts
            .lock()
            .unwrap()
            .entry(key)
            .and_modify(|r| r.record = record.clone())
            .or_insert(Retained {
                record,
                state: ChangeState::default(),
            });
        self.reconcile_locked(&config.root);
        Some(ctx)
    }
    /// Retire every stale context: one another retained record supersedes,
    /// one whose worktree is gone or was replaced, or one at a lower
    /// generation than a surviving context of the same agent and worktree.
    /// A context that fails to retire stays retained for the next pass.
    pub(crate) fn reconcile(&self) {
        let Some(config) = self.config() else {
            return;
        };
        let _disk = self.disk.lock().unwrap();
        self.reconcile_locked(&config.root);
    }
    fn reconcile_locked(&self, root: &Path) {
        let records: Vec<_> = self
            .contexts
            .lock()
            .unwrap()
            .iter()
            .map(|(k, r)| (k.clone(), r.record.clone()))
            .collect();
        for key in stale_keys(&records) {
            if let Err(error) = self.retire_locked(root, &key) {
                tracing::warn!(%error, "snapshot context retirement will retry");
            }
        }
    }
    /// The context file goes first. Its counter, hash marks and entry go only
    /// once that removal is durable, so a context that can still be loaded
    /// never loses its sequence. Called with the disk lock held.
    fn retire_locked(&self, root: &Path, key: &str) -> io::Result<()> {
        let contexts = root.join("contexts");
        self.injected_retire_fault(key, RetireStep::Unlink)?;
        match fs::remove_file(contexts.join(format!("{key}.json"))) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        // Also after NotFound: an earlier attempt may have unlinked the file
        // and failed to sync, so the removal is not yet durable.
        self.injected_retire_fault(key, RetireStep::Sync)?;
        sync_dir(&contexts)?;
        let marks = std::iter::once(root.join("seq").join(key))
            .chain(LIVE_SCOPES.iter().map(|scope| hash_mark(root, key, scope)));
        for mark in marks {
            if let Err(error) = fs::remove_file(mark) {
                if error.kind() != io::ErrorKind::NotFound {
                    // Startup removes marks of keys it does not retain.
                    tracing::warn!(%error, "could not remove retired snapshot mark");
                }
            }
        }
        self.contexts.lock().unwrap().remove(key);
        Ok(())
    }
    #[cfg(test)]
    fn injected_retire_fault(&self, key: &str, step: RetireStep) -> io::Result<()> {
        let mut fault = self.retire_fault.lock().unwrap();
        if fault.as_ref().is_some_and(|(k, s)| k == key && *s == step) {
            *fault = None;
            return Err(io::Error::other("injected context retirement failure"));
        }
        Ok(())
    }
    #[cfg(not(test))]
    fn injected_retire_fault(&self, _key: &str, _step: RetireStep) -> io::Result<()> {
        Ok(())
    }
    fn is_retained(&self, ctx: &Context) -> bool {
        self.contexts.lock().unwrap().contains_key(&ctx.key())
    }
    fn retained_contexts(&self, select: impl Fn(&Context) -> bool) -> Vec<Context> {
        self.contexts
            .lock()
            .unwrap()
            .values()
            .map(|r| &r.record.context)
            .filter(|c| select(c))
            .cloned()
            .collect()
    }
    /// Metadata-only trigger; periodic builds never block a supervisor on HTTP.
    /// A retired context observes nothing.
    pub fn observe(&self, ctx: &Context) -> io::Result<()> {
        if !self.is_retained(ctx) {
            return Ok(());
        }
        let key = builder::change_key(ctx)?;
        {
            let contexts = self.contexts.lock().unwrap();
            let Some(retained) = contexts.get(&ctx.key()) else {
                return Ok(());
            };
            let state = &retained.state;
            if state.key.as_ref() == Some(&key) {
                return Ok(());
            }
            if state
                .last_build
                .is_some_and(|t| t.elapsed() < Duration::from_secs(10))
            {
                return Ok(());
            }
        }
        self.enqueue_job(ctx, "uncommitted", None)?;
        if ctx.base_ref.is_some() {
            self.enqueue_job(ctx, "task", None)?;
        }
        if let Some(retained) = self.contexts.lock().unwrap().get_mut(&ctx.key()) {
            retained.state.key = Some(key);
            retained.state.last_build = Some(Instant::now());
        }
        Ok(())
    }
    /// Called before the commit monitor advances its cursor or emits a signal.
    pub fn commit(&self, ctx: &Context, sha: &str) -> io::Result<()> {
        self.enqueue_job(ctx, "commit", Some(sha))
    }
    /// The commit shas queued for `ctx`, in no particular order.
    #[cfg(test)]
    pub(crate) fn queued_commit_shas(&self, ctx: &Context) -> Vec<String> {
        let Some(config) = self.config() else {
            return Vec::new();
        };
        entries(&config)
            .unwrap()
            .into_iter()
            .filter(|(_, e)| e.scope == "commit" && e.context.key() == ctx.key())
            .filter_map(|(_, e)| e.commit_sha)
            .collect()
    }
    fn enqueue_job(&self, ctx: &Context, scope: &str, sha: Option<&str>) -> io::Result<()> {
        let Some(config) = self.config() else {
            return Ok(());
        };
        let _disk = self.disk.lock().unwrap();
        // A stale producer may outlive its context; a retired key never
        // allocates another sequence.
        if !self.is_retained(ctx) {
            return Ok(());
        }
        let entry = Entry {
            context: ctx.clone(),
            seq: next_seq(&config, ctx)?,
            scope: scope.into(),
            commit_sha: sha.map(str::to_owned),
            created_at: chrono::Utc::now().timestamp(),
            archive: None,
            content_hash: None,
            terminal_failure: None,
        };
        // Deduplicate immutable pending jobs before replacing their durable representation.
        if sha.is_some()
            && entries(&config)?
                .iter()
                .any(|(_, e)| e.context.key() == ctx.key() && e.commit_sha.as_deref() == sha)
        {
            return Ok(());
        }
        let path = config
            .root
            .join("queue")
            .join(format!("{}.json", Uuid::new_v4()));
        atomic(&path, &serde_json::to_vec(&entry)?)?;
        self.prune_locked(&config)?;
        self.notify.notify_one();
        Ok(())
    }
    fn queue_entries_locked(&self, config: &Config) -> io::Result<Vec<(PathBuf, Entry)>> {
        let mut entries = entries(config)?;
        let pending = self.pending_dispositions.lock().unwrap();
        for (path, entry) in &mut entries {
            if let Some(disposition) = pending.get(path) {
                *entry = disposition.clone();
            }
        }
        Ok(entries)
    }
    fn prune_locked(&self, config: &Config) -> io::Result<()> {
        let mut all = self.queue_entries_locked(config)?;
        // Application-owned failure reports are not supersedable captures.
        all.retain(|(_, entry)| entry.terminal_failure.is_none());
        all.sort_by_key(|(_, e)| (e.scope == "commit", e.created_at, e.seq));
        let now = chrono::Utc::now().timestamp();
        let mut latest = HashMap::new();
        for (_, e) in &all {
            if e.scope != "commit" {
                let k = (e.context.key(), e.scope.clone(), e.archive.is_some());
                latest
                    .entry(k)
                    .and_modify(|v: &mut u64| *v = (*v).max(e.seq))
                    .or_insert(e.seq);
            }
        }
        let mut kept = Vec::new();
        for (path, e) in all {
            if now - e.created_at > 7 * 86400
                || (e.scope != "commit"
                    && e.archive.is_none()
                    && latest
                        .get(&(e.context.key(), e.scope.clone(), true))
                        .is_some_and(|seq| *seq > e.seq))
                || (e.scope != "commit"
                    && latest[&(e.context.key(), e.scope.clone(), e.archive.is_some())] > e.seq)
            {
                if now - e.created_at > 7 * 86400 {
                    clear_hash_if_current(config, &e);
                }
                remove_entry(config, &path, &e)?;
                self.retries.lock().unwrap().remove(&path);
            } else {
                kept.push((path, e));
            }
        }
        let mut total = 0u64;
        for (_, e) in &kept {
            if let Some(name) = &e.archive {
                total = total.saturating_add(
                    fs::metadata(config.root.join("queue").join(name))
                        .map(|m| m.len())
                        .unwrap_or(0),
                );
            }
        }
        while kept.len() > 10_000 || total > config.cap.load(Ordering::Acquire).saturating_mul(4) {
            let (path, e) = kept.remove(0);
            if let Some(name) = &e.archive {
                total = total.saturating_sub(
                    fs::metadata(config.root.join("queue").join(name))
                        .map(|m| m.len())
                        .unwrap_or(0),
                );
            }
            tracing::warn!(scope=%e.scope,"evicting snapshot from bounded queue");
            clear_hash_if_current(config, &e);
            remove_entry(config, &path, &e)?;
            self.retries.lock().unwrap().remove(&path);
        }
        Ok(())
    }
    #[cfg(test)]
    pub(crate) fn hold_next_build_for_test(&self) -> crate::blocking::ReleaseGateOnDrop {
        let gate = Arc::new(crate::blocking::DelayGate::default());
        *self.next_build_probe.lock().unwrap() =
            Some((gate.clone(), tracing::dispatcher::get_default(Clone::clone)));
        crate::blocking::ReleaseGateOnDrop(gate)
    }

    async fn build_entry(self: &Arc<Self>, path: PathBuf, entry: Entry) -> io::Result<()> {
        let permit = self.builds.acquire(&entry.context.agent_id).await;
        self.build_claimed(path, entry, permit).await
    }

    async fn build_claimed(
        self: &Arc<Self>,
        path: PathBuf,
        entry: Entry,
        permit: BuildPermit,
    ) -> io::Result<()> {
        let this = self.clone();
        let submitted = Instant::now();
        crate::blocking::run_blocking(move || {
            let _permit = permit;
            this.build_on_worker(&path, &entry, submitted)
        })
        .await
        .map_err(|error| {
            tracing::error!(%error, "snapshot builder failed to join");
            io::Error::other("snapshot builder panicked")
        })?
    }

    fn build_on_worker(&self, path: &Path, entry: &Entry, submitted: Instant) -> io::Result<()> {
        #[cfg(test)]
        let _logs = {
            let probe = self.next_build_probe.lock().unwrap().take();
            probe.map(|(gate, dispatch)| {
                gate.wait();
                tracing::dispatcher::set_default(&dispatch)
            })
        };
        let result = self.build_locked(path, entry);
        if result.is_err() {
            // Publish retry eligibility before another worker can claim
            // the agent. A UUID sidecar may already be gone or ready.
            let _disk = self.disk.lock().unwrap();
            if pending(path).is_some()
                && !self.pending_dispositions.lock().unwrap().contains_key(path)
            {
                self.backoff(path);
            }
        }
        // The final caller may time out while this job is still running.
        let elapsed = submitted.elapsed();
        if result.is_err() || elapsed >= crate::timing::SLOW_OP {
            let error = result.as_ref().err();
            tracing::warn!(
                agent_id = %entry.context.agent_id,
                generation = entry.context.execution_generation,
                incarnation = %entry.context.spawn_incarnation_id,
                scope = %entry.scope,
                seq = entry.seq,
                elapsed_ms = crate::timing::ms(elapsed),
                error = error.map(tracing::field::display),
                "{}",
                if error.is_some() { "snapshot build deferred" } else { "snapshot build slow" },
            );
        }
        result
    }

    fn build_locked(&self, path: &Path, entry: &Entry) -> io::Result<()> {
        let Some(config) = self.config() else {
            return Ok(());
        };
        // The caller's Entry may predate the build gate: another builder can have
        // published or removed this job meanwhile. The durable job is authoritative.
        if !self.ready(path)
            || pending(path).is_none()
            || self.pending_dispositions.lock().unwrap().contains_key(path)
        {
            return Ok(());
        }
        let cap = config.cap.load(Ordering::Acquire);
        let (zip, manifest) = match builder::build(
            &entry.context,
            &entry.scope,
            entry.commit_sha.as_deref(),
            cap,
            &config.root.join("build"),
        ) {
            Ok(built) => built,
            Err(error) if entry.context.source_gone(&entry.scope) => {
                let _disk = self.disk.lock().unwrap();
                if pending(path).is_none() {
                    return Ok(());
                }
                self.record_terminal_failure(
                    &config,
                    path,
                    entry,
                    RuntimeOperation::SnapshotCapture,
                    RuntimeFailureCause::DiskIo,
                    format!("snapshot {} source is gone: {error}", entry.scope),
                )?;
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        let _disk = self.disk.lock().unwrap();
        if pending(path).is_none() {
            let _ = fs::remove_file(zip);
            if path.exists() {
                // Another builder already published this job.
                return Ok(());
            }
            return Err(io::Error::other("snapshot job superseded during build"));
        }
        let state_path = hash_mark(&config.root, &entry.context.key(), &entry.scope);
        if entry.scope != "commit"
            && fs::read_to_string(&state_path).ok().as_deref() == Some(&manifest.content_hash)
        {
            fs::remove_file(zip)?;
            fs::remove_file(path)?;
            sync_dir(path.parent().unwrap())?;
            return Ok(());
        }
        let name = format!("{}.zip", Uuid::new_v4());
        fs::rename(&zip, config.root.join("queue").join(&name))?;
        sync_dir(&config.root.join("queue"))?;
        let mut complete = entry.clone();
        complete.archive = Some(name);
        complete.content_hash = Some(manifest.content_hash.clone());
        atomic(path, &serde_json::to_vec(&complete)?)?;
        if entry.scope != "commit" && self.is_retained(&entry.context) {
            atomic(&state_path, manifest.content_hash.as_bytes())?;
        }
        self.prune_locked(&config)?;
        Ok(())
    }
    /// Checkout replacement may displace a registration at another agent's
    /// path, but only in the same physical Git store. The caller retains the
    /// store lock for the replacement.
    pub async fn capture_replaced_checkout(
        self: &Arc<Self>,
        target: &Path,
        stores: &crate::repo::RepoStore,
        store: &crate::repo::ResolvedRepo,
        branch: Option<&str>,
    ) {
        let repository = store.layout().bare_path();
        let contexts = self.retained_contexts(|ctx| {
            ctx.repository == repository
                && (ctx.worktree == target || branch == Some(ctx.branch.as_str()))
        });
        for ctx in contexts {
            let stores = stores.clone();
            let store = store.clone();
            let context = ctx.clone();
            let verified = crate::blocking::run_short_blocking(move || {
                stores
                    .open_workspace(&store, &context.worktree)
                    .is_ok_and(|workspace| {
                        workspace
                            .identity()
                            .is_ok_and(|(dev, ino)| dev == context.device && ino == context.inode)
                    })
            })
            .await
            .unwrap_or(false);
            if verified {
                self.capture_final_snapshot(
                    &ctx.agent_id,
                    Some(ctx.execution_generation),
                    Some(ctx.spawn_incarnation_id),
                    Some(&ctx.worktree),
                )
                .await;
            }
        }
    }
    pub(crate) async fn capture_for_agent_removal(
        self: &Arc<Self>,
        agent: &AgentId,
        paths: Vec<PathBuf>,
        stopped: std::collections::HashSet<PathBuf>,
        executor: &crate::blocking::BlockingExecutor,
        deadline: tokio::time::Instant,
    ) -> io::Result<Option<OwnedMutexGuard<()>>> {
        let Some(config) = self.config() else {
            return Ok(None);
        };
        let permit = tokio::time::timeout_at(deadline, self.builds.acquire_agent(&agent.0))
            .await
            .map_err(|_| io::ErrorKind::TimedOut)?;
        let this = self.clone();
        let agent = agent.clone();
        executor
            .run(move || {
                let check = || {
                    if tokio::time::Instant::now() >= deadline {
                        return Err(io::Error::from(io::ErrorKind::TimedOut));
                    }
                    Ok(())
                };
                check()?;
                let queued = entries(&config).unwrap_or_else(|error| {
                    tracing::warn!(agent_id = %agent, path = %config.root.display(), %error, "could not read queued snapshots for removal");
                    this.report_capture_failure(
                        RuntimeFailureScope::Runtime {}, RuntimeFailureCause::DiskIo, error,
                    );
                    Vec::new()
                });
                let mut pending_scopes = std::collections::HashSet::new();
                for (file, entry) in queued {
                    if entry.context.agent_id != agent.0
                        || !paths.contains(&entry.context.worktree)
                        || entry.archive.is_some()
                        || entry.terminal_failure.is_some()
                    {
                        continue;
                    }
                    check()?;
                    pending_scopes.insert((entry.context.key(), entry.scope.clone()));
                    let _ = this.build_on_worker(&file, &entry, Instant::now());
                }
                for path in paths {
                    if stopped.contains(&path) {
                        continue;
                    }
                    check()?;
                    let contexts = this
                        .retained_contexts(|ctx| ctx.agent_id == agent.0 && ctx.worktree == path);
                    if contexts.is_empty() && path.join(".git").exists() && !head_detached(&path) {
                        let key = format!("path:{}", path.display());
                        if this.missing_final_contexts.lock().unwrap().insert(key) {
                            this.report_capture_failure(
                                RuntimeFailureScope::Runtime {},
                                RuntimeFailureCause::Unknown,
                                "final snapshot has no retained identity",
                            );
                        }
                    }
                    for ctx in contexts {
                        if this
                            .contexts
                            .lock()
                            .unwrap()
                            .get(&ctx.key())
                            .is_none_or(|record| record.state.final_captured)
                        {
                            continue;
                        }
                        let mut settled = true;
                        let mut jobs = Vec::new();
                        for &scope in final_scopes(&ctx) {
                            check()?;
                            if pending_scopes.contains(&(ctx.key(), scope.to_owned())) {
                                continue;
                            }
                            match this.enqueue_final_scope(&config, &ctx, scope) {
                                Ok(Some(job)) => jobs.push(job),
                                Ok(None) => (),
                                Err(error) => {
                                    this.report_final_capture_once(
                                        &ctx,
                                        RuntimeFailureCause::DiskIo,
                                        error,
                                    );
                                    settled = false;
                                }
                            }
                        }
                        if settled {
                            if let Some(record) = this.contexts.lock().unwrap().get_mut(&ctx.key())
                            {
                                record.state.final_captured = true;
                            }
                        }
                        for (file, entry) in jobs {
                            check()?;
                            let _ = this.build_on_worker(&file, &entry, Instant::now());
                        }
                    }
                }
                check()?;
                Ok(Some(permit))
            })
            .await
            .map_err(io::Error::other)?
    }

    fn enqueue_final_scope(
        &self,
        config: &Config,
        ctx: &Context,
        scope: &str,
    ) -> io::Result<Option<(PathBuf, Entry)>> {
        let _disk = self.disk.lock().unwrap();
        if !self.is_retained(ctx) {
            return Ok(None);
        }
        let entry = Entry {
            context: ctx.clone(),
            seq: next_seq(config, ctx)?,
            scope: scope.into(),
            commit_sha: None,
            created_at: chrono::Utc::now().timestamp(),
            archive: None,
            content_hash: None,
            terminal_failure: None,
        };
        let path = config
            .root
            .join("queue")
            .join(format!("{}.json", Uuid::new_v4()));
        atomic(&path, &serde_json::to_vec(&entry).unwrap())?;
        self.notify.notify_one();
        Ok(Some((path, entry)))
    }

    /// Unqualified removal still uses retained identities, never a fabricated incarnation.
    pub async fn capture_final_path(self: &Arc<Self>, path: &Path) {
        let identities = self.retained_contexts(|ctx| ctx.worktree == path);
        if identities.is_empty() && self.config().is_some() && path.join(".git").exists() {
            let key = format!("path:{}", path.display());
            if !self.missing_final_contexts.lock().unwrap().insert(key) {
                return;
            }
            self.report_capture_failure(
                RuntimeFailureScope::Runtime {},
                RuntimeFailureCause::Unknown,
                "final snapshot has no retained identity",
            );
        }
        for ctx in identities {
            self.capture_final_snapshot(
                &ctx.agent_id,
                Some(ctx.execution_generation),
                Some(ctx.spawn_incarnation_id),
                Some(path),
            )
            .await;
        }
    }
    /// One helper for supervisor exit, retained cleanup and explicit destructive commands.
    pub async fn capture_final_snapshot(
        self: &Arc<Self>,
        agent_id: &str,
        generation: Option<u64>,
        incarnation: Option<Uuid>,
        path: Option<&Path>,
    ) {
        let contexts = self.retained_contexts(|c| {
            c.agent_id == agent_id
                && generation.is_none_or(|g| c.execution_generation == g)
                && incarnation.is_none_or(|i| c.spawn_incarnation_id == i)
                && path.is_none_or(|p| c.worktree == p)
        });
        self.capture_selected(agent_id, generation, incarnation, path, contexts)
            .await;
    }
    /// Final capture for owner-bearing `RemoveWorktree` and for `CleanWorktree`.
    ///
    /// Agent and path establish that a context is retained; validator recycle
    /// advances the row's generation without a new launch, so the command's
    /// generation and incarnation can name an execution newer than the retained
    /// one. Upload admission accepts only the row's generation and incarnation,
    /// so only retained contexts at the command's generation and, when named,
    /// its incarnation are captured. Several contexts remain only for an older
    /// store's same-generation candidates or a failed retirement; superseded
    /// incarnations would only be refused.
    pub async fn capture_final_owner_snapshot(
        self: &Arc<Self>,
        agent_id: &str,
        generation: u64,
        incarnation: Option<Uuid>,
        path: &Path,
    ) {
        let retained = self.retained_contexts(|c| c.agent_id == agent_id && c.worktree == path);
        let none_retained = retained.is_empty();
        let current: Vec<_> = retained
            .into_iter()
            .filter(|c| {
                c.execution_generation == generation
                    && incarnation.is_none_or(|i| c.spawn_incarnation_id == i)
            })
            .collect();
        if none_retained || !current.is_empty() {
            self.capture_selected(agent_id, Some(generation), incarnation, Some(path), current)
                .await;
        }
    }
    /// Queued capture count and whether any missing-context report was raised.
    #[cfg(test)]
    pub(crate) fn final_capture_probe(&self) -> (usize, bool) {
        let queued = self
            .config()
            .map_or(0, |config| entries(&config).unwrap().len());
        (
            queued,
            !self.missing_final_contexts.lock().unwrap().is_empty(),
        )
    }
    /// An empty selection at a Git worktree is reported as a missing context
    /// only while its HEAD is attached. A Detached adviser never registers a
    /// context (no branch), so its stop and cleanup select nothing. A Branch
    /// validator reviewing a detached commit with no selected context is
    /// silenced by the same rule.
    async fn capture_selected(
        self: &Arc<Self>,
        agent_id: &str,
        generation: Option<u64>,
        incarnation: Option<Uuid>,
        path: Option<&Path>,
        contexts: Vec<Context>,
    ) {
        if contexts.is_empty() {
            if let Some(path) =
                path.filter(|path| path.join(".git").exists() && !head_detached(path))
            {
                let key = format!("agent:{agent_id}:{generation:?}:{incarnation:?}:{path:?}");
                if self.config().is_none()
                    || !self.missing_final_contexts.lock().unwrap().insert(key)
                {
                    return;
                }
                self.report_capture_failure(
                    RuntimeFailureScope::execution(
                        &AgentId::new(agent_id),
                        generation,
                        incarnation,
                    )
                    .unwrap_or(RuntimeFailureScope::Runtime {}),
                    RuntimeFailureCause::Unknown,
                    "final snapshot has no retained context",
                );
            }
            return;
        }
        let mut pending_context = None;
        let mut unqueued = Vec::new();
        let future = async {
            for ctx in contexts {
                // A context retired since selection is never captured.
                let captured = self
                    .contexts
                    .lock()
                    .unwrap()
                    .get(&ctx.key())
                    .map(|r| r.state.final_captured);
                if captured != Some(false) {
                    continue;
                }
                let Some(config) = self.config() else {
                    return;
                };
                let mut success = true;
                let scopes = final_scopes(&ctx);
                let mut retired = false;
                for (i, &scope) in scopes.iter().enumerate() {
                    let (path, entry) = match self.enqueue_final_scope(&config, &ctx, scope) {
                        Ok(Some(entry)) => entry,
                        Ok(None) => {
                            retired = true;
                            break;
                        }
                        Err(error) => {
                            unqueued.push((
                                ctx.clone(),
                                format!("final snapshot could not be enqueued: {error}"),
                            ));
                            success = false;
                            continue;
                        }
                    };
                    // Only a capture that did not make it to the durable queue
                    // can be lost when the caller's budget expires.
                    pending_context = (i + 1 < scopes.len()).then(|| ctx.clone());
                    let _ = self.build_entry(path, entry).await;
                }
                if success && !retired {
                    if let Some(r) = self.contexts.lock().unwrap().get_mut(&ctx.key()) {
                        r.state.final_captured = true;
                    }
                }
                pending_context = None;
                self.notify.notify_one();
            }
        };
        if tokio::time::timeout(FINAL_SNAPSHOT_CAPTURE_BUDGET, future)
            .await
            .is_err()
        {
            if let Some(ctx) = pending_context {
                self.report_final_capture_once(
                    &ctx,
                    RuntimeFailureCause::Timeout,
                    "final snapshot capture budget expired",
                );
            }
        }
        for (ctx, error) in unqueued {
            self.report_final_capture_once(&ctx, RuntimeFailureCause::DiskIo, error);
        }
    }

    fn report_final_capture_once(
        &self,
        ctx: &Context,
        cause: RuntimeFailureCause,
        error: impl std::fmt::Display,
    ) {
        if let Some(r) = self.contexts.lock().unwrap().get_mut(&ctx.key()) {
            if r.state.final_failure_reported {
                return;
            }
            r.state.final_failure_reported = true;
        }
        self.report_capture_failure(snapshot_scope(ctx), cause, error);
    }
    fn ready(&self, path: &Path) -> bool {
        self.retries
            .lock()
            .unwrap()
            .get(path)
            .is_none_or(|(_, next)| Instant::now() >= *next)
    }
    fn backoff(&self, path: &Path) {
        let mut retries = self.retries.lock().unwrap();
        if !path.exists() {
            retries.remove(path);
            return;
        }
        let attempt = retries
            .get(path)
            .map(|(n, _)| n.saturating_add(1))
            .unwrap_or(0);
        let seconds = 5u64.saturating_mul(1u64 << attempt.min(6)).min(300);
        retries.insert(
            path.to_owned(),
            (attempt, Instant::now() + Duration::from_secs(seconds)),
        );
    }
    /// Retires contexts whose worktree any path deleted. Its own timer and the
    /// short executor keep a long build from delaying it.
    async fn run_reconcile(self: Arc<Self>) {
        loop {
            tokio::time::sleep(CONTEXT_RECONCILE_INTERVAL).await;
            if self.stopped.load(Ordering::Acquire) || self.config().is_none() {
                return;
            }
            let this = self.clone();
            if let Err(error) = crate::blocking::run_short_blocking(move || this.reconcile()).await
            {
                tracing::warn!(%error, "snapshot context reconcile failed");
            }
        }
    }
    fn claim_build(
        &self,
        config: &Config,
        slot: OwnedSemaphorePermit,
    ) -> Option<(PathBuf, Entry, BuildPermit)> {
        let _disk = self.disk.lock().unwrap();
        let _ = self.prune_locked(config);
        let list = self.queue_entries_locked(config).unwrap_or_default();
        self.builds.claim(
            slot,
            list.into_iter().filter(|(path, e)| {
                e.terminal_failure.is_none() && e.archive.is_none() && self.ready(path)
            }),
        )
    }

    async fn run_builds(self: Arc<Self>) {
        while !self.stopped.load(Ordering::Acquire) {
            let Some(config) = self.config() else {
                return;
            };
            let slot = self.builds.slot().await;
            if self.stopped.load(Ordering::Acquire) {
                return;
            }
            if let Some((path, entry, permit)) = self.claim_build(&config, slot) {
                let _ = self.build_claimed(path, entry, permit).await;
                self.notify.notify_waiters();
                continue;
            }
            tokio::select! {_=self.notify.notified()=>{},_=tokio::time::sleep(Duration::from_secs(1))=>{}}
        }
    }
    async fn run_reports(&self) {
        loop {
            if self.stopped.load(Ordering::Acquire) {
                return;
            }
            let Some(config) = self.config() else {
                return;
            };
            let mut has_dispositions = false;
            if self.reporter().is_some() {
                let ready = {
                    let _disk = self.disk.lock().unwrap();
                    match self.queue_entries_locked(&config) {
                        Ok(entries) => entries
                            .into_iter()
                            .filter(|(_, entry)| entry.terminal_failure.is_some())
                            .find(|(path, _)| {
                                has_dispositions = true;
                                self.ready(path)
                            }),
                        Err(_) => {
                            has_dispositions = true;
                            None
                        }
                    }
                };
                if let Some((path, entry)) = ready {
                    match self.report_queued_failure(&config, &path, &entry).await {
                        Ok(true) => continue,
                        Ok(false) => {}
                        Err(error) => {
                            tracing::warn!(%error, "snapshot failure report will retry");
                            self.backoff(&path);
                        }
                    }
                }
            }
            tokio::select! {
                _ = self.report_notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(1)), if has_dispositions => {}
            }
        }
    }
    async fn run(self: Arc<Self>) {
        let client = match reqwest::Client::builder()
            .connect_timeout(crate::http_timeouts::HTTP_CONNECT_TIMEOUT)
            .read_timeout(crate::http_timeouts::HTTP_READ_TIMEOUT)
            .timeout(SNAPSHOT_HTTP_TIMEOUT)
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!(%e,"snapshot HTTP client unavailable");
                return;
            }
        };
        loop {
            if self.stopped.load(Ordering::Acquire) {
                return;
            }
            let Some(config) = self.config() else {
                return;
            };
            let list = {
                let _disk = self.disk.lock().unwrap();
                let _ = self.prune_locked(&config);
                self.queue_entries_locked(&config).unwrap_or_default()
            };
            let uploads = list
                .into_iter()
                .filter(|(path, e)| {
                    e.terminal_failure.is_none() && e.archive.is_some() && self.ready(path)
                })
                .take(2)
                .map(|(path, e)| {
                    let client = client.clone();
                    let config = config.clone();
                    let this = self.clone();
                    async move {
                        this.upload(&client, &config, path, e).await;
                    }
                });
            futures_util::future::join_all(uploads).await;
            tokio::select! {_=self.notify.notified()=>{},_=tokio::time::sleep(Duration::from_secs(5))=>{}}
        }
    }
    async fn upload(&self, client: &reqwest::Client, config: &Config, path: PathBuf, e: Entry) {
        let archive = config
            .root
            .join("queue")
            .join(e.archive.as_deref().unwrap());
        let result = async {
            let file = tokio::fs::File::open(&archive).await?;
            let size = file.metadata().await?.len();
            let response = client
                .post(config.url.clone())
                .bearer_auth(config.key.as_str())
                .header("X-Unc-Runtime-Id", &config.runtime_id)
                .header("X-Unc-Agent-Id", &e.context.agent_id)
                .header("X-Unc-Execution-Generation", e.context.execution_generation)
                .header(
                    "X-Unc-Spawn-Incarnation-Id",
                    e.context.spawn_incarnation_id.to_string(),
                )
                .header("X-Unc-Snapshot-Seq", e.seq)
                .header("Content-Type", "application/zip")
                .header("Content-Length", size)
                .body(reqwest::Body::wrap_stream(
                    tokio_util::io::ReaderStream::new(file),
                ))
                .send()
                .await
                .map_err(io::Error::other)?;
            Ok::<_, io::Error>(response.status())
        }
        .await;
        match result {
            Ok(status) if status.is_success() => {
                let _disk = self.disk.lock().unwrap();
                let _ = remove_entry(config, &path, &e);
                self.retries.lock().unwrap().remove(&path);
            }
            // HTTP 409 rejects the upload's owner: the execution is no longer the
            // agent's current one, or the runtime was deleted. The job retires
            // with one WARN and no outbox report.
            Ok(status) if status == reqwest::StatusCode::CONFLICT => {
                tracing::warn!(
                    scope = %e.scope,
                    agent_id = %e.context.agent_id,
                    generation = e.context.execution_generation,
                    incarnation = %e.context.spawn_incarnation_id,
                    %status,
                    "snapshot upload refused: owner is no longer admitted"
                );
                let _disk = self.disk.lock().unwrap();
                if !path.exists() {
                    return;
                }
                match remove_entry(config, &path, &e) {
                    Ok(()) => {
                        clear_hash_if_current(config, &e);
                        self.retries.lock().unwrap().remove(&path);
                    }
                    Err(error) => {
                        tracing::warn!(%error, "could not retire refused snapshot upload");
                        self.backoff(&path);
                    }
                }
            }
            Ok(status) if matches!(status.as_u16(), 400 | 401 | 403 | 404 | 413 | 422) => {
                let _disk = self.disk.lock().unwrap();
                // The bounded queue may have discarded this capture during
                // transfer. Never resurrect a superseded job.
                if !path.exists() {
                    return;
                }
                if let Err(error) = self.record_terminal_failure(
                    config,
                    &path,
                    &e,
                    RuntimeOperation::SnapshotUpload,
                    snapshot_upload_failure_cause(status),
                    format!(
                        "snapshot {} upload permanently rejected: HTTP {status}",
                        e.scope
                    ),
                ) {
                    tracing::error!(%error, "could not record snapshot upload disposition");
                    self.backoff(&path);
                } else {
                    clear_hash_if_current(config, &e);
                }
            }
            Ok(status) => {
                self.backoff(&path);
                tracing::warn!(%status,"snapshot upload will retry");
            }
            Err(error) => {
                self.backoff(&path);
                tracing::warn!(%error,"snapshot upload will retry");
            }
        }
    }
}
fn final_scopes(ctx: &Context) -> &'static [&'static str] {
    if ctx.base_ref.is_some() {
        &["uncommitted", "task"]
    } else {
        &["uncommitted"]
    }
}

/// An unreadable repository reads as attached, so it keeps reporting.
fn head_detached(path: &Path) -> bool {
    git2::Repository::open(path)
        .and_then(|repo| repo.head_detached())
        .unwrap_or(false)
}
fn snapshot_scope(ctx: &Context) -> RuntimeFailureScope {
    RuntimeFailureScope::Execution {
        agent_id: AgentId::new(ctx.agent_id.clone()),
        execution_generation: ctx.execution_generation,
        spawn_incarnation_id: ctx.spawn_incarnation_id,
        command_id: None,
    }
}

fn disposition_key(
    failure: &RuntimeOperationFailure,
) -> Option<(&AgentId, u64, Uuid, RuntimeOperation, RuntimeFailureCause)> {
    let RuntimeFailureScope::Execution {
        agent_id,
        execution_generation,
        spawn_incarnation_id,
        ..
    } = &failure.scope
    else {
        return None;
    };
    Some((
        agent_id,
        *execution_generation,
        *spawn_incarnation_id,
        failure.operation,
        failure.cause,
    ))
}

fn snapshot_upload_failure_cause(status: reqwest::StatusCode) -> RuntimeFailureCause {
    match status {
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN => {
            RuntimeFailureCause::RuntimeAuthRejected
        }
        _ => RuntimeFailureCause::Unknown,
    }
}

fn entries(config: &Config) -> io::Result<Vec<(PathBuf, Entry)>> {
    let mut out = Vec::new();
    for item in fs::read_dir(config.root.join("queue"))? {
        let item = item?;
        if item.path().extension().is_some_and(|e| e == "json") {
            let m = item.metadata()?;
            if m.len() > 1024 * 1024 {
                continue;
            }
            if let Ok(entry) = serde_json::from_slice::<Entry>(&fs::read(item.path())?) {
                out.push((item.path(), entry));
            }
        }
    }
    out.sort_by_key(|(_, e)| e.seq);
    Ok(out)
}
/// The durable job at `path` while it still awaits a build.
fn pending(path: &Path) -> Option<Entry> {
    serde_json::from_slice::<Entry>(&fs::read(path).ok()?)
        .ok()
        .filter(|e| e.terminal_failure.is_none() && e.archive.is_none())
}
fn clear_hash_if_current(config: &Config, e: &Entry) {
    if e.scope == "commit" {
        return;
    }
    let path = hash_mark(&config.root, &e.context.key(), &e.scope);
    if e.content_hash
        .as_ref()
        .is_some_and(|hash| fs::read_to_string(&path).ok().as_ref() == Some(hash))
    {
        let _ = fs::remove_file(path);
    }
}
fn hash_mark(root: &Path, key: &str, scope: &str) -> PathBuf {
    root.join("seq").join(format!("{key}-{scope}.hash"))
}
/// Keys of stale contexts among `records` (see `SnapshotRuntime::reconcile`).
fn stale_keys(records: &[(String, ContextRecord)]) -> Vec<String> {
    let superseded: std::collections::HashSet<&str> = records
        .iter()
        .flat_map(|(_, r)| r.supersedes.iter().map(String::as_str))
        .collect();
    let mut stale: std::collections::HashSet<&str> = records
        .iter()
        .filter(|(key, r)| superseded.contains(key.as_str()) || r.context.worktree_gone())
        .map(|(key, _)| key.as_str())
        .collect();
    let mut newest: HashMap<(&str, &Path), u64> = HashMap::new();
    for (key, r) in records {
        if !stale.contains(key.as_str()) {
            let generation = newest
                .entry((r.context.agent_id.as_str(), r.context.worktree.as_path()))
                .or_default();
            *generation = (*generation).max(r.context.execution_generation);
        }
    }
    for (key, r) in records {
        if newest
            .get(&(r.context.agent_id.as_str(), r.context.worktree.as_path()))
            .is_some_and(|newest| r.context.execution_generation < *newest)
        {
            stale.insert(key.as_str());
        }
    }
    stale.into_iter().map(str::to_owned).collect()
}
fn remove_archive(config: &Config, name: &str) {
    if Path::new(name).file_name().is_some_and(|leaf| leaf == name) {
        if let Err(error) = fs::remove_file(config.root.join("queue").join(name)) {
            if error.kind() != io::ErrorKind::NotFound {
                tracing::warn!(%error, "could not remove snapshot archive");
            }
        }
    }
}
fn persist_disposition(config: &Config, path: &Path, entry: &Entry) -> io::Result<()> {
    // Write the terminal record first. The ZIP is not required for reporting,
    // and startup removes any orphan if interrupted before the unlink.
    let mut retained = entry.clone();
    let archive = retained.archive.take();
    atomic(path, &serde_json::to_vec(&retained)?)?;
    if let Some(archive) = archive {
        remove_archive(config, &archive);
    }
    Ok(())
}
fn remove_entry(config: &Config, path: &Path, e: &Entry) -> io::Result<()> {
    if let Some(name) = &e.archive {
        remove_archive(config, name);
    }
    match fs::remove_file(path) {
        Ok(()) => sync_dir(path.parent().unwrap()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}
fn next_seq(config: &Config, ctx: &Context) -> io::Result<u64> {
    let path = config.root.join("seq").join(ctx.key());
    let seq = fs::read_to_string(&path)
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        .checked_add(1)
        .ok_or_else(|| io::Error::other("snapshot sequence exhausted"))?;
    atomic(&path, seq.to_string().as_bytes())?;
    Ok(seq)
}
fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}
fn atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)?;
        sync_dir(path.parent().unwrap())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    fn git(root: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().into()
    }
    fn fixture() -> (tempfile::TempDir, Arc<SnapshotRuntime>, Context) {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().join("worktree");
        fs::create_dir(&wt).unwrap();
        git(&wt, &["init", "-b", "main"]);
        git(&wt, &["config", "user.name", "snapshot"]);
        git(&wt, &["config", "user.email", "snapshot@example.test"]);
        fs::write(wt.join("a"), "base\n").unwrap();
        git(&wt, &["add", "."]);
        git(&wt, &["commit", "-qm", "base"]);
        git(&wt, &["branch", "base"]);
        let runtime = Arc::new(SnapshotRuntime::default());
        runtime
            .configure(
                dir.path(),
                &url::Url::parse("ws://localhost/ws/runtime").unwrap(),
                "runtime-1",
                "private-runtime-key".into(),
                Arc::new(AtomicU64::new(1024 * 1024)),
            )
            .unwrap();
        let ctx = runtime
            .register(
                "1",
                Some(7),
                Some(Uuid::new_v4()),
                Some(&wt),
                Some("main"),
                Some("base"),
            )
            .unwrap();
        (dir, runtime, ctx)
    }
    #[test]
    fn pending_commit_and_sequence_survive_restart_and_queue_deletion() {
        let (dir, runtime, ctx) = fixture();
        let sha = git(&ctx.worktree, &["rev-parse", "HEAD"]);
        runtime.commit(&ctx, &sha).unwrap();
        let config = runtime.config().unwrap();
        let first = entries(&config).unwrap();
        assert_eq!(first.len(), 1);
        let seq = first[0].1.seq;
        remove_entry(&config, &first[0].0, &first[0].1).unwrap();
        let next = Arc::new(SnapshotRuntime::default());
        next.configure(
            dir.path(),
            &url::Url::parse("ws://localhost/ws/runtime").unwrap(),
            "runtime-1",
            "private-runtime-key".into(),
            Arc::new(AtomicU64::new(1024 * 1024)),
        )
        .unwrap();
        assert_eq!(next.contexts.lock().unwrap().len(), 1);
        next.commit(&ctx, &sha).unwrap();
        let queued = entries(&next.config().unwrap()).unwrap();
        assert!(queued[0].1.seq > seq);
        assert_eq!(queued[0].1.commit_sha.as_deref(), Some(sha.as_str()));
    }
    #[test]
    fn newest_live_request_replaces_older_but_not_commit_jobs() {
        let (_dir, runtime, ctx) = fixture();
        runtime.enqueue_job(&ctx, "uncommitted", None).unwrap();
        runtime
            .commit(&ctx, &git(&ctx.worktree, &["rev-parse", "HEAD"]))
            .unwrap();
        runtime.enqueue_job(&ctx, "uncommitted", None).unwrap();
        let entries = entries(&runtime.config().unwrap()).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries.iter().filter(|(_, e)| e.scope == "commit").count(),
            1
        );
        assert_eq!(
            entries
                .iter()
                .filter(|(_, e)| e.scope == "uncommitted")
                .count(),
            1
        );
    }
    #[tokio::test]
    async fn final_capture_is_published_before_worktree_can_be_removed() {
        let (_dir, runtime, ctx) = fixture();
        fs::write(ctx.worktree.join("a"), "final body\n").unwrap();
        runtime
            .capture_final_snapshot(
                &ctx.agent_id,
                Some(7),
                Some(ctx.spawn_incarnation_id),
                Some(&ctx.worktree),
            )
            .await;
        let config = runtime.config().unwrap();
        let queued = entries(&config).unwrap();
        assert_eq!(queued.len(), 2);
        assert!(queued.iter().all(|(_, e)| e.archive.is_some()));
        fs::remove_dir_all(&ctx.worktree).unwrap();
        for (_, e) in queued {
            let archive = config.root.join("queue").join(e.archive.unwrap());
            let mut zip = zip::ZipArchive::new(File::open(archive).unwrap()).unwrap();
            let mut json = String::new();
            std::io::Read::read_to_string(&mut zip.by_name("manifest.json").unwrap(), &mut json)
                .unwrap();
            let manifest: builder::Manifest = serde_json::from_str(&json).unwrap();
            assert_eq!(manifest.files.len(), 1);
            let mut body = String::new();
            std::io::Read::read_to_string(
                &mut zip
                    .by_name(manifest.files[0].new.as_ref().unwrap())
                    .unwrap(),
                &mut body,
            )
            .unwrap();
            assert_eq!(body, "final body\n");
        }
    }
    /// A Detached adviser never registers a context: its stop and owner cleanup
    /// select nothing and must not report a missing one. The identity-free
    /// orphan sweep keeps its own diagnostic.
    #[tokio::test]
    async fn detached_worktree_without_context_reports_nothing() {
        let (dir, runtime, ctx) = fixture();
        let detached = dir.path().join("detached");
        git(
            &ctx.worktree,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                detached.to_str().unwrap(),
            ],
        );
        let incarnation = Uuid::new_v4();
        runtime
            .capture_final_owner_snapshot("2", 3, Some(incarnation), &detached)
            .await;
        runtime
            .capture_final_snapshot("2", Some(3), Some(incarnation), Some(&detached))
            .await;
        assert_eq!(runtime.final_capture_probe(), (0, false));
        runtime.capture_final_path(&detached).await;
        assert_eq!(runtime.final_capture_probe(), (0, true));
    }
    /// A Branch validator reviewing a detached commit still captures from its
    /// retained context.
    #[tokio::test]
    async fn detached_worktree_with_retained_context_still_captures() {
        let (_dir, runtime, ctx) = fixture();
        git(&ctx.worktree, &["checkout", "-q", "--detach"]);
        fs::write(ctx.worktree.join("a"), "reviewed\n").unwrap();
        runtime
            .capture_final_snapshot(
                &ctx.agent_id,
                Some(7),
                Some(ctx.spawn_incarnation_id),
                Some(&ctx.worktree),
            )
            .await;
        assert_two_archives(&runtime);
        assert_eq!(runtime.final_capture_probe(), (2, false));
    }
    #[test]
    fn changed_source_cannot_be_captured_under_a_retained_incarnation() {
        let (_dir, runtime, ctx) = fixture();
        let old = ctx.worktree.with_extension("old");
        fs::rename(&ctx.worktree, &old).unwrap();
        fs::create_dir(&ctx.worktree).unwrap();
        assert!(ctx.verify().is_err());
        assert!(builder::build(
            &ctx,
            "uncommitted",
            None,
            1024 * 1024,
            &runtime.config().unwrap().root.join("build")
        )
        .is_err());
    }
    #[tokio::test]
    async fn upload_has_runtime_identity_and_terminal_statuses_drop_queue_but_5xx_retry() {
        use axum::{http::StatusCode, routing::post, Router};
        let (dir, runtime, ctx) = fixture();
        fs::write(ctx.worktree.join("a"), "upload\n").unwrap();
        runtime
            .capture_final_snapshot("1", Some(7), Some(ctx.spawn_incarnation_id), None)
            .await;
        let count = Arc::new(AtomicU64::new(0));
        let handler_count = count.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = Router::new().route(
            "/api/runtime/diff-snapshots",
            post(move |request: axum::extract::Request| {
                let count = handler_count.clone();
                async move {
                    assert_eq!(
                        request.headers()["Authorization"],
                        "Bearer private-runtime-key"
                    );
                    assert_eq!(request.headers()["X-Unc-Agent-Id"], "1");
                    assert_eq!(request.headers()["X-Unc-Execution-Generation"], "7");
                    let body = axum::body::to_bytes(request.into_body(), 2 * 1024 * 1024)
                        .await
                        .unwrap();
                    assert!(body.starts_with(b"PK"));
                    if count.fetch_add(1, Ordering::SeqCst) == 0 {
                        StatusCode::INTERNAL_SERVER_ERROR
                    } else {
                        StatusCode::UNPROCESSABLE_ENTITY
                    }
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let config = runtime.config().unwrap();
        let config = Config {
            root: config.root.clone(),
            url: url::Url::parse(&format!("http://{address}/api/runtime/diff-snapshots")).unwrap(),
            runtime_id: config.runtime_id.clone(),
            key: config.key.clone(),
            cap: config.cap.clone(),
        };
        let (path, e) = entries(&config).unwrap().remove(0);
        let archive = config.root.join("queue").join(e.archive.as_ref().unwrap());
        let client = reqwest::Client::new();
        runtime
            .upload(&client, &config, path.clone(), e.clone())
            .await;
        assert!(path.exists());
        assert!(!runtime.ready(&path));
        runtime.upload(&client, &config, path.clone(), e).await;
        let (terminal_path, terminal) = entries(&config)
            .unwrap()
            .into_iter()
            .find(|(p, _)| p == &path)
            .unwrap();
        let failure = terminal.terminal_failure.as_ref().unwrap();
        assert_eq!(failure.operation, RuntimeOperation::SnapshotUpload);
        assert!(failure.failure_id.ends_with(":upload"));
        assert!(terminal.archive.is_none() && !archive.exists());
        assert_eq!(count.load(Ordering::SeqCst), 2);

        // Reopen the snapshot queue and publish the disposition without HTTP.
        let restarted = SnapshotRuntime::default();
        let store = Arc::new(
            DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        restarted.install_reporter(&store);
        restarted
            .report_queued_failure(&config, &terminal_path, &terminal)
            .await
            .unwrap();
        let pending = store.pending().await.unwrap().unwrap();
        let envelope: crate::wire::SignalEnvelope = serde_json::from_str(&pending.json).unwrap();
        assert!(matches!(envelope.signal,
            crate::wire::WireSignal::RuntimeOperationFailed(report) if report.failure_id == failure.failure_id));
        assert!(!path.exists());
        restarted
            .report_queued_failure(&config, &terminal_path, &terminal)
            .await
            .unwrap();
        assert_eq!(store.pending_count().unwrap(), 1);
        assert_eq!(count.load(Ordering::SeqCst), 2);
        server.abort();
    }
    /// HTTP 409 rejects the upload's owner (superseded execution or deleted
    /// runtime): the job retires with one WARN per response and no disposition
    /// or outbox report.
    #[tokio::test]
    async fn owner_refusal_upload_retires_job_with_warning_and_no_report() {
        use axum::{http::StatusCode, routing::post, Router};
        let (dir, runtime, ctx) = fixture();
        let store = Arc::new(
            DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        runtime.install_reporter(&store);
        fs::write(ctx.worktree.join("a"), "superseded\n").unwrap();
        runtime
            .capture_final_snapshot("1", Some(7), Some(ctx.spawn_incarnation_id), None)
            .await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        // Files the queue evicts while the next request is in flight.
        let evict: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
        let handler_evict = evict.clone();
        let router = Router::new().route(
            "/api/runtime/diff-snapshots",
            post(move |request: axum::extract::Request| {
                let evict = handler_evict.clone();
                async move {
                    axum::body::to_bytes(request.into_body(), 2 * 1024 * 1024)
                        .await
                        .unwrap();
                    for file in std::mem::take(&mut *evict.lock().unwrap()) {
                        fs::remove_file(file).unwrap();
                    }
                    StatusCode::CONFLICT
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let config = runtime.config().unwrap();
        let config = Config {
            root: config.root.clone(),
            url: url::Url::parse(&format!("http://{address}/api/runtime/diff-snapshots")).unwrap(),
            runtime_id: config.runtime_id.clone(),
            key: config.key.clone(),
            cap: config.cap.clone(),
        };
        let mut queued = entries(&config).unwrap();
        assert_eq!(queued.len(), 2);
        let (evicted_path, evicted) = queued.remove(1);
        let (path, e) = queued.remove(0);
        let archive = config.root.join("queue").join(e.archive.as_ref().unwrap());
        let (logs, guard) = crate::test_logs::CapturedLogs::start();
        runtime
            .upload(&reqwest::Client::new(), &config, path.clone(), e.clone())
            .await;
        drop(guard);
        assert!(!path.exists() && !archive.exists());
        assert!(runtime.ready(&path));
        {
            let _disk = runtime.disk.lock().unwrap();
            assert!(runtime
                .queue_entries_locked(&config)
                .unwrap()
                .iter()
                .all(|(p, entry)| p != &path && entry.terminal_failure.is_none()));
        }
        assert!(runtime.pending_dispositions.lock().unwrap().is_empty());
        assert!(store.pending().await.unwrap().is_none());
        let refusals = logs.lines("snapshot upload refused: owner is no longer admitted");
        assert_eq!(refusals.len(), 1, "{refusals:?}");
        assert!(refusals[0].contains("WARN"), "{}", refusals[0]);
        assert!(
            refusals[0].contains(&format!("scope={}", e.scope)),
            "{}",
            refusals[0]
        );
        assert!(refusals[0].contains("409"), "{}", refusals[0]);

        // A job evicted while its upload is in flight still logs the refusal.
        let evicted_archive = config
            .root
            .join("queue")
            .join(evicted.archive.as_ref().unwrap());
        evict
            .lock()
            .unwrap()
            .extend([evicted_path.clone(), evicted_archive]);
        let (logs, _guard) = crate::test_logs::CapturedLogs::start();
        runtime
            .upload(
                &reqwest::Client::new(),
                &config,
                evicted_path.clone(),
                evicted,
            )
            .await;
        assert!(evict.lock().unwrap().is_empty() && !evicted_path.exists());
        assert_eq!(
            logs.lines("snapshot upload refused: owner is no longer admitted")
                .len(),
            1
        );
        assert!(store.pending().await.unwrap().is_none());
        server.abort();
    }
    /// Retain `ctx` in memory only, beside the registered contexts of its
    /// workspace.
    fn retain(runtime: &SnapshotRuntime, ctx: &Context) {
        runtime.contexts.lock().unwrap().insert(
            ctx.key(),
            Retained {
                record: ContextRecord {
                    context: ctx.clone(),
                    supersedes: Vec::new(),
                },
                state: ChangeState::default(),
            },
        );
    }
    fn restart(dir: &Path) -> Arc<SnapshotRuntime> {
        let runtime = Arc::new(SnapshotRuntime::default());
        runtime
            .configure(
                dir,
                &url::Url::parse("ws://localhost/ws/runtime").unwrap(),
                "runtime-1",
                "private-runtime-key".into(),
                Arc::new(AtomicU64::new(1024 * 1024)),
            )
            .unwrap();
        runtime
    }
    fn retained_keys(runtime: &SnapshotRuntime) -> HashSet<String> {
        runtime.contexts.lock().unwrap().keys().cloned().collect()
    }
    /// File names under `contexts` or `seq` of the store at `root`.
    fn stored(root: &Path, sub: &str) -> HashSet<String> {
        fs::read_dir(root.join(sub))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect()
    }
    fn context_files(keys: &[&Context]) -> HashSet<String> {
        keys.iter().map(|c| format!("{}.json", c.key())).collect()
    }
    /// The counter and both live-scope hash marks of `ctx`.
    fn write_marks(root: &Path, ctx: &Context) {
        fs::write(root.join("seq").join(ctx.key()), "3").unwrap();
        for scope in LIVE_SCOPES {
            fs::write(hash_mark(root, &ctx.key(), scope), "hash").unwrap();
        }
    }
    fn register_at(runtime: &SnapshotRuntime, ctx: &Context, generation: u64) -> Context {
        runtime
            .register(
                &ctx.agent_id,
                Some(generation),
                Some(Uuid::new_v4()),
                Some(&ctx.worktree),
                Some(&ctx.branch),
                ctx.base_ref.as_deref(),
            )
            .unwrap()
    }
    /// Respawns retire their predecessors on disk and in memory, a restart
    /// loads only the latest, and a producer still holding a retired context
    /// allocates nothing.
    #[tokio::test]
    async fn respawns_retain_only_the_latest_context_across_restart() {
        let (dir, runtime, first) = fixture();
        let config = runtime.config().unwrap();
        fs::write(first.worktree.join("a"), "before respawn\n").unwrap();
        runtime.enqueue_job(&first, "uncommitted", None).unwrap();
        let selected_before_retirement = runtime.retained_contexts(|_| true);
        let mut latest = first.clone();
        for generation in [7, 7, 8] {
            latest = register_at(&runtime, &first, generation);
        }
        assert_eq!(retained_keys(&runtime), HashSet::from([latest.key()]));
        assert_eq!(stored(&config.root, "contexts"), context_files(&[&latest]));
        assert!(stored(&config.root, "seq").is_empty());

        let queued = entries(&config).unwrap();
        assert_eq!(queued.len(), 1);
        runtime.observe(&first).unwrap();
        runtime
            .commit(&first, &git(&first.worktree, &["rev-parse", "HEAD"]))
            .unwrap();
        runtime
            .capture_selected(
                "1",
                Some(7),
                Some(first.spawn_incarnation_id),
                Some(&first.worktree),
                selected_before_retirement,
            )
            .await;
        assert_eq!(entries(&config).unwrap().len(), 1);
        assert_eq!(retained_keys(&runtime), HashSet::from([latest.key()]));
        // A job queued before retirement still builds, without a hash mark.
        let (path, job) = queued.into_iter().next().unwrap();
        runtime.build_entry(path, job).await.unwrap();
        assert!(entries(&config).unwrap()[0].1.archive.is_some());
        assert!(stored(&config.root, "seq").is_empty());

        assert_eq!(
            retained_keys(&restart(dir.path())),
            HashSet::from([latest.key()])
        );
    }
    /// Startup retires only provably stale contexts. Without supersession
    /// evidence, same-generation candidates stay until the agent registers
    /// again at that workspace.
    #[tokio::test]
    async fn startup_retires_provably_stale_legacy_contexts() {
        let (dir, runtime, gen7) = fixture();
        let root = runtime.config().unwrap().root.clone();
        let legacy = |generation, worktree: &Path| Context {
            execution_generation: generation,
            spawn_incarnation_id: Uuid::new_v4(),
            worktree: worktree.to_path_buf(),
            ..gen7.clone()
        };
        let (b, c) = (legacy(8, &gen7.worktree), legacy(8, &gen7.worktree));
        let gone = Context {
            agent_id: "2".into(),
            ..legacy(3, &dir.path().join("gone"))
        };
        for ctx in [&b, &c, &gone, &gen7] {
            let file = root.join("contexts").join(format!("{}.json", ctx.key()));
            fs::write(file, serde_json::to_vec(ctx).unwrap()).unwrap();
            write_marks(&root, ctx);
        }

        let restarted = restart(dir.path());
        assert_eq!(retained_keys(&restarted), HashSet::from([b.key(), c.key()]));
        assert_eq!(stored(&root, "contexts"), context_files(&[&b, &c]));
        assert!(stored(&root, "seq")
            .iter()
            .all(|name| name.starts_with(&b.key()) || name.starts_with(&c.key())));
        assert_eq!(stored(&root, "seq").len(), 6);

        fs::write(gen7.worktree.join("a"), "legacy owner\n").unwrap();
        restarted
            .capture_final_owner_snapshot("1", 8, Some(b.spawn_incarnation_id), &b.worktree)
            .await;
        assert_eq!(restarted.final_capture_probe(), (2, false));
        assert!(entries(&restarted.config().unwrap())
            .unwrap()
            .iter()
            .all(|(_, e)| e.context.key() == b.key() && e.archive.is_some()));

        let next = register_at(&restarted, &b, 8);
        assert_eq!(retained_keys(&restarted), HashSet::from([next.key()]));
        assert_eq!(stored(&root, "contexts"), context_files(&[&next]));
        assert!(stored(&root, "seq").is_empty());
    }
    /// A crash after a registration persisted its record but before its
    /// predecessor was retired still retires the predecessor at startup.
    #[test]
    fn startup_finishes_an_interrupted_registration() {
        let (dir, runtime, first) = fixture();
        let root = runtime.config().unwrap().root.clone();
        let file = root.join("contexts").join(format!("{}.json", first.key()));
        let record = fs::read(&file).unwrap();
        let second = register_at(&runtime, &first, 7);
        assert!(!file.exists());
        fs::write(&file, record).unwrap();
        write_marks(&root, &first);

        let restarted = restart(dir.path());
        assert_eq!(retained_keys(&restarted), HashSet::from([second.key()]));
        assert_eq!(stored(&root, "contexts"), context_files(&[&second]));
        assert!(stored(&root, "seq").is_empty());
    }
    /// A context whose file could not be removed stays fully retained, and
    /// every later registration keeps naming it until its retirement lands.
    #[test]
    fn failed_retirement_keeps_the_context_and_its_evidence() {
        let (_dir, runtime, a) = fixture();
        let root = runtime.config().unwrap().root.clone();
        runtime.enqueue_job(&a, "uncommitted", None).unwrap();
        *runtime.retire_fault.lock().unwrap() = Some((a.key(), RetireStep::Unlink));
        let b = register_at(&runtime, &a, 7);
        assert_eq!(retained_keys(&runtime), HashSet::from([a.key(), b.key()]));
        assert_eq!(stored(&root, "contexts"), context_files(&[&a, &b]));
        assert!(stored(&root, "seq").contains(&a.key()));

        // A restart at this point trusts B's record.
        let copy = tempfile::tempdir().unwrap();
        let copied = copy.path().join(".unc/snapshots");
        for sub in ["contexts", "seq"] {
            fs::create_dir_all(copied.join(sub)).unwrap();
            for name in stored(&root, sub) {
                fs::copy(root.join(sub).join(&name), copied.join(sub).join(&name)).unwrap();
            }
        }
        assert_eq!(
            retained_keys(&restart(copy.path())),
            HashSet::from([b.key()])
        );

        let c = register_at(&runtime, &a, 7);
        let record: ContextRecord = serde_json::from_slice(
            &fs::read(root.join("contexts").join(format!("{}.json", c.key()))).unwrap(),
        )
        .unwrap();
        assert_eq!(
            record.supersedes.into_iter().collect::<HashSet<_>>(),
            HashSet::from([a.key(), b.key()])
        );
        assert_eq!(retained_keys(&runtime), HashSet::from([c.key()]));
        assert_eq!(stored(&root, "contexts"), context_files(&[&c]));
        assert!(stored(&root, "seq").is_empty());
    }
    /// Agent "2" registered at a linked worktree of the fixture repository.
    fn second_agent(dir: &Path, runtime: &SnapshotRuntime, kept: &Context) -> Context {
        let other = dir.join("other");
        git(
            &kept.worktree,
            &["worktree", "add", "-qb", "other", other.to_str().unwrap()],
        );
        let ctx = runtime
            .register(
                "2",
                Some(3),
                Some(Uuid::new_v4()),
                Some(&other),
                Some("other"),
                Some("base"),
            )
            .unwrap();
        write_marks(&runtime.config().unwrap().root, &ctx);
        ctx
    }

    #[tokio::test]
    async fn removal_snapshot_deadline_keeps_running_build_and_reuses_it_on_retry() {
        let (_dir, runtime, ctx) = fixture();
        fs::write(ctx.worktree.join("a"), "last change before removal\n").unwrap();
        let held = runtime.hold_next_build_for_test();
        let executor = crate::blocking::BlockingExecutor::new(2);
        crate::test_clock::frozen(async {
            let time_limit = Duration::from_secs(60);
            let capture = tokio::spawn({
                let runtime = runtime.clone();
                let path = ctx.worktree.clone();
                let executor = executor.clone();
                async move {
                    runtime
                        .capture_for_agent_removal(
                            &AgentId::new("1"),
                            vec![path],
                            HashSet::new(),
                            &executor,
                            tokio::time::Instant::now() + time_limit,
                        )
                        .await
                }
            });
            held.0.wait_for_entries(1).await;
            tokio::time::advance(time_limit).await;
            assert!(
                !capture.is_finished(),
                "the lane cannot finish while the build reads files"
            );
            held.0.release();
            assert_eq!(
                capture.await.unwrap().unwrap_err().kind(),
                io::ErrorKind::TimedOut
            );
            let _retained_permit = runtime
                .capture_for_agent_removal(
                    &AgentId::new("1"),
                    vec![ctx.worktree.clone()],
                    HashSet::new(),
                    &executor,
                    tokio::time::Instant::now() + time_limit,
                )
                .await
                .unwrap()
                .unwrap();
            assert_two_archives(&runtime);
        })
        .await;
    }

    #[tokio::test]
    async fn removal_joins_a_supervisor_snapshot_past_its_budget() {
        let (_dir, runtime, ctx) = fixture();
        let held = runtime.hold_next_build_for_test();
        let executor = crate::blocking::BlockingExecutor::new(2);
        crate::test_clock::frozen(async {
            let capture = tokio::spawn({
                let runtime = runtime.clone();
                let incarnation = ctx.spawn_incarnation_id;
                async move {
                    runtime
                        .capture_final_snapshot("1", Some(7), Some(incarnation), None)
                        .await
                }
            });
            held.0.wait_for_entries(1).await;
            tokio::time::advance(FINAL_SNAPSHOT_CAPTURE_BUDGET + Duration::from_secs(1)).await;
            capture.await.unwrap();
            let agent = AgentId::new("1");
            let removal = runtime.capture_for_agent_removal(
                &agent,
                vec![ctx.worktree.clone()],
                HashSet::from([ctx.worktree.clone()]),
                &executor,
                tokio::time::Instant::now() + Duration::from_secs(60),
            );
            tokio::pin!(removal);
            assert!(futures_util::poll!(removal.as_mut()).is_pending());
            held.0.release();
            let _permit = removal.await.unwrap().unwrap();
            let archived = entries(&runtime.config().unwrap()).unwrap();
            assert_eq!(archived.len(), 1);
            assert!(archived[0].1.archive.is_some());
        })
        .await;
    }

    #[tokio::test]
    async fn final_waiter_behind_a_busy_agent_leaves_room_for_another_agent() {
        let _executor = crate::blocking::isolate_test_executors(2, 1);
        let (dir, runtime, first) = fixture();
        let other = second_agent(dir.path(), &runtime, &first);
        // Keep uploads pending so the published archive stays observable.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        Arc::get_mut(runtime.config.write().unwrap().as_mut().unwrap())
            .unwrap()
            .url = format!("http://{}/", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        let config = runtime.config().unwrap();
        runtime.enqueue_job(&first, "task", None).unwrap();
        let held = runtime.hold_next_build_for_test();
        runtime.start();
        let limit = Duration::from_secs(30);
        tokio::time::timeout(limit, held.0.wait_for_entries(1))
            .await
            .expect("first worker");

        let capture =
            runtime.capture_final_snapshot("1", Some(7), Some(first.spawn_incarnation_id), None);
        tokio::pin!(capture);
        assert!(futures_util::poll!(capture.as_mut()).is_pending());
        assert_eq!(entries(&config).unwrap().len(), 2, "enqueue before waiting");
        fs::write(other.worktree.join("a"), "other agent change\n").unwrap();
        let second = runtime.hold_next_build_for_test();
        runtime.enqueue_job(&other, "uncommitted", None).unwrap();
        runtime.notify.notify_waiters();
        tokio::time::timeout(limit, second.0.wait_for_entries(1))
            .await
            .expect("second worker");

        let third = runtime.builds.acquire("3");
        tokio::pin!(third);
        assert!(futures_util::poll!(third.as_mut()).is_pending());
        drop(second);
        let _third = tokio::time::timeout(limit, third)
            .await
            .expect("second build completion");
        assert!(entries(&config)
            .unwrap()
            .iter()
            .any(|(_, job)| { job.context.agent_id == other.agent_id && job.archive.is_some() }));
        assert!(futures_util::poll!(capture.as_mut()).is_pending());
        runtime.pause_uploads();
        drop(held);
        capture.await;
    }

    #[tokio::test]
    async fn ready_agents_rotate_across_replacements_and_skewed_sequences() {
        let (dir, runtime, first) = fixture();
        let other = second_agent(dir.path(), &runtime, &first);
        let config = runtime.config().unwrap();
        runtime.enqueue_job(&first, "uncommitted", None).unwrap();
        for _ in 0..5 {
            runtime.enqueue_job(&other, "task", None).unwrap();
        }
        // Keep the low-sequence job pending; replace the other each round.
        for expected in ["1", "2", "1", "2"] {
            let (_, entry, _permit) = runtime
                .claim_build(&config, runtime.builds.slot().await)
                .unwrap();
            assert_eq!(entry.context.agent_id, expected);
            runtime.enqueue_job(&other, "task", None).unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn timed_out_final_keeps_its_claim_and_reports_failure_before_retry() {
        // Isolated capacity guarantees blocking submission on the first poll.
        let _executor = crate::blocking::isolate_test_executors(1, 1);
        let (_dir, runtime, ctx) = fixture();
        let config = runtime.config().unwrap();
        git(&ctx.worktree, &["checkout", "-qb", "wrong-branch"]);
        let (logs, _logs_guard) = crate::test_logs::CapturedLogs::start();
        let release = runtime.hold_next_build_for_test();
        let capture =
            runtime.capture_final_snapshot("1", Some(7), Some(ctx.spawn_incarnation_id), None);
        tokio::pin!(capture);
        assert!(futures_util::poll!(capture.as_mut()).is_pending());
        release.0.wait_for_entries(1).await;
        tokio::time::advance(Duration::from_secs(61)).await;
        capture.await;
        let (failed, entry) = entries(&config).unwrap().remove(0);
        assert_eq!(runtime.builds.slots.available_permits(), 1);
        assert!(runtime
            .claim_build(&config, runtime.builds.slot().await)
            .is_none());
        runtime.enqueue_job(&ctx, "task", None).unwrap();
        drop(release);
        // The agent lock synchronizes with completion of the blocking build.
        drop(runtime.builds.acquire(&ctx.agent_id).await);
        assert!(pending(&failed).is_some());
        assert!(!runtime.ready(&failed));
        let (_, next, _permit) = runtime
            .claim_build(&config, runtime.builds.slot().await)
            .unwrap();
        assert_eq!(next.scope, "task");

        let lines = logs.lines("snapshot build deferred");
        assert_eq!(lines.len(), 1, "{lines:?}");
        let line = &lines[0];
        for field in [
            "agent_id=1",
            "generation=7",
            "scope=uncommitted",
            "elapsed_ms=",
            "snapshot worktree switched branch",
            &format!("seq={}", entry.seq),
            &format!("incarnation={}", ctx.spawn_incarnation_id),
        ] {
            assert!(line.contains(field), "missing {field}: {line}");
        }
    }

    /// A worktree replaced by any path (checkout replacement, eviction then
    /// re-add) retires only its own context on the next pass.
    #[test]
    fn reconcile_retires_only_contexts_of_replaced_worktrees() {
        let (dir, runtime, kept) = fixture();
        let root = runtime.config().unwrap().root.clone();
        let replaced = second_agent(dir.path(), &runtime, &kept);
        runtime.reconcile();
        assert_eq!(retained_keys(&runtime).len(), 2);

        // The old directory stays allocated until the replacement exists, so
        // the replacement cannot reuse its inode.
        let old = dir.path().join("other-old");
        fs::rename(&replaced.worktree, &old).unwrap();
        fs::create_dir(&replaced.worktree).unwrap();
        runtime.reconcile();
        fs::remove_dir_all(old).unwrap();
        assert_eq!(retained_keys(&runtime), HashSet::from([kept.key()]));
        assert_eq!(stored(&root, "contexts"), context_files(&[&kept]));
        assert!(stored(&root, "seq").is_empty());
    }
    /// Retirement of a worktree deleted by any path is not held behind a
    /// running build.
    #[tokio::test(start_paused = true)]
    async fn periodic_reconcile_runs_while_a_build_is_held() {
        let (dir, runtime, kept) = fixture();
        let deleted = second_agent(dir.path(), &runtime, &kept);
        fs::write(kept.worktree.join("a"), "held build\n").unwrap();
        runtime.enqueue_job(&kept, "uncommitted", None).unwrap();
        let _held_build = runtime.builds.acquire(&kept.agent_id).await;
        runtime.start();
        fs::remove_dir_all(&deleted.worktree).unwrap();
        tokio::time::sleep(CONTEXT_RECONCILE_INTERVAL).await;
        // The tick's blocking job runs on a real thread: wait for it without
        // advancing virtual time, bounded by wall time.
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        while retained_keys(&runtime).contains(&deleted.key()) {
            assert!(std::time::Instant::now() < deadline, "reconcile never ran");
            tokio::task::yield_now().await;
        }
        assert_eq!(retained_keys(&runtime), HashSet::from([kept.key()]));
        assert_eq!(
            entries(&runtime.config().unwrap()).unwrap()[0].1.archive,
            None,
            "the build is still held",
        );
    }
    /// A retry after an unlinked-but-unsynced context file syncs before it
    /// removes the counter and marks.
    #[test]
    fn retirement_retry_syncs_before_removing_marks() {
        let (_dir, runtime, a) = fixture();
        let root = runtime.config().unwrap().root.clone();
        write_marks(&root, &a);
        *runtime.retire_fault.lock().unwrap() = Some((a.key(), RetireStep::Sync));
        let b = register_at(&runtime, &a, 7);
        assert!(!root
            .join("contexts")
            .join(format!("{}.json", a.key()))
            .exists());
        assert_eq!(retained_keys(&runtime), HashSet::from([a.key(), b.key()]));
        assert!(stored(&root, "seq").contains(&a.key()));

        // The file is already gone; a failed sync still keeps the marks.
        *runtime.retire_fault.lock().unwrap() = Some((a.key(), RetireStep::Sync));
        runtime.reconcile();
        assert!(retained_keys(&runtime).contains(&a.key()));
        assert!(stored(&root, "seq").contains(&a.key()));

        runtime.reconcile();
        assert_eq!(retained_keys(&runtime), HashSet::from([b.key()]));
        assert!(stored(&root, "seq").is_empty());
    }
    #[test]
    fn snapshot_upload_auth_rejections_name_the_runtime_credential() {
        use reqwest::StatusCode;
        for status in [StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN] {
            assert_eq!(
                snapshot_upload_failure_cause(status),
                RuntimeFailureCause::RuntimeAuthRejected
            );
        }
        assert_eq!(
            snapshot_upload_failure_cause(StatusCode::UNPROCESSABLE_ENTITY),
            RuntimeFailureCause::Unknown
        );
    }
    #[tokio::test]
    async fn full_signal_outbox_does_not_delay_snapshot_uploads() {
        use axum::{http::StatusCode, routing::post, Router};
        let (dir, runtime, ctx) = fixture();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        runtime
            .configure(
                dir.path(),
                &url::Url::parse(&format!("ws://{address}/ws/runtime")).unwrap(),
                "runtime-1",
                "private-runtime-key".into(),
                Arc::new(AtomicU64::new(1024 * 1024)),
            )
            .unwrap();

        fs::write(ctx.worktree.join("a"), "upload while the outbox is full\n").unwrap();
        runtime.enqueue_job(&ctx, "uncommitted", None).unwrap();
        runtime.enqueue_job(&ctx, "task", None).unwrap();
        let config = runtime.config().unwrap();
        let mut jobs = entries(&config).unwrap().into_iter();
        let (terminal_path, terminal) = jobs.next().unwrap();
        {
            let _disk = runtime.disk.lock().unwrap();
            runtime
                .record_terminal_failure(
                    &config,
                    &terminal_path,
                    &terminal,
                    RuntimeOperation::SnapshotCapture,
                    RuntimeFailureCause::DiskIo,
                    "terminal capture failure",
                )
                .unwrap();
        }
        let expect_failure_id = format!(
            "snapshot:{}:capture",
            terminal_path.file_stem().unwrap().to_str().unwrap()
        );
        let (upload_path, upload) = jobs.next().unwrap();
        runtime
            .build_entry(upload_path.clone(), upload)
            .await
            .unwrap();

        let store = Arc::new(
            DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        store
            .persist(Signal::RuntimeOperationFailed(
                RuntimeOperationFailure::new(
                    RuntimeOperation::UsageProbe,
                    RuntimeFailureScope::Command {
                        command_id: "fills-last-slot".into(),
                    },
                    RuntimeFailureCause::Unknown,
                    "outbox test filler",
                ),
            ))
            .await
            .unwrap();
        store.force_count_quota_full().unwrap();
        runtime.install_reporter(&store);
        let (uploaded, mut requests) = tokio::sync::mpsc::unbounded_channel();
        let router = Router::new().route(
            "/api/runtime/diff-snapshots",
            post(move |body: axum::body::Bytes| {
                let uploaded = uploaded.clone();
                async move {
                    assert!(body.starts_with(b"PK"));
                    uploaded.send(()).unwrap();
                    StatusCode::OK
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        runtime.start();
        // The outbox stays full until the filler is acknowledged below, so an
        // upload that waited for capacity would never arrive. The bound only
        // keeps a regression from hanging the suite; it is generous because a
        // loaded test host can starve the zip build for seconds.
        tokio::time::timeout(Duration::from_secs(30), requests.recv())
            .await
            .expect("snapshot upload must not wait for outbox capacity")
            .unwrap();
        assert!(
            terminal_path.exists(),
            "the disposition must survive a full outbox"
        );
        assert_eq!(store.persisted_next(), 1);

        let filler = store.pending().await.unwrap().unwrap();
        assert!(store.acknowledge(&filler, filler.signal_id).await.unwrap());
        tokio::time::timeout(Duration::from_secs(30), async {
            while terminal_path.exists() || upload_path.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("one freed outbox slot must allow the report to retire");
        let reported = store.pending().await.unwrap().unwrap();
        let envelope: crate::wire::SignalEnvelope = serde_json::from_str(&reported.json).unwrap();
        assert!(matches!(envelope.signal,
            crate::wire::WireSignal::RuntimeOperationFailed(report) if report.failure_id == expect_failure_id));
        assert_eq!(store.persisted_next(), 2);
        assert!(requests.try_recv().is_err());
        runtime.pause_uploads();
        server.abort();
    }
    #[tokio::test]
    async fn full_outbox_coalesces_three_hundred_terminal_snapshot_failures_without_loss() {
        use std::collections::HashSet;

        let (dir, runtime, ctx) = fixture();
        let config = runtime.config().unwrap();
        let store = Arc::new(
            DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        store
            .persist(Signal::RuntimeOperationFailed(
                RuntimeOperationFailure::new(
                    RuntimeOperation::UsageProbe,
                    RuntimeFailureScope::Command {
                        command_id: "fills-last-slot".into(),
                    },
                    RuntimeFailureCause::Unknown,
                    "outbox test filler",
                ),
            ))
            .await
            .unwrap();
        store.force_count_quota_full().unwrap();
        runtime.install_reporter(&store);

        // Same agent and generation, but a distinct incarnation. Also vary
        // operation and cause independently within each incarnation.
        let contexts = [
            ctx.clone(),
            Context {
                spawn_incarnation_id: Uuid::new_v4(),
                ..ctx
            },
        ];
        retain(&runtime, &contexts[1]);
        let kinds = [
            (
                RuntimeOperation::SnapshotCapture,
                RuntimeFailureCause::DiskIo,
                "capture",
            ),
            (
                RuntimeOperation::SnapshotUpload,
                RuntimeFailureCause::DiskIo,
                "upload",
            ),
            (
                RuntimeOperation::SnapshotUpload,
                RuntimeFailureCause::RuntimeAuthRejected,
                "upload",
            ),
        ];
        let combinations = contexts.len() * kinds.len();
        let mut expected = HashSet::new();
        for i in 0..300 {
            let ctx = &contexts[i % contexts.len()];
            let (operation, cause, stage) = kinds[i / contexts.len() % kinds.len()];
            runtime.enqueue_job(ctx, "uncommitted", None).unwrap();
            let (path, entry) = entries(&config)
                .unwrap()
                .into_iter()
                .find(|(_, e)| e.terminal_failure.is_none())
                .unwrap();
            if i < combinations {
                expected.insert(format!(
                    "snapshot:{}:{stage}",
                    path.file_stem().unwrap().to_str().unwrap()
                ));
            }
            let _disk = runtime.disk.lock().unwrap();
            runtime
                .record_terminal_failure(
                    &config,
                    &path,
                    &entry,
                    operation,
                    cause,
                    "terminal failure",
                )
                .unwrap();
        }
        let retained = entries(&config).unwrap();
        assert_eq!(retained.len(), combinations);
        assert_eq!(
            retained
                .iter()
                .map(|(_, e)| e.terminal_failure.as_ref().unwrap().failure_id.clone())
                .collect::<HashSet<_>>(),
            expected,
            "retain the first failure ID for every distinct key",
        );
        assert!(!runtime
            .report_queued_failure(&config, &retained[0].0, &retained[0].1)
            .await
            .unwrap());
        assert_eq!(store.persisted_next(), 1);
        runtime.start();

        let filler = store.pending().await.unwrap().unwrap();
        assert!(store.acknowledge(&filler, filler.signal_id).await.unwrap());
        tokio::time::timeout(Duration::from_secs(12), async {
            for _ in 0..combinations {
                let pending = loop {
                    if let Some(pending) = store.pending().await.unwrap() {
                        break pending;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                };
                let envelope: crate::wire::SignalEnvelope =
                    serde_json::from_str(&pending.json).unwrap();
                let crate::wire::WireSignal::RuntimeOperationFailed(report) = envelope.signal
                else {
                    panic!("expected a snapshot failure signal");
                };
                assert!(
                    expected.remove(&report.failure_id),
                    "unexpected or duplicate report"
                );
                assert!(store
                    .acknowledge(&pending, pending.signal_id)
                    .await
                    .unwrap());
            }
            while !entries(&config).unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("every retained failure must drain once capacity frees");
        assert!(expected.is_empty());
        assert_eq!(store.persisted_next(), 1 + combinations as u64);
        runtime.pause_uploads();
    }
    #[tokio::test]
    async fn pending_same_hash_never_removes_the_only_unuploaded_archive() {
        let (_dir, runtime, ctx) = fixture();
        fs::write(ctx.worktree.join("a"), "queued\n").unwrap();
        runtime.enqueue_job(&ctx, "uncommitted", None).unwrap();
        let config = runtime.config().unwrap();
        let (path, e) = entries(&config).unwrap().remove(0);
        runtime.build_entry(path, e).await.unwrap();
        runtime.enqueue_job(&ctx, "uncommitted", None).unwrap();
        let queued = entries(&config).unwrap();
        assert_eq!(queued.len(), 2);
        let (path, e) = queued
            .into_iter()
            .find(|(_, e)| e.archive.is_none())
            .unwrap();
        runtime.build_entry(path, e).await.unwrap();
        let queued = entries(&config).unwrap();
        assert_eq!(queued.len(), 1);
        assert!(queued[0].1.archive.is_some());
    }
    #[tokio::test]
    async fn live_jobs_for_removed_or_replaced_worktree_are_dropped_not_retried() {
        for replace in [false, true] {
            let (dir, runtime, ctx) = fixture();
            let store = Arc::new(
                DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                    .await
                    .unwrap(),
            );
            runtime.install_reporter(&store);
            fs::write(ctx.worktree.join("a"), "gone\n").unwrap();
            runtime.enqueue_job(&ctx, "uncommitted", None).unwrap();
            runtime.enqueue_job(&ctx, "task", None).unwrap();
            if replace {
                // The replacement is created while the original still holds
                // its inode, so the filesystem cannot hand the freed inode
                // back to it (tmpfs does) and the identity really changes.
                let original = ctx.worktree.with_extension("replaced");
                fs::rename(&ctx.worktree, &original).unwrap();
                fs::create_dir(&ctx.worktree).unwrap();
                fs::remove_dir_all(&original).unwrap();
            } else {
                fs::remove_dir_all(&ctx.worktree).unwrap();
            }
            let config = runtime.config().unwrap();
            let queued = entries(&config).unwrap();
            assert_eq!(queued.len(), 2);
            for (path, e) in queued {
                runtime.build_entry(path.clone(), e).await.unwrap();
                assert!(pending(&path).is_none(), "build must not be reattempted");
                let terminal: Entry = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                assert!(terminal
                    .terminal_failure
                    .as_ref()
                    .unwrap()
                    .failure_id
                    .ends_with(":capture"));
                runtime
                    .report_queued_failure(&config, &path, &terminal)
                    .await
                    .unwrap();
                assert!(!path.exists());
                assert!(runtime.ready(&path));
            }
            assert!(entries(&config).unwrap().is_empty());
        }
    }
    #[tokio::test]
    async fn commit_job_follows_repository_not_worktree_and_other_failures_retry() {
        let (dir, runtime, ctx) = fixture();
        let config = runtime.config().unwrap();
        let sha = git(&ctx.worktree, &["rev-parse", "HEAD"]);
        let linked = dir.path().join("linked");
        git(
            &ctx.worktree,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "linked",
                linked.to_str().unwrap(),
            ],
        );
        let linked = runtime
            .register(
                "2",
                Some(1),
                Some(Uuid::new_v4()),
                Some(&linked),
                Some("linked"),
                Some("base"),
            )
            .unwrap();
        git(&linked.worktree, &["checkout", "-q", "-b", "elsewhere"]);
        runtime.enqueue_job(&linked, "uncommitted", None).unwrap();
        let (path, e) = entries(&config).unwrap().remove(0);
        assert!(runtime.build_entry(path.clone(), e).await.is_err());
        assert!(pending(&path).is_some());
        remove_entry(&config, &path, &pending(&path).unwrap()).unwrap();
        runtime.commit(&linked, &sha).unwrap();
        fs::remove_dir_all(&linked.worktree).unwrap();
        let (path, e) = entries(&config).unwrap().remove(0);
        runtime.build_entry(path.clone(), e).await.unwrap();
        let (path, built) = entries(&config).unwrap().remove(0);
        assert!(built.archive.is_some());
        remove_entry(&config, &path, &built).unwrap();
        runtime.commit(&ctx, &sha).unwrap();
        fs::remove_dir_all(&ctx.worktree).unwrap();
        let (path, e) = entries(&config).unwrap().remove(0);
        runtime.build_entry(path.clone(), e).await.unwrap();
        assert!(pending(&path).is_none());
        let (terminal_path, terminal) = entries(&config).unwrap().remove(0);
        assert_eq!(terminal_path, path);
        let failure = terminal.terminal_failure.as_ref().unwrap();
        assert_eq!(failure.operation, RuntimeOperation::SnapshotCapture);
        assert_eq!(failure.cause, RuntimeFailureCause::DiskIo);
        assert!(failure.failure_id.ends_with(":capture"));
        let store = Arc::new(
            DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        runtime.install_reporter(&store);
        assert!(runtime
            .report_queued_failure(&config, &path, &terminal)
            .await
            .unwrap());
        let pending = store.pending().await.unwrap().unwrap();
        let envelope: crate::wire::SignalEnvelope = serde_json::from_str(&pending.json).unwrap();
        assert!(matches!(envelope.signal,
            crate::wire::WireSignal::RuntimeOperationFailed(report) if report.failure_id == failure.failure_id));
        assert!(entries(&config).unwrap().is_empty());
    }
    #[tokio::test]
    async fn stale_build_never_drops_a_job_published_meanwhile() {
        let (_dir, runtime, ctx) = fixture();
        fs::write(ctx.worktree.join("a"), "final\n").unwrap();
        runtime.enqueue_job(&ctx, "uncommitted", None).unwrap();
        let config = runtime.config().unwrap();
        let (path, stale) = entries(&config).unwrap().remove(0);
        runtime
            .build_entry(path.clone(), stale.clone())
            .await
            .unwrap();
        let published = fs::read(&path).unwrap();
        fs::remove_dir_all(&ctx.worktree).unwrap();
        runtime.build_entry(path.clone(), stale).await.unwrap();
        assert_eq!(fs::read(&path).unwrap(), published);
        let (_, e) = entries(&config).unwrap().remove(0);
        assert!(config.root.join("queue").join(e.archive.unwrap()).exists());
    }
    #[tokio::test]
    async fn remove_worktree_command_captures_retained_identity_before_unlink() {
        let (_dir, engine, runtime, wt, _incarnation) = retained_owner_fixture();
        engine
            .handle_command(crate::types::Command::RemoveWorktree {
                repo_url: None,
                verified_owner: None,
                worktree_path: wt.to_string_lossy().into_owned(),
                expected_agent_id: None,
                expected_execution_generation: None,
                expected_spawn_incarnation_id: None,
            })
            .await
            .unwrap();
        assert!(!wt.exists());
        assert_two_archives(&runtime);
        assert_owner_retired(&runtime);
    }

    /// An identity-free retry whose artifact cleanup fails after the unlink
    /// has already retired the context.
    #[tokio::test]
    async fn remove_worktree_retires_contexts_before_artifact_cleanup() {
        let (_dir, engine, runtime, wt, _incarnation) = retained_owner_fixture();
        engine
            .fail_next_remove_worktree_artifact_cleanup
            .store(true, Ordering::SeqCst);
        assert!(engine
            .handle_command(crate::types::Command::RemoveWorktree {
                repo_url: None,
                verified_owner: None,
                worktree_path: wt.to_string_lossy().into_owned(),
                expected_agent_id: None,
                expected_execution_generation: None,
                expected_spawn_incarnation_id: None,
            })
            .await
            .is_err());
        assert!(!wt.exists());
        assert_owner_retired(&runtime);
    }

    fn assert_two_archives(runtime: &SnapshotRuntime) {
        let queued = entries(&runtime.config().unwrap()).unwrap();
        assert_eq!(queued.len(), 2);
        assert!(queued.iter().all(|(_, e)| e.archive.is_some()));
    }

    /// No context or mark of agent "1", the only agent of the fixture.
    fn assert_owner_retired(runtime: &SnapshotRuntime) {
        let root = runtime.config().unwrap().root.clone();
        assert!(retained_keys(runtime).is_empty());
        assert!(stored(&root, "contexts").is_empty());
        assert!(stored(&root, "seq").is_empty());
    }

    /// A verified worktree whose agent "1" ran under generation 7, and the
    /// engine that owns it.
    fn retained_owner_fixture() -> (
        tempfile::TempDir,
        crate::engine::RuntimeEngine,
        Arc<SnapshotRuntime>,
        PathBuf,
        Uuid,
    ) {
        let (dir, _runtime, ctx) = fixture();
        let repos = dir.path().join("repos");
        let engine = crate::engine::RuntimeEngine::new().with_repos_dir(Some(repos));
        let stores = engine.repo_store().unwrap();
        let binding = crate::repo::RepoBinding::local(&ctx.worktree).unwrap();
        let layout = stores.provisional(&binding).unwrap();
        let resolved = stores
            .initialize(&layout, &binding, |staged| {
                git2::build::RepoBuilder::new()
                    .bare(true)
                    .clone(binding.endpoint(), &staged.descriptor_path())
                    .unwrap();
                Ok(())
            })
            .unwrap();
        let wt = resolved.layout().worktree_path("1").unwrap();
        git(
            &layout.bare_path(),
            &["worktree", "add", wt.to_str().unwrap(), "main"],
        );
        fs::write(wt.join("a"), "before remove\n").unwrap();
        let runtime = engine.signal_sender().snapshots.clone();
        runtime
            .configure(
                &dir.path().join("runtime"),
                &url::Url::parse("ws://localhost/ws").unwrap(),
                "runtime",
                "key".into(),
                Arc::new(AtomicU64::new(1024 * 1024)),
            )
            .unwrap();
        runtime
            .register(
                "1",
                Some(7),
                Some(ctx.spawn_incarnation_id),
                Some(&wt),
                Some("main"),
                Some("base"),
            )
            .unwrap();
        (dir, engine, runtime, wt, ctx.spawn_incarnation_id)
    }

    fn owner_removal(wt: &Path, generation: u64, incarnation: Uuid) -> crate::types::Command {
        crate::types::Command::RemoveWorktree {
            repo_url: None,
            verified_owner: None,
            worktree_path: wt.to_string_lossy().into_owned(),
            expected_agent_id: Some(crate::types::AgentId::new("1")),
            expected_execution_generation: Some(generation),
            expected_spawn_incarnation_id: Some(incarnation),
        }
    }

    /// Recycle advances the row's generation without a new launch: removal
    /// names generation 8 while the retained context ran under 7.
    #[tokio::test]
    async fn remove_worktree_after_recycle_reports_nothing_and_captures_nothing() {
        let (_dir, engine, runtime, wt, incarnation) = retained_owner_fixture();
        engine
            .handle_command(owner_removal(&wt, 8, incarnation))
            .await
            .unwrap();
        assert!(!wt.exists());
        assert_eq!(runtime.final_capture_probe(), (0, false));
    }

    #[tokio::test]
    async fn remove_worktree_at_the_retained_generation_captures_it() {
        let (_dir, engine, runtime, wt, incarnation) = retained_owner_fixture();
        engine
            .handle_command(owner_removal(&wt, 7, incarnation))
            .await
            .unwrap();
        assert!(!wt.exists());
        assert_two_archives(&runtime);
        assert_eq!(runtime.final_capture_probe(), (2, false));
        assert_owner_retired(&runtime);
    }

    #[tokio::test]
    async fn remove_worktree_naming_an_unretained_incarnation_captures_nothing() {
        let (_dir, engine, runtime, wt, _incarnation) = retained_owner_fixture();
        engine
            .handle_command(owner_removal(&wt, 7, Uuid::new_v4()))
            .await
            .unwrap();
        assert!(!wt.exists());
        assert_eq!(runtime.final_capture_probe(), (0, false));
    }

    /// A genuinely missing context still reaches the control plane scoped to
    /// the execution the removal named.
    #[tokio::test]
    async fn missing_owner_context_reports_at_the_named_execution() {
        let (dir, runtime, ctx) = fixture();
        let store = Arc::new(
            DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        runtime.install_reporter(&store);
        let incarnation = Uuid::new_v4();
        runtime
            .capture_final_owner_snapshot("2", 3, Some(incarnation), &ctx.worktree)
            .await;
        assert_eq!(runtime.final_capture_probe(), (0, true));
        let pending = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(pending) = store.pending().await.unwrap() {
                    return pending;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("missing-context report must be persisted");
        let envelope: crate::wire::SignalEnvelope = serde_json::from_str(&pending.json).unwrap();
        let crate::wire::WireSignal::RuntimeOperationFailed(report) = envelope.signal else {
            panic!("expected RuntimeOperationFailed");
        };
        assert_eq!(report.operation, RuntimeOperation::SnapshotCapture);
        assert!(matches!(
            report.scope,
            RuntimeFailureScope::Execution {
                ref agent_id,
                execution_generation: 3,
                spawn_incarnation_id,
                ..
            } if agent_id.0 == "2" && spawn_incarnation_id == incarnation
        ));
    }
}
