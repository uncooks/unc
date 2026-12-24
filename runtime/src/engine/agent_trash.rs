use super::{
    agent_sessions::{
        providers::{Deletion, DeletionProviders, ProviderError},
        ConversationRecords, Provider, RemovalRecord, RemovalRoot, RemovalScope,
    },
    CleanupRoots, RuntimeEngine,
};
use crate::{agent_env::ProviderHomes, safe_remove::PinnedRoot};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    time::Duration,
};
use tokio::{sync::Notify, time::Instant};
use uuid::Uuid;

const ERROR_RETRY: Duration = Duration::from_secs(60 * 60);
const DEFERRED_RETRY: Duration = Duration::from_secs(24 * 60 * 60);

type FileJob = Box<dyn FnOnce() + Send>;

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
    pub(crate) fn start_agent_trash(&self) -> Option<TrashTask> {
        let roots = self.cleanup_roots.clone()?;
        let records = self.conversation_records()?;
        let files = match TrashFiles::start() {
            Ok(files) => files,
            Err(error) => {
                tracing::error!(%error, "cannot start agent trash file worker");
                return None;
            }
        };
        let wake = self.trash_wake.clone();
        let worker = TrashWorker {
            files,
            roots,
            records,
            homes: crate::agent_env::provider_homes().into_owned(),
            clock: Clock::new(),
        };
        let task = tokio::spawn(worker.run(wake.clone()));
        Some(TrashTask { task, wake })
    }

    pub(super) fn wake_agent_trash(&self) {
        self.trash_wake.changed.notify_one();
    }
}

struct Clock {
    epoch_ms: i64,
    start: Instant,
    #[cfg(test)]
    fixed_wall: Option<i64>,
}

impl Clock {
    fn new() -> Self {
        Self {
            epoch_ms: chrono::Utc::now().timestamp_millis(),
            start: Instant::now(),
            #[cfg(test)]
            fixed_wall: None,
        }
    }

    fn now(&self) -> i64 {
        let wall = chrono::Utc::now().timestamp_millis();
        #[cfg(test)]
        let wall = self.fixed_wall.unwrap_or(wall);
        let monotonic = self
            .epoch_ms
            .saturating_add(i64::try_from(self.start.elapsed().as_millis()).unwrap_or(i64::MAX));
        wall.max(monotonic)
    }

    fn after(&self, delay: Duration) -> i64 {
        self.now().saturating_add(delay.as_millis() as i64)
    }
}

struct TrashWorker {
    files: TrashFiles,
    roots: CleanupRoots,
    records: ConversationRecords,
    homes: ProviderHomes,
    clock: Clock,
}

#[derive(Default)]
struct PassProviders {
    attempted: BTreeSet<Provider>,
    stores: DeletionProviders,
}

impl PassProviders {
    async fn ensure(
        &mut self,
        worker: &TrashWorker,
        provider: Provider,
    ) -> Result<(), ProviderError> {
        if self.attempted.insert(provider) {
            self.stores
                .open(provider, &worker.homes, &worker.files)
                .await?;
        }
        self.stores
            .inventory(provider)
            .map(|_| ())
            .ok_or(ProviderError::Incomplete)
    }

    async fn delete(
        &mut self,
        worker: &TrashWorker,
        removal: Uuid,
        id: &str,
        provider: Option<Provider>,
    ) -> Result<Deletion, ProviderError> {
        if let Some(provider) = provider {
            self.ensure(worker, provider).await?;
        } else {
            let first = DeletionProviders::legacy_first_provider(id)?;
            self.ensure(worker, first).await?;
            if first == Provider::Claude
                && self.stores.legacy_needs_codex(&worker.files, id).await?
            {
                self.ensure(worker, Provider::Codex).await?;
            }
        }
        self.stores
            .delete_claim(
                &worker.files,
                &worker.homes,
                &worker.records,
                removal,
                worker.roots.repos.path(),
                id,
            )
            .await
    }
}

fn search_start(record: &RemovalRecord) -> Option<i64> {
    (record.closed && record.scope == RemovalScope::Agent)
        .then_some(record.cutoff_seconds?)
        .map(|cutoff| cutoff.saturating_mul(1_000))
}

fn next_attempt(record: &RemovalRecord) -> Option<i64> {
    if !record.closed {
        return None;
    }
    if record.ready_to_retire() {
        return Some(record.trash.retire_retry_ms.unwrap_or(0));
    }
    let mut next = (!record.trash.files_done).then_some(record.trash.files_retry_ms.unwrap_or(0));
    if let Some(cutoff) = search_start(record) {
        let dates = record
            .pending_search
            .iter()
            .map(|provider| record.trash.search_retry_ms.get(provider))
            .chain(
                record
                    .conversations
                    .keys()
                    .filter(|id| !record.settled_conversations.contains(*id))
                    .map(|id| record.trash.conversation_retry_ms.get(id)),
            );
        next = next
            .into_iter()
            .chain(dates.map(|date| cutoff.max(date.copied().unwrap_or(0))))
            .min();
    }
    next
}

impl TrashWorker {
    async fn snapshot(&self) -> io::Result<BTreeMap<Uuid, RemovalRecord>> {
        let records = self.records.clone();
        self.files.run(move || records.removal_records()).await?
    }

    async fn edit(
        &self,
        id: Uuid,
        update: impl FnOnce(&mut RemovalRecord) + Send + 'static,
    ) -> io::Result<()> {
        let records = self.records.clone();
        self.files
            .run(move || {
                records.update_removal(id, None, |current| {
                    update(current);
                    Ok(())
                })
            })
            .await?
    }

    async fn run(self, wake: Arc<TrashWake>) {
        loop {
            let final_pass = wake.final_pass.load(Ordering::Acquire);
            let started = self.clock.now();
            let next = match self.pass().await {
                Ok(remaining) => {
                    if final_pass {
                        for (id, record) in &remaining {
                            tracing::warn!(
                                removal = %id,
                                agent_id = %record.agent_id,
                                open = !record.closed,
                                files_pending = !record.trash.files_done,
                                searches_pending = record.pending_search.len(),
                                conversations_pending = record.conversations.len().saturating_sub(record.settled_conversations.len()),
                                "agent trash remains after access revocation"
                            );
                        }
                    }
                    remaining
                        .values()
                        .filter_map(next_attempt)
                        .min()
                        .map(|due| {
                            // Work still due after a pass could not persist progress.
                            if due <= started {
                                Instant::now() + ERROR_RETRY
                            } else {
                                Instant::now()
                                    + Duration::from_millis(
                                        due.saturating_sub(self.clock.now()).max(0) as u64,
                                    )
                            }
                        })
                }
                Err(error) => {
                    tracing::warn!(%error, final_pass, "cannot inventory pending agent trash");
                    Some(Instant::now() + ERROR_RETRY)
                }
            };
            if final_pass {
                return;
            }
            tokio::select! {
                _ = wake.changed.notified() => {}
                _ = async {
                    match next {
                        Some(due) if due > Instant::now() => tokio::time::sleep_until(due).await,
                        Some(_) => {},
                        None => std::future::pending().await,
                    }
                } => {}
            }
        }
    }

    async fn pass(&self) -> io::Result<BTreeMap<Uuid, RemovalRecord>> {
        // Only this pass retires records. A removal that closes concurrently
        // belongs to the next pass and wakes the worker when it completes.
        let now = self.clock.now();
        let initial = self.snapshot().await?;
        let closed: BTreeSet<_> = initial
            .iter()
            .filter_map(|(id, record)| record.closed.then_some(*id))
            .collect();
        for id in &closed {
            let record = &initial[id];
            if !record.trash.files_done
                && record.trash.files_retry_ms.is_none_or(|retry| retry <= now)
            {
                if let Err(error) = self.remove_files(*id, record.clone()).await {
                    tracing::warn!(removal = %id, %error, "cannot persist trash file progress");
                }
            }
        }

        let mut providers = PassProviders::default();
        for provider in Provider::ALL {
            let eligible: BTreeSet<_> = closed
                .iter()
                .copied()
                .filter(|id| {
                    let record = &initial[id];
                    search_start(record).is_some_and(|cutoff| cutoff <= now)
                        && record.pending_search.contains(&provider)
                        && record
                            .trash
                            .search_retry_ms
                            .get(&provider)
                            .is_none_or(|retry| *retry <= now)
                })
                .collect();
            if !eligible.is_empty() {
                if let Err(error) = self.search(&mut providers, provider, &eligible).await {
                    tracing::warn!(?provider, %error, "agent trash conversation search failed");
                    let retry = self.clock.after(ERROR_RETRY);
                    for id in eligible {
                        if let Err(error) = self
                            .edit(id, move |record| {
                                if record.pending_search.contains(&provider) {
                                    record.trash.search_retry_ms.insert(provider, retry);
                                }
                            })
                            .await
                        {
                            tracing::warn!(removal = %id, %error, "cannot persist trash search retry");
                        }
                    }
                }
            }
        }
        for id in closed {
            if search_start(&initial[&id]).is_some_and(|cutoff| cutoff <= now) {
                self.delete_conversations(&mut providers, id, now).await;
            }
            let records = self.records.clone();
            let retired = self
                .files
                .run(move || {
                    if records.removal(id)?.is_some_and(|record| {
                        record.ready_to_retire()
                            && record
                                .trash
                                .retire_retry_ms
                                .is_none_or(|retry| retry <= now)
                    }) {
                        records.retire_removal(id)?;
                    }
                    Ok::<_, io::Error>(())
                })
                .await
                .and_then(std::convert::identity);
            if let Err(error) = retired {
                tracing::warn!(removal = %id, %error, "cannot retire agent trash");
                let retry = self.clock.after(ERROR_RETRY);
                if let Err(error) = self
                    .edit(id, move |record| {
                        record.trash.retire_retry_ms = Some(retry);
                    })
                    .await
                {
                    tracing::warn!(removal = %id, %error, "cannot persist trash retirement retry");
                }
            }
        }
        providers.stores.close().await;
        self.snapshot().await
    }

    async fn remove_files(&self, id: Uuid, record: RemovalRecord) -> io::Result<()> {
        let runtime = self.roots.runtime_private.clone();
        let opencode = self.homes.opencode_data.join("opencode");
        let result = self
            .files
            .run(move || remove_moved_files(&runtime, &opencode, id, &record))
            .await?;
        let retry = if let Err(error) = result {
            tracing::warn!(removal = %id, %error, "cannot remove agent trash files");
            Some(self.clock.after(ERROR_RETRY))
        } else {
            None
        };
        self.edit(id, move |record| {
            record.trash.files_done = retry.is_none();
            record.trash.files_retry_ms = retry;
        })
        .await
    }

    async fn search(
        &self,
        providers: &mut PassProviders,
        provider: Provider,
        eligible: &BTreeSet<Uuid>,
    ) -> Result<(), ProviderError> {
        providers.ensure(self, provider).await?;
        let inventory = providers
            .stores
            .inventory(provider)
            .ok_or(ProviderError::Incomplete)?;
        let records = self.records.clone();
        let repos = self.roots.repos.path().to_owned();
        let eligible = eligible.clone();
        self.files
            .run(move || records.settle_searches(&repos, &inventory, &eligible))
            .await??;
        Ok(())
    }

    async fn delete_conversations(&self, providers: &mut PassProviders, removal: Uuid, now: i64) {
        let mut attempted = BTreeSet::new();
        loop {
            let records = self.records.clone();
            let record = match self.files.run(move || records.removal(removal)).await {
                Ok(Ok(Some(record))) => record,
                Ok(Ok(None)) => return,
                Ok(Err(error)) | Err(error) => {
                    tracing::warn!(%removal, %error, "cannot read trash conversation claims");
                    return;
                }
            };
            // Deleting a parent can add descendants. Reload after every
            // batch, without retrying failures again in the same pass.
            let mut found = false;
            for (id, provider) in record.conversations {
                if record.settled_conversations.contains(&id)
                    || record
                        .trash
                        .conversation_retry_ms
                        .get(&id)
                        .is_some_and(|retry| *retry > now)
                    || !attempted.insert(id.clone())
                {
                    continue;
                }
                found = true;
                let delay = match providers.delete(self, removal, &id, provider).await {
                    Ok(Deletion::Gone) => continue,
                    Ok(Deletion::Deferred) => DEFERRED_RETRY,
                    Err(error) => {
                        tracing::warn!(%removal, conversation = %id, %error, "could not verify conversation deletion");
                        ERROR_RETRY
                    }
                };
                let retry = self.clock.after(delay);
                if let Err(error) = self
                    .edit(removal, move |record| {
                        record.trash.conversation_retry_ms.insert(id, retry);
                    })
                    .await
                {
                    tracing::warn!(%removal, %error, "cannot persist conversation retry");
                }
            }
            if !found {
                return;
            }
        }
    }
}

fn optional<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn remove_moved_files(
    runtime: &PinnedRoot,
    opencode: &Path,
    id: Uuid,
    record: &RemovalRecord,
) -> io::Result<()> {
    let name = id.to_string();
    let mut open_code_trash = None;
    let mut failure = None;
    for (index, movement) in record.moves.iter().enumerate() {
        let result = (|| {
            let is_opencode = movement.source.root == RemovalRoot::OpenCode;
            let (root, trash) = if is_opencode {
                (RemovalRoot::OpenCode, ".unc-trash")
            } else {
                (RemovalRoot::Runtime, ".trash")
            };
            let folder = Path::new(trash).join(&name);
            let leaf = format!("move-{index}");
            if movement.target.root != root || movement.target.path != folder.join(&leaf) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid target in trash record",
                ));
            }
            let parent = if is_opencode {
                if let Some(root) = optional(PinnedRoot::admit(opencode, false))? {
                    open_code_trash = optional(root.child(Path::new(trash), false))?;
                }
                let Some(trash) = &open_code_trash else {
                    return Ok(());
                };
                optional(trash.child(Path::new(&name), false))?
            } else {
                optional(runtime.child(&folder, false))?
            };
            if let Some(parent) = parent {
                let leaf = Path::new(&leaf);
                if let Some(stat) =
                    optional(fs::symlink_metadata(parent.descriptor_path().join(leaf)))?
                {
                    if stat.is_dir() {
                        use std::os::unix::fs::MetadataExt;
                        parent.remove_dir_all_if_identity(leaf, stat.dev(), stat.ino())?;
                    } else {
                        // Only the recorded directory entry is unlinked, even
                        // if the moved agent data is a symlink.
                        optional(
                            rustix::fs::unlinkat(
                                parent.descriptor(),
                                leaf,
                                rustix::fs::AtFlags::empty(),
                            )
                            .map_err(io::Error::from),
                        )?;
                    }
                }
                parent.sync_directory()?;
            }
            Ok(())
        })();
        if let Err(error) = result {
            failure.get_or_insert(error);
        }
    }
    if let Some(error) = failure {
        return Err(error);
    }
    if let Some(trash) = open_code_trash {
        optional(
            rustix::fs::unlinkat(
                trash.descriptor(),
                name.as_str(),
                rustix::fs::AtFlags::REMOVEDIR,
            )
            .map_err(io::Error::from),
        )?;
        trash.sync_directory()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        engine::agent_sessions::{providers::ClaudeInventory, RemovalMove, RemovalPath},
        types::AgentId,
    };

    const SESSION: &str = "11111111-1111-4111-8111-111111111111";

    fn worker(path: &Path) -> TrashWorker {
        let homes = ProviderHomes::from_env(
            |key| match key {
                "XDG_DATA_HOME" => Some(path.join("data").to_string_lossy().into_owned()),
                _ => None,
            },
            path,
            path.join("home"),
        );
        let roots =
            CleanupRoots::admit_with(&path.join("repos"), &homes.claude_config, &homes.codex_home)
                .unwrap();
        let records = ConversationRecords::new(roots.runtime_private.clone());
        records.import_legacy(&[]).unwrap();
        TrashWorker {
            files: TrashFiles::start().unwrap(),
            roots,
            records,
            homes,
            clock: Clock::new(),
        }
    }

    fn set_record(worker: &TrashWorker, id: Uuid, record: RemovalRecord) {
        worker
            .records
            .update_removal(id, Some(record), |_| Ok(()))
            .unwrap();
    }

    fn movement(id: Uuid, index: usize, source: RemovalRoot) -> RemovalMove {
        let (root, directory) = match source {
            RemovalRoot::OpenCode => (source, ".unc-trash"),
            _ => (RemovalRoot::Runtime, ".trash"),
        };
        RemovalMove {
            source: RemovalPath {
                root: source,
                path: "17".into(),
            },
            target: RemovalPath {
                root,
                path: Path::new(directory)
                    .join(id.to_string())
                    .join(format!("move-{index}")),
            },
        }
    }

    fn write_claude_session(worker: &TrashWorker) -> std::path::PathBuf {
        let project = worker.homes.claude_config.join("projects/example");
        fs::create_dir_all(&project).unwrap();
        let transcript = project.join(format!("{SESSION}.jsonl"));
        fs::write(
            &transcript,
            format!(
                "{}\n",
                serde_json::json!({
                    "sessionId": SESSION,
                    "cwd": worker.roots.worktrees.path().join("repo/17"),
                    "timestamp": "2023-01-01T00:00:00Z",
                    "type": "user"
                })
            ),
        )
        .unwrap();
        transcript
    }

    #[tokio::test]
    async fn remove_agent_moves_then_trash_deletes_and_a_restart_can_use_the_new_session() {
        use crate::engine::agent_sessions::providers::CompleteInventory;
        use crate::types::Command;
        let dir = tempfile::tempdir().unwrap();
        let mut worker = worker(dir.path());
        let repos = worker.roots.repos.path().to_owned();
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        worker.records = engine.conversation_records().unwrap();
        worker.records.import_legacy(&[]).unwrap();
        let agent = AgentId::new("17");
        worker
            .records
            .started(&agent, Provider::Claude, SESSION, true, None)
            .await
            .unwrap();
        let transcript = write_claude_session(&worker);
        fs::create_dir(worker.roots.agents.path().join("17")).unwrap();
        fs::write(worker.roots.agents.path().join("17/agent-output"), "data").unwrap();

        let answer = engine
            .handle_command(Command::RemoveAgent {
                agent_id: agent.clone(),
            })
            .await
            .unwrap();
        assert_eq!(answer.unwrap(), serde_json::json!({"done": true}));
        assert!(!worker.roots.agents.path().join("17").exists());
        assert!(transcript.exists());
        let records = worker.snapshot().await.unwrap();
        assert_eq!(records.len(), 1);
        let (id, record) = records.first_key_value().unwrap();
        assert!(record.closed && record.conversations.contains_key(SESSION));
        assert!(record.moves.iter().all(|movement| {
            worker
                .roots
                .runtime_private
                .path()
                .join(&movement.target.path)
                .exists()
        }));

        // The fixture only owns a Claude store. Model the other two providers'
        // successful empty searches without invoking host provider binaries.
        for provider in [Provider::Codex, Provider::Opencode] {
            worker
                .records
                .settle_searches(
                    &repos,
                    &CompleteInventory::new(provider),
                    &BTreeSet::from([*id]),
                )
                .unwrap();
        }
        let new_id = "22222222-2222-4222-8222-222222222222";
        worker
            .records
            .started(&agent, Provider::Claude, new_id, true, None)
            .await
            .unwrap();
        let new_transcript = transcript.with_file_name(format!("{new_id}.jsonl"));
        fs::write(
            &new_transcript,
            serde_json::json!({
                "sessionId": new_id, "cwd": worker.roots.worktrees.path().join("repo/17"),
                "timestamp": "2023-01-01T00:00:00Z", "type": "user"
            })
            .to_string(),
        )
        .unwrap();

        assert!(worker.pass().await.unwrap().is_empty());
        assert!(!transcript.exists());
        assert!(new_transcript.exists());
        assert_eq!(
            fs::read_dir(worker.roots.runtime_private.path().join(".trash"))
                .unwrap()
                .count(),
            0
        );
        drop((engine, worker));
        let restarted = RuntimeEngine::new().with_repos_dir(Some(repos));
        let reopened = restarted.conversation_records().unwrap();
        assert!(!reopened.is_given_up(SESSION).unwrap());
        assert_eq!(reopened.current(&agent).unwrap().unwrap().id, new_id);
    }

    #[tokio::test]
    async fn recovers_after_provider_deletion_before_settlement() {
        let dir = tempfile::tempdir().unwrap();
        let worker = worker(dir.path());
        let transcript = write_claude_session(&worker);
        let id = Uuid::new_v4();
        let mut record = RemovalRecord::new(&AgentId::new("17"));
        record.scope = RemovalScope::Agent;
        record.closed = true;
        record.cutoff_seconds = Some(worker.clock.now() / 1_000);
        record
            .conversations
            .insert(SESSION.into(), Some(Provider::Claude));
        set_record(&worker, id, record);
        let provider = ClaudeInventory::open(&worker.homes).unwrap();
        assert_eq!(
            provider
                .delete(&worker.records, id, worker.roots.repos.path(), SESSION)
                .unwrap(),
            Deletion::Gone
        );
        assert!(!transcript.exists());
        assert!(worker
            .records
            .removal(id)
            .unwrap()
            .unwrap()
            .settled_conversations
            .is_empty());
        assert!(worker.records.is_given_up(SESSION).unwrap());

        let reopened = TrashWorker {
            records: ConversationRecords::new(worker.roots.runtime_private.clone()),
            ..worker
        };
        reopened.records.import_legacy(&[]).unwrap();
        assert!(reopened.pass().await.unwrap().is_empty());
        assert!(!reopened.records.is_given_up(SESSION).unwrap());
    }

    #[tokio::test]
    async fn interrupted_file_pass_resumes_but_checkout_keeps_its_session_and_open_records() {
        let dir = tempfile::tempdir().unwrap();
        let worker = worker(dir.path());
        let agent = AgentId::new("17");
        worker
            .records
            .started(&agent, Provider::Claude, SESSION, true, None)
            .await
            .unwrap();
        let transcript = write_claude_session(&worker);
        let id = Uuid::new_v4();
        let open = Uuid::new_v4();
        let mut closed = RemovalRecord::new(&agent);
        closed.closed = true;
        closed.moves = vec![
            movement(id, 0, RemovalRoot::Worktrees),
            movement(id, 1, RemovalRoot::Agents),
        ];
        let remaining = worker
            .roots
            .runtime_private
            .path()
            .join(&closed.moves[1].target.path);
        let live = worker.roots.runtime_private.path().join("17");
        fs::create_dir_all(&live).unwrap();
        set_record(&worker, id, closed);
        fs::create_dir(&remaining).unwrap();
        fs::write(remaining.join("output"), "data").unwrap();
        let mut unfinished = RemovalRecord::new(&AgentId::new("19"));
        unfinished
            .moves
            .push(movement(open, 0, RemovalRoot::Runtime));
        let untouched = worker
            .roots
            .runtime_private
            .path()
            .join(&unfinished.moves[0].target.path);
        set_record(&worker, open, unfinished);
        fs::create_dir(&untouched).unwrap();

        let records = worker.pass().await.unwrap();
        assert_eq!(records.keys().copied().collect::<Vec<_>>(), [open]);
        assert!(!remaining.exists());
        assert!(untouched.exists());
        assert!(live.exists());
        assert!(transcript.exists());
        assert_eq!(worker.records.current(&agent).unwrap().unwrap().id, SESSION);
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
        let worker = worker(dir.path());
        let id = Uuid::new_v4();
        let mut record = RemovalRecord::new(&AgentId::new("17"));
        record.closed = true;
        record.moves.push(movement(id, 0, RemovalRoot::Agents));
        let target = worker
            .roots
            .runtime_private
            .path()
            .join(&record.moves[0].target.path);
        set_record(&worker, id, record);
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
        assert!(worker.pass().await.unwrap().is_empty());
        assert_eq!(reclaimer.calls.load(Ordering::SeqCst), 1);
        assert!(!target.exists());
    }

    #[tokio::test(start_paused = true)]
    async fn an_idle_worker_retries_a_failed_folder_at_its_persisted_hour() {
        let dir = tempfile::tempdir().unwrap();
        let mut worker = worker(dir.path());
        worker.clock.fixed_wall = Some(worker.clock.epoch_ms);
        let id = Uuid::new_v4();
        let mut record = RemovalRecord::new(&AgentId::new("17"));
        record.closed = true;
        record.moves.push(movement(id, 0, RemovalRoot::OpenCode));
        let target = worker
            .homes
            .opencode_data
            .join("opencode")
            .join(&record.moves[0].target.path);
        fs::create_dir_all(target.parent().unwrap().parent().unwrap()).unwrap();
        fs::write(target.parent().unwrap(), "cannot treat this as a directory").unwrap();
        set_record(&worker, id, record);
        let other_id = Uuid::new_v4();
        let mut other = RemovalRecord::new(&AgentId::new("18"));
        other.closed = true;
        set_record(&worker, other_id, other);
        let wake = Arc::new(TrashWake::default());
        let now = worker.clock.now();
        let records = worker.records.clone();
        let fresh = ConversationRecords::new(worker.roots.runtime_private.clone());
        let mut task = TrashTask {
            task: tokio::spawn(worker.run(wake.clone())),
            wake,
        };
        // Yield without letting a paused clock advance itself past the timer.
        let limit = std::time::Instant::now() + Duration::from_secs(5);
        let retry = loop {
            assert!(
                std::time::Instant::now() < limit,
                "first pass did not finish"
            );
            if let Some(retry) = records
                .removal(id)
                .unwrap()
                .and_then(|r| r.trash.files_retry_ms)
            {
                if records.removal(other_id).unwrap().is_none() {
                    break retry;
                }
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(retry, now + ERROR_RETRY.as_millis() as i64);
        assert_eq!(
            fresh.removal(id).unwrap().unwrap().trash.files_retry_ms,
            Some(retry)
        );
        fs::remove_file(target.parent().unwrap()).unwrap();
        fs::create_dir_all(&target).unwrap();
        tokio::time::advance(ERROR_RETRY - Duration::from_secs(1)).await;
        assert!(target.exists());
        assert!(records.removal(id).unwrap().is_some());
        tokio::time::advance(Duration::from_secs(1)).await;
        let limit = std::time::Instant::now() + Duration::from_secs(5);
        while records.removal(id).unwrap().is_some() {
            assert!(
                std::time::Instant::now() < limit,
                "idle retry did not finish"
            );
            tokio::task::yield_now().await;
        }
        assert!(!target.parent().unwrap().exists());
        task.finish().await;
    }
}
