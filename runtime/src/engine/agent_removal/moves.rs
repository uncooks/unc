use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read, Seek};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use tokio::{sync::Mutex, time::Instant};
use uuid::Uuid;

use super::{
    file_executor, AgentId, ClaimedWorkspaces, Incomplete, RemovalDeadline, RuntimeEngine, Scope,
};
use crate::blocking::BlockingExecutor;
use crate::engine::{
    agent_sessions::{
        ConversationRecords, RemovalMove, RemovalPath, RemovalRecord, RemovalRegistration,
        RemovalRoot,
    },
    CleanupRoots,
};
use crate::safe_remove::PinnedRoot;
use crate::timing::{run_with_deadline, LOCAL_GIT_TIMEOUT};
use crate::ws_client::{
    ArchivedCheckoutLocation, ExitedAgentRecord, SessionExecution, SessionLocator, SessionRepo,
};

const REPOSITORY_LOCK_WAIT_LIMIT: Duration = Duration::from_secs(10);
const MAX_BACKLINK_BYTES: u64 = 16 * 1024;
const MAX_SNAPSHOT_CONFIG_BYTES: u64 = 1024 * 1024;

impl RuntimeEngine {
    async fn preserve_checkout_for_export(
        &self,
        roots: &CleanupRoots,
        agent: &AgentId,
        checkouts: &[PathBuf],
        kept: Option<&str>,
        deadline: RemovalDeadline,
    ) -> Result<(), Incomplete> {
        let Some(store) = self.signal_tx.durable_store() else {
            return Ok(());
        };
        deadline.check(agent, "read checkout export evidence")?;
        let failed = |error: io::Error| {
            tracing::error!(agent_id = %agent, %error, "could not preserve the kept checkout session");
            Incomplete::Blocked("The runtime could not save the kept session's export details.")
        };
        let locator = store
            .session_locator(agent.0.clone())
            .await
            .map_err(failed)?;
        let mut exits: Vec<_> = self
            .exited_agents
            .read()
            .await
            .values()
            .filter(|r| r.agent_id == agent.0 && !r.review_reservation)
            .cloned()
            .collect();
        if let Ok(Some(park)) = store.legacy_review(agent.0.clone()).await {
            if !exits.contains(&park) {
                exits.push(park);
            }
        }
        exits.sort_by_key(|r| {
            std::cmp::Reverse((
                r.execution_generation.unwrap_or_default(),
                r.ordinal.unwrap_or_default(),
            ))
        });
        let known = kept.map(str::to_owned).or_else(|| {
            exits
                .iter()
                .find_map(|r| r.live_session_facts.session_id.clone())
        });
        let usable = locator.as_ref().is_some_and(|l| {
            (known.is_none() || l.session_id == known)
                && (l.archived_checkout.is_some()
                    || (l.session_id.is_some()
                        && l.execution
                            .as_ref()
                            .and_then(|e| e.cwd.as_ref())
                            .is_some_and(|cwd| Path::new(cwd).is_absolute())))
        });
        if usable {
            return Ok(());
        }
        let execution = store
            .session_execution(agent.0.clone())
            .await
            .map_err(failed)?;
        let execution = execution.filter(|e| {
            e.cwd.as_ref().is_some_and(|p| Path::new(p).is_absolute())
                && !exits.iter().any(|r| {
                    exact_session_exit(r, e)
                        && r.live_session_facts
                            .session_id
                            .as_ref()
                            .is_some_and(|session| Some(session) != known.as_ref())
                })
        });
        let exit = exits
            .iter()
            .find(|r| {
                r.live_session_facts.session_id == known
                    && execution.as_ref().is_none_or(|e| exact_session_exit(r, e))
            })
            .cloned();
        let workspace = if let Some(execution) = &execution {
            Some(ArchivedCheckoutLocation {
                cwd: execution.cwd.clone().unwrap(),
                repo: execution.repo.clone(),
            })
        } else {
            let roots = roots.clone();
            let paths = checkouts.to_vec();
            let agent_id = agent.clone();
            let evidence = exit.clone();
            move_io(
                agent,
                deadline,
                "verify checkout export address",
                move || {
                    Ok(verified_export_workspace(
                        &roots,
                        &agent_id,
                        paths,
                        evidence.as_ref(),
                    ))
                },
            )
            .await?
        };
        let Some(workspace) = workspace else {
            tracing::info!(agent_id = %agent, "no verified checkout address to preserve for export");
            return Ok(());
        };
        let generation = execution
            .as_ref()
            .map(|e| e.key.generation)
            .or_else(|| exit.as_ref().and_then(|r| r.execution_generation))
            .unwrap_or_default();
        deadline.check(agent, "save checkout export address")?;
        store
            .persist_checkout_removal_locator(SessionLocator {
                agent_id: agent.0.clone(),
                revision: Uuid::new_v4(),
                generation,
                ordinal: exit.as_ref().and_then(|r| r.ordinal).unwrap_or_default(),
                git: workspace.repo.is_some(),
                cwd: None,
                rollout: exit
                    .as_ref()
                    .and_then(|r| r.live_session_facts.codex_rollout.clone()),
                session_id: known,
                execution,
                archived_checkout: Some(workspace),
            })
            .await
            .map_err(failed)
    }

    pub(super) async fn move_agent_data(
        &self,
        agent: &AgentId,
        scope: Scope,
        workspace: &ClaimedWorkspaces,
        deadline: RemovalDeadline,
    ) -> Result<Option<super::RetainedCheckoutSession>, Incomplete> {
        let (Some(roots), Some(records)) =
            (self.cleanup_roots.clone(), self.conversation_records())
        else {
            return Ok(None);
        };
        let open = {
            let records = records.clone();
            let id = agent.clone();
            move_io(agent, deadline, "find open removal record", move || {
                records.open_removal(&id)
            })
            .await?
        };

        let kept_session = if scope == Scope::Checkout
            && open
                .as_ref()
                .is_none_or(|(_, r)| r.scope == Scope::Checkout)
        {
            let session = self.retained_checkout_session(agent, deadline).await?;
            self.preserve_checkout_for_export(
                &roots,
                agent,
                &workspace.checkouts,
                session.as_ref().map(|s| s.id.as_str()),
                deadline,
            )
            .await?;
            session
        } else {
            None
        };
        self.settle_removal_service_records(agent, deadline).await?;

        let (disk, removal_id, record) = {
            let records = records.clone();
            let roots = roots.clone();
            let agent_id = agent.clone();
            let checkouts = workspace.checkouts.clone();
            move_io(agent, deadline, "record agent data moves", move || {
                let (id, mut record) =
                    open.unwrap_or_else(|| (Uuid::new_v4(), RemovalRecord::new(&agent_id)));
                if scope == Scope::Agent {
                    record.scope = Scope::Agent;
                }
                let providers = crate::agent_env::provider_homes();
                let disk = MoveDisk::open(
                    roots,
                    record.scope,
                    &providers.opencode_data.join("opencode"),
                )?;
                disk.discover_moves(id, &mut record, checkouts, deadline)?;
                if record.scope == Scope::Checkout
                    && record.moves.is_empty()
                    && record.registrations.is_empty()
                {
                    return Ok((disk, None, record));
                }
                if record.scope == Scope::Agent {
                    records.give_up_journal(id, &mut record)?;
                } else {
                    records.update_removal(id, Some(record.clone()), |current| {
                        *current = record.clone();
                        Ok(())
                    })?;
                }
                Ok((disk, Some(id), record))
            })
            .await?
        };
        let Some(id) = removal_id else {
            self.retire_removed_workspace(agent, false, deadline)
                .await?;
            return Ok(kept_session);
        };

        let mut buckets = BTreeSet::new();
        for entry in &record.moves {
            if entry.source.root == RemovalRoot::Worktrees {
                if let Some(bucket) = entry
                    .source
                    .path
                    .components()
                    .next()
                    .and_then(|b| b.as_os_str().to_str())
                {
                    buckets.insert(bucket.to_owned());
                }
            }
        }
        buckets.extend(record.registrations.iter().map(|r| r.bucket.clone()));
        let mut locks = Vec::new();
        for bucket in buckets {
            deadline.check(agent, "find repository lock")?;
            locks.push(RepositoryLock {
                mutex: roots.repo_locks.try_lock_normalized(&bucket).await,
                bucket,
            });
        }
        let full = record.scope == Scope::Agent;
        let old_cutoff = record.cutoff_seconds;
        RecordedMove {
            disk,
            id,
            record,
            records: records.clone(),
            locks,
        }
        .run(agent, deadline, file_executor())
        .await?;
        self.retire_removed_workspace(agent, full, deadline).await?;
        if full {
            let cutoff = if let Some(cutoff) = old_cutoff {
                cutoff
            } else {
                let records = records.clone();
                move_io(agent, deadline, "save search cutoff", move || {
                    records.update_removal(id, None, |r| {
                        Ok(r.schedule_search(chrono::Utc::now().timestamp_millis()))
                    })
                })
                .await?
            };
            await_search_cutoff(agent, deadline, cutoff).await?;
        }
        move_io(agent, deadline, "close removal record", move || {
            records.update_removal(id, None, |r| {
                r.closed = true;
                Ok(())
            })
        })
        .await?;
        Ok(kept_session)
    }

    async fn retire_removed_workspace(
        &self,
        agent: &AgentId,
        full: bool,
        deadline: RemovalDeadline,
    ) -> Result<(), Incomplete> {
        deadline.check(agent, "retire workspace ownership")?;
        if let Some(store) = self.signal_tx.durable_store() {
            let remaining = store.retire_removed_agent_workspace(agent.0.clone(), full).await.map_err(|error| {
                tracing::error!(agent_id = %agent, %error, "could not retire removed workspace ownership");
                Incomplete::Blocked("The runtime could not clear the removed workspace's ownership.")
            })?;
            let mut exits = self.exited_agents.write().await;
            exits.retain(|key, _| &key.agent_id != agent);
            for record in remaining {
                exits.insert(
                    crate::engine::CleanupExecutionKey {
                        agent_id: agent.clone(),
                        execution_generation: record.execution_generation,
                        spawn_incarnation_id: record.spawn_incarnation_id,
                    },
                    record,
                );
            }
        }
        self.workspace_identities.write().await.remove(agent);
        Ok(())
    }
}

fn exact_session_exit(record: &ExitedAgentRecord, execution: &SessionExecution) -> bool {
    record.agent_id == execution.key.agent_id
        && record.execution_generation == Some(execution.key.generation)
        && record.spawn_incarnation_id == Some(execution.key.incarnation)
}

fn verified_export_workspace(
    roots: &CleanupRoots,
    agent: &AgentId,
    checkouts: Vec<PathBuf>,
    exit: Option<&ExitedAgentRecord>,
) -> Option<ArchivedCheckoutLocation> {
    let qualify = |cwd: PathBuf| -> io::Result<ArchivedCheckoutLocation> {
        let scratch = roots.agents.path().join(&agent.0).join("scratch");
        let cwd_text = cwd
            .to_str()
            .ok_or_else(|| io::Error::other("checkout path is not UTF-8"))?
            .to_owned();
        if cwd.canonicalize()? != cwd {
            return Err(io::Error::other("checkout path is not canonical"));
        }
        let repo = if cwd == scratch {
            roots
                .agents
                .child(&Path::new(&agent.0).join("scratch"), false)?;
            None
        } else {
            let bucket = cwd
                .parent()
                .and_then(Path::file_name)
                .and_then(OsStr::to_str)
                .ok_or_else(|| io::Error::other("checkout has no Git store bucket"))?;
            let resolved = roots
                .repo_store
                .lookup_bucket(bucket)?
                .ok_or_else(|| io::Error::other("checkout has no recorded Git repository"))?;
            if resolved.layout().worktree_path(&agent.0)? != cwd {
                return Err(io::Error::other(
                    "checkout is outside its recorded Git repository",
                ));
            }
            roots.repo_store.open_workspace(&resolved, &cwd)?;
            Some(SessionRepo {
                endpoint_key: resolved.marker().endpoint_key.clone(),
                owner: resolved.marker().owner.clone(),
            })
        };
        Ok(ArchivedCheckoutLocation {
            cwd: cwd_text,
            repo,
        })
    };
    if let Some(exit) = exit {
        let root = if exit.bare_repo.is_some() {
            &roots.worktrees
        } else {
            &roots.agents
        };
        if let Some(path) = exit.worktree.as_ref() {
            let cwd = root.path().join(&path.relative);
            if crate::engine::session_paths::witness_path(roots, exit, &cwd).is_ok() {
                if let Ok(workspace) = qualify(cwd) {
                    return Some(workspace);
                }
            }
        }
    }
    let scratch = roots.agents.path().join(&agent.0).join("scratch");
    let mut verified = checkouts.into_iter().chain([scratch]).filter_map(|path| {
        qualify(path.clone()).map_err(|error| {
            tracing::debug!(agent_id = %agent, path = %path.display(), %error, "checkout does not provide export evidence");
        }).ok()
    });
    let first = verified.next();
    if verified.next().is_some() {
        None
    } else {
        first
    }
}

async fn await_search_cutoff(
    agent: &AgentId,
    deadline: RemovalDeadline,
    cutoff: i64,
) -> Result<(), Incomplete> {
    loop {
        deadline.check(agent, "wait for conversation search cutoff")?;
        let remain = cutoff
            .saturating_mul(1_000)
            .saturating_sub(chrono::Utc::now().timestamp_millis());
        if remain <= 0 {
            return Ok(());
        }
        let until = tokio::time::Instant::now() + Duration::from_millis(remain as u64);
        tokio::time::sleep_until(until.min(deadline.0)).await;
    }
}

async fn move_io<T: Send + 'static>(
    agent: &AgentId,
    deadline: RemovalDeadline,
    phase: &'static str,
    job: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, Incomplete> {
    move_io_on(file_executor(), agent, deadline, phase, job).await
}

async fn move_io_on<T: Send + 'static>(
    executor: &BlockingExecutor,
    agent: &AgentId,
    deadline: RemovalDeadline,
    phase: &'static str,
    job: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, Incomplete> {
    deadline.check(agent, phase)?;
    let result = executor
        .run(move || {
            check_time(deadline)?;
            job()
        })
        .await
        .map_err(io::Error::other)
        .and_then(|result| result);
    result.map_err(|error| {
        if error.kind() == io::ErrorKind::WouldBlock {
            tracing::debug!(agent_id = %agent, phase, %error, "agent removal is busy");
            Incomplete::Busy
        } else if error.kind() == io::ErrorKind::TimedOut {
            tracing::error!(agent_id = %agent, phase, %error, "agent removal deadline elapsed");
            Incomplete::Busy
        } else {
            tracing::error!(agent_id = %agent, phase, %error, "could not move agent data");
            Incomplete::Blocked("The runtime could not move the agent's files.")
        }
    })
}

fn check_time(deadline: RemovalDeadline) -> io::Result<()> {
    if tokio::time::Instant::now() >= deadline.0 {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(())
}

struct RepositoryLock {
    bucket: String,
    mutex: Arc<Mutex<()>>,
}

enum ApplyOutcome {
    Applied,
    RepositoryBusy(usize),
}

struct RecordedMove {
    disk: MoveDisk,
    id: Uuid,
    record: RemovalRecord,
    records: ConversationRecords,
    locks: Vec<RepositoryLock>,
}

impl RecordedMove {
    async fn run(
        self,
        agent: &AgentId,
        deadline: RemovalDeadline,
        executor: &BlockingExecutor,
    ) -> Result<(), Incomplete> {
        let this = Arc::new(self);
        let mut wait_left = REPOSITORY_LOCK_WAIT_LIMIT;
        loop {
            let job = this.clone();
            let outcome = move_io_on(
                executor,
                agent,
                deadline,
                "move agent data and unregister checkouts",
                move || job.try_apply(deadline),
            )
            .await?;
            let ApplyOutcome::RepositoryBusy(index) = outcome else {
                return Ok(());
            };
            let repo = &this.locks[index];
            let started = Instant::now();
            let until = (started + wait_left).min(deadline.0);
            #[cfg(test)]
            tests::report_repository_wait(agent, &repo.bucket);
            // The async wait learns that the lock is free; only the file job
            // may hold it while changing the checkout or Git registration.
            if started < until {
                if let Ok(guard) = tokio::time::timeout_at(until, repo.mutex.lock()).await {
                    drop(guard);
                    let now = Instant::now();
                    if now < until {
                        wait_left -= now - started;
                        continue;
                    }
                }
            }
            tracing::info!(agent_id = %agent, repository = %repo.bucket, "agent removal repository lock wait expired");
            return Err(Incomplete::Busy);
        }
    }

    fn try_apply(&self, deadline: RemovalDeadline) -> io::Result<ApplyOutcome> {
        {
            let mut guards = Vec::with_capacity(self.locks.len());
            for (index, repo) in self.locks.iter().enumerate() {
                let Ok(guard) = repo.mutex.clone().try_lock_owned() else {
                    return Ok(ApplyOutcome::RepositoryBusy(index));
                };
                guards.push(guard);
            }
            self.disk.apply(self.id, &self.record, deadline)?;
        }
        if let Some(epoch) = self.record.released_journal {
            self.records
                .journal_moved(&AgentId::new(&self.record.agent_id), epoch)?;
        }
        Ok(ApplyOutcome::Applied)
    }
}

struct MoveDisk {
    roots: CleanupRoots,
    opencode: Option<PinnedRoot>,
}

impl MoveDisk {
    fn open(roots: CleanupRoots, scope: Scope, opencode: &Path) -> io::Result<Self> {
        let opencode = if scope == Scope::Agent {
            optional(PinnedRoot::admit(opencode, false))?
        } else {
            None
        };
        Ok(Self { roots, opencode })
    }

    fn discover_moves(
        &self,
        id: Uuid,
        record: &mut RemovalRecord,
        checkouts: Vec<PathBuf>,
        deadline: RemovalDeadline,
    ) -> io::Result<()> {
        let agent = record.agent_id.clone();
        let leaf = Path::new(&agent);
        for (root, path) in [(RemovalRoot::Agents, leaf), (RemovalRoot::Runtime, leaf)] {
            self.add_if_present(
                id,
                record,
                RemovalPath {
                    root,
                    path: path.into(),
                },
                deadline,
            )?;
        }
        for checkout in checkouts {
            let relative = checkout
                .strip_prefix(self.roots.worktrees.path())
                .map_err(io::Error::other)?;
            self.add_if_present(
                id,
                record,
                RemovalPath {
                    root: RemovalRoot::Worktrees,
                    path: relative.into(),
                },
                deadline,
            )?;
        }
        for registration in self.registrations(&agent, deadline)? {
            if !record.registrations.contains(&registration) {
                record.registrations.push(registration);
            }
        }
        if record.scope == Scope::Agent {
            self.add_if_present(
                id,
                record,
                RemovalPath {
                    root: RemovalRoot::Runtime,
                    path: Path::new(".sessions").join(leaf),
                },
                deadline,
            )?;
            for path in self.snapshot_stores(&agent, &record.registrations, deadline)? {
                self.add_if_present(
                    id,
                    record,
                    RemovalPath {
                        root: RemovalRoot::OpenCode,
                        path,
                    },
                    deadline,
                )?;
            }
        }
        Ok(())
    }

    fn add_if_present(
        &self,
        id: Uuid,
        record: &mut RemovalRecord,
        source: RemovalPath,
        deadline: RemovalDeadline,
    ) -> io::Result<()> {
        check_time(deadline)?;
        if !self.exists(&source)? {
            return Ok(());
        }
        for prior in record
            .moves
            .iter()
            .rev()
            .filter(|entry| entry.source == source)
        {
            if !self.exists(&prior.target)? {
                return Ok(());
            }
        }
        let (root, folder) = if source.root == RemovalRoot::OpenCode {
            (RemovalRoot::OpenCode, ".unc-trash")
        } else {
            (RemovalRoot::Runtime, ".trash")
        };
        let path = Path::new(folder)
            .join(id.to_string())
            .join(format!("move-{}", record.moves.len()));
        record.moves.push(RemovalMove {
            source,
            target: RemovalPath { root, path },
        });
        // A newly observed source belongs to this removal and needs a fresh cutoff.
        record.cutoff_seconds = None;
        Ok(())
    }

    fn root(&self, root: RemovalRoot) -> io::Result<&PinnedRoot> {
        match root {
            RemovalRoot::Worktrees => Ok(&self.roots.worktrees),
            RemovalRoot::Agents => Ok(&self.roots.agents),
            RemovalRoot::Runtime => Ok(&self.roots.runtime_private),
            RemovalRoot::OpenCode => self.opencode.as_ref().ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "OpenCode data root is absent")
            }),
        }
    }

    fn exists(&self, entry: &RemovalPath) -> io::Result<bool> {
        let (parent, name) = parent_and_name(&entry.path)?;
        let Some(parent) = optional(self.root(entry.root).and_then(|root| child(root, parent)))?
        else {
            return Ok(false);
        };
        Ok(optional(fs::symlink_metadata(parent.descriptor_path().join(name)))?.is_some())
    }

    fn apply(&self, id: Uuid, record: &RemovalRecord, deadline: RemovalDeadline) -> io::Result<()> {
        for (index, entry) in record.moves.iter().enumerate() {
            check_time(deadline)?;
            self.validate_source(record, &entry.source)?;
            self.move_entry(id, index, entry)?;
        }
        for registration in &record.registrations {
            check_time(deadline)?;
            if registration.name.components().count() != 1
                || !matches!(
                    registration.name.components().next(),
                    Some(Component::Normal(_))
                )
                || !self.owns_checkout(&record.agent_id, &registration.checkout)
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid Git registration in removal record",
                ));
            }
            self.unregister(registration)?;
        }
        for entry in &record.moves {
            check_time(deadline)?;
            if self.exists(&entry.source)? {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "new data appeared at a removal source",
                ));
            }
        }
        Ok(())
    }

    fn validate_source(&self, record: &RemovalRecord, source: &RemovalPath) -> io::Result<()> {
        parent_and_name(&source.path)?;
        let leaf = Path::new(&record.agent_id);
        let valid = match source.root {
            RemovalRoot::Agents => source.path == leaf,
            RemovalRoot::Runtime => {
                source.path == leaf
                    || (record.scope == Scope::Agent
                        && source.path == Path::new(".sessions").join(leaf))
            }
            RemovalRoot::Worktrees => {
                source.path.components().count() == 2
                    && source.path.file_name() == Some(leaf.as_os_str())
            }
            RemovalRoot::OpenCode => {
                record.scope == Scope::Agent
                    && source.path.starts_with("snapshot")
                    && source.path.components().count() == 3
            }
        };
        if !valid {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid removal source",
            ));
        }
        Ok(())
    }

    fn move_entry(&self, id: Uuid, index: usize, entry: &RemovalMove) -> io::Result<()> {
        let (expected_root, expected_dir) = if entry.source.root == RemovalRoot::OpenCode {
            (RemovalRoot::OpenCode, ".unc-trash")
        } else {
            (RemovalRoot::Runtime, ".trash")
        };
        if entry.target.root != expected_root
            || entry.target.path
                != Path::new(expected_dir)
                    .join(id.to_string())
                    .join(format!("move-{index}"))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid removal move target",
            ));
        }
        let (source_dir, source_name) = parent_and_name(&entry.source.path)?;
        let source_root = self.root(entry.source.root)?;
        let source = optional(child(source_root, source_dir))?;
        let found = match &source {
            Some(source) => optional(fs::symlink_metadata(
                source.descriptor_path().join(source_name),
            ))?
            .is_some(),
            None => false,
        };
        let (target_dir, target_name) = parent_and_name(&entry.target.path)?;
        let target_root = self.root(expected_root)?;
        let target = if found || self.exists(&entry.target)? {
            let trash = target_root.child(Path::new(expected_dir), true)?;
            let target = target_root.child(target_dir, true)?;
            target_root.sync_directory()?;
            trash.sync_directory()?;
            target
        } else {
            return Ok(());
        };
        if found
            && optional(fs::symlink_metadata(
                target.descriptor_path().join(target_name),
            ))?
            .is_none()
        {
            source
                .as_ref()
                .unwrap()
                .move_entry_to(source_name, &target, target_name)
                .map_err(|error| {
                    io::Error::new(
                        error.kind(),
                        format!(
                            "rename {} into {}: {error}",
                            source_root.path().join(&entry.source.path).display(),
                            target_root.path().join(&entry.target.path).display()
                        ),
                    )
                })?;
        }
        // Repeat both syncs even when the rename is already visible.
        target.sync_directory()?;
        if let Some(parent) = source {
            parent.sync_directory()?;
        }
        Ok(())
    }

    fn registrations(
        &self,
        agent: &str,
        deadline: RemovalDeadline,
    ) -> io::Result<Vec<RemovalRegistration>> {
        let mut found = Vec::new();
        scan_store_entries(&self.roots.repos, agent, deadline, |entry| {
            let os_name = entry.file_name();
            let Some(bucket) = os_name
                .to_str()
                .and_then(|s| s.strip_suffix(".git"))
                .filter(|s| super::super::is_safe_filename(s))
            else {
                return Ok(());
            };
            if !entry.file_type()?.is_dir() {
                return Ok(());
            }
            let Some(bare) = self.roots.repo_store.bare(bucket)? else {
                return Ok(());
            };
            let Some(registrations) = optional(bare.child(Path::new("worktrees"), false))? else {
                return Ok(());
            };
            scan_store_entries(&registrations, agent, deadline, |entry| {
                if !entry.file_type()?.is_dir() {
                    return Ok(());
                }
                let name = PathBuf::from(entry.file_name());
                let Some(dir) = optional(registrations.child(&name, false))? else {
                    return Ok(());
                };
                let Some(checkout) = registration_checkout(&dir)? else {
                    return Ok(());
                };
                if self.owns_checkout(agent, &checkout) {
                    found.push(RemovalRegistration {
                        bucket: bucket.into(),
                        name,
                        checkout,
                        identity: dir.identity()?,
                    });
                }
                Ok(())
            })
        })?;
        Ok(found)
    }

    fn owns_checkout(&self, agent: &str, checkout: &Path) -> bool {
        let Some(relative) = checkout.strip_prefix(self.roots.repos.path()).ok() else {
            return false;
        };
        let mut parts = relative.components();
        match parts.next().map(|c| c.as_os_str().to_str()) {
            Some(Some("worktrees")) => {
                parts.next().is_some()
                    && parts.next().is_some_and(|p| p.as_os_str() == agent)
                    && parts.next().is_none()
            }
            Some(Some("agents")) => {
                parts.next().is_some_and(|p| p.as_os_str() == agent)
                    && parts.next().is_some_and(|p| p.as_os_str() == "scratch")
            }
            _ => false,
        }
    }

    fn unregister(&self, registration: &RemovalRegistration) -> io::Result<()> {
        let Some(bare) = self.roots.repo_store.bare(&registration.bucket)? else {
            return Ok(());
        };
        let Some(root) = optional(bare.child(Path::new("worktrees"), false))? else {
            return Ok(());
        };
        if let Some(dir) = optional(root.child(&registration.name, false))? {
            if dir.identity()? == registration.identity
                && registration_checkout(&dir)?.as_ref() == Some(&registration.checkout)
            {
                root.remove_private_dir_if_identity(&registration.name, registration.identity)?;
            }
        }
        if root.directory_identity(&registration.name)? == Some(registration.identity) {
            return Err(io::Error::other(format!(
                "Git registration still present: {}",
                root.path().join(&registration.name).display()
            )));
        }
        root.sync_directory()
    }

    fn snapshot_stores(
        &self,
        agent: &str,
        registrations: &[RemovalRegistration],
        deadline: RemovalDeadline,
    ) -> io::Result<Vec<PathBuf>> {
        let Some(opencode) = &self.opencode else {
            return Ok(Vec::new());
        };
        let Some(snapshots) = optional(opencode.child(Path::new("snapshot"), false))? else {
            return Ok(Vec::new());
        };
        let mut found = Vec::new();
        scan_store_entries(&snapshots, agent, deadline, |project| {
            if !project.file_type()?.is_dir() {
                return Ok(());
            }
            let name = PathBuf::from(project.file_name());
            let Some(project) = optional(snapshots.child(&name, false))? else {
                return Ok(());
            };
            scan_store_entries(&project, agent, deadline, |store| {
                if !store.file_type()?.is_dir() {
                    return Ok(());
                }
                let leaf = PathBuf::from(store.file_name());
                let Some(store) = optional(project.child(&leaf, false))? else {
                    return Ok(());
                };
                if let Some(checkout) = snapshot_worktree(&store, agent, deadline)? {
                    let managed = checkout.starts_with(self.roots.worktrees.path())
                        && self.owns_checkout(agent, &checkout);
                    let scratch = self.roots.agents.path().join(agent).join("scratch");
                    if managed
                        || checkout == scratch
                        || registrations.iter().any(|r| r.checkout == checkout)
                    {
                        found.push(Path::new("snapshot").join(&name).join(leaf));
                    }
                }
                Ok(())
            })
        })?;
        Ok(found)
    }
}

/// Discovery needs positive evidence. An invalid entry cannot authorize a
/// move or unregister, and does not invalidate evidence from other stores.
fn scan_store_entries(
    root: &PinnedRoot,
    agent: &str,
    deadline: RemovalDeadline,
    mut inspect: impl FnMut(fs::DirEntry) -> io::Result<()>,
) -> io::Result<()> {
    check_time(deadline)?;
    for entry in fs::read_dir(root.descriptor_path())? {
        check_time(deadline)?;
        let (path, result) = match entry {
            Ok(entry) => (root.path().join(entry.file_name()), inspect(entry)),
            Err(error) => (root.path().to_path_buf(), Err(error)),
        };
        if let Err(error) = result {
            check_time(deadline)?;
            tracing::warn!(agent_id = agent, path = %path.display(), %error, "skipping unreadable entry during removal discovery");
        }
    }
    check_time(deadline)
}

fn parent_and_name(path: &Path) -> io::Result<(&Path, &OsStr)> {
    if !path.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid relative move path",
        ));
    }
    path.parent()
        .zip(path.file_name())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "move path has no leaf"))
}

fn child(root: &PinnedRoot, path: &Path) -> io::Result<PinnedRoot> {
    if path.as_os_str().is_empty() {
        Ok(root.clone())
    } else {
        root.child(path, false)
    }
}

fn optional<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        result => result.map(Some),
    }
}

/// A backlink (absolute or relative to its registration) must name a .git file.
fn registration_checkout(dir: &PinnedRoot) -> io::Result<Option<PathBuf>> {
    let Some(file) = optional(dir.open_regular(Path::new("gitdir")))? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    file.take(MAX_BACKLINK_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BACKLINK_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Git registration backlink is too long",
        ));
    }
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(&bytes);
    let path = dir.path().join(OsStr::from_bytes(bytes));
    if path.file_name() != Some(OsStr::new(".git")) {
        return Ok(None);
    }
    Ok(path.parent().map(lexical_path))
}

fn snapshot_worktree(
    store: &PinnedRoot,
    agent: &str,
    deadline: RemovalDeadline,
) -> io::Result<Option<PathBuf>> {
    let Some(mut config) = optional(store.open_regular(Path::new("config")))? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    (&mut config)
        .take(MAX_SNAPSHOT_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SNAPSHOT_CONFIG_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "OpenCode snapshot config is too large",
        ));
    }
    // Managed worktree paths include the literal agent id.
    if !bytes
        .windows(agent.len())
        .any(|part| part == agent.as_bytes())
    {
        return Ok(None);
    }
    config.rewind()?;
    check_time(deadline)?;
    let output = run_with_deadline(
        Command::new("git")
            .args([
                "config",
                "--no-includes",
                "--file",
                "-",
                "--get",
                "core.worktree",
            ])
            .stdin(Stdio::from(config))
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
        LOCAL_GIT_TIMEOUT.min(
            deadline
                .0
                .saturating_duration_since(tokio::time::Instant::now()),
        ),
    )?;
    match output.status.code() {
        Some(0) => {
            let bytes = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
            let path = Path::new(OsStr::from_bytes(bytes));
            Ok((!bytes.is_empty()).then(|| lexical_path(&store.path().join(path))))
        }
        Some(1) => Ok(None),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "invalid OpenCode snapshot config at {}",
                store.path().display()
            ),
        )),
    }
}

fn lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            _ => out.push(part),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        blocking::{DelayGate, ReleaseGateOnDrop},
        engine::agent_sessions::Provider,
        types::Command as RuntimeCommand,
    };
    use std::cell::RefCell;
    use tokio::{sync::mpsc, task::JoinHandle};

    type RepositoryWait = (AgentId, String);

    thread_local! {
        static REPOSITORY_WAITS: RefCell<Option<mpsc::UnboundedSender<RepositoryWait>>> =
            const { RefCell::new(None) };
    }

    pub(super) fn report_repository_wait(agent: &AgentId, bucket: &str) {
        REPOSITORY_WAITS.with_borrow(|sender| {
            if let Some(sender) = sender {
                let _ = sender.send((agent.clone(), bucket.to_owned()));
            }
        });
    }

    fn repository_waits() -> mpsc::UnboundedReceiver<RepositoryWait> {
        let (sender, receiver) = mpsc::unbounded_channel();
        REPOSITORY_WAITS.set(Some(sender));
        receiver
    }

    async fn wait_for_repository<T: std::fmt::Debug>(
        waits: &mut mpsc::UnboundedReceiver<RepositoryWait>,
        task: &mut JoinHandle<T>,
    ) -> RepositoryWait {
        tokio::select! {
            result = task => panic!("removal answered before waiting for a repository: {result:?}"),
            wait = waits.recv() => wait.unwrap(),
        }
    }

    fn checkout_removal(engine: &RuntimeEngine, agent: &AgentId) -> JoinHandle<serde_json::Value> {
        let engine = engine.clone();
        let agent = agent.clone();
        tokio::spawn(async move { engine.remove_agent_data(agent, Scope::Checkout).await })
    }

    fn fixture() -> (tempfile::TempDir, RuntimeEngine) {
        let dir = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(dir.path().join("repos")));
        engine
            .conversation_records()
            .unwrap()
            .import_legacy(&[])
            .unwrap();
        (dir, engine)
    }

    fn deadline() -> RemovalDeadline {
        RemovalDeadline(tokio::time::Instant::now() + super::super::REMOVAL_TIME_LIMIT)
    }

    #[tokio::test]
    async fn both_scopes_wait_for_legacy_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let repos = dir.path().join("repos");
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        let files = repos.join("agents/123");
        fs::create_dir(&files).unwrap();
        let agent = AgentId::new("123");
        for scope in [Scope::Checkout, Scope::Agent] {
            let result = engine.remove_agent_data(agent.clone(), scope).await;
            assert_eq!(
                result,
                serde_json::json!({"done": false, "retrySoon": true})
            );
            assert!(files.is_dir());
            assert!(engine
                .conversation_records()
                .unwrap()
                .removal_records()
                .unwrap()
                .is_empty());
        }
    }

    #[tokio::test]
    async fn startup_recovery_unblocks_removal_and_preserves_known_session_with_no_exit() {
        let dir = tempfile::tempdir().unwrap();
        let repos = dir.path().join("repos");
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        let records = engine.conversation_records().unwrap();
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open_for_runtime(
                dir.path(),
                "01TEST00000000000000000000",
                dir.path().join("codex"),
                Some(records.clone()),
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
        for with_execution in [true, false] {
            let agent = AgentId::new(if with_execution { "123" } else { "124" });
            let scratch = repos.join("agents").join(&agent.0).join("scratch");
            fs::create_dir_all(&scratch).unwrap();
            records
                .started(&agent, Provider::Claude, "kept", true, None)
                .await
                .unwrap();
            if with_execution {
                let inc = Uuid::new_v4();
                engine
                    .begin_session_attempt(&agent, "1", Some(1), Some(inc))
                    .await
                    .unwrap();
                engine
                    .record_session_cwd(&agent, "1", Some(1), Some(inc), None, &scratch)
                    .await
                    .unwrap();
            }
            let result = engine
                .remove_agent_data(agent.clone(), Scope::Checkout)
                .await;
            assert_eq!(result["done"], true);
            assert_eq!(result["session"]["id"], "kept");
            assert!(!scratch.exists());
            let locator = store.session_locator(agent.0).await.unwrap().unwrap();
            assert_eq!(locator.execution.is_some(), with_execution);
            assert_eq!(Path::new(&locator.archived_checkout.unwrap().cwd), scratch);
            assert_eq!(locator.session_id.as_deref(), Some("kept"));
        }
        let unknown = AgentId::new("125");
        let result = engine
            .remove_agent_data(unknown.clone(), Scope::Checkout)
            .await;
        assert_eq!(result, serde_json::json!({"done": true}));
        assert!(store.session_locator(unknown.0).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn open_checkout_record_resumes_and_upgrades_after_a_partial_move() {
        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let agent = AgentId::new("123");
        let checkout = repos.join("worktrees/store/123");
        let private = repos.join("runtime/123");
        let artifacts = repos.join("agents/123");
        for path in [&checkout, &private, &artifacts] {
            fs::create_dir_all(path).unwrap();
            fs::write(path.join("marker"), "first").unwrap();
        }
        let roots = engine.cleanup_roots.clone().unwrap();
        let records = engine.conversation_records().unwrap();
        records
            .started(&agent, Provider::Claude, "kept", true, None)
            .await
            .unwrap();
        let disk = MoveDisk::open(roots, Scope::Checkout, dir.path()).unwrap();
        let id = Uuid::new_v4();
        let mut record = RemovalRecord::new(&agent);
        disk.discover_moves(id, &mut record, vec![checkout.clone()], deadline())
            .unwrap();
        records
            .update_removal(id, Some(record.clone()), |_| Ok(()))
            .unwrap();

        // Simulate exit after a rename, with the remaining moves only in the record.
        disk.move_entry(id, 0, &record.moves[0]).unwrap();
        assert!(!artifacts.exists());
        fs::create_dir(&artifacts).unwrap();
        fs::write(artifacts.join("marker"), "second").unwrap();
        drop((records, disk, engine));
        let reopened = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        let records = reopened.conversation_records().unwrap();
        records.import_legacy(&[]).unwrap();

        let result = reopened
            .handle_command(RuntimeCommand::RemoveAgent {
                agent_id: agent.clone(),
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, serde_json::json!({"done": true}));
        assert!(!checkout.exists() && !private.exists() && !artifacts.exists());
        let installed = records.removal_records().unwrap();
        assert_eq!(installed.len(), 1);
        let done = &installed[&id];
        assert!(done.closed);
        assert_eq!(done.scope, Scope::Agent);
        assert!(done.conversations.contains_key("kept"));
        assert!(done.cutoff_seconds.unwrap() <= chrono::Utc::now().timestamp());
        let artifact_moves: Vec<_> = done
            .moves
            .iter()
            .filter(|m| m.source.root == RemovalRoot::Agents)
            .collect();
        assert_eq!(artifact_moves.len(), 2);
        for (m, expected) in artifact_moves.into_iter().zip(["first", "second"]) {
            let data = repos.join("runtime").join(&m.target.path).join("marker");
            assert_eq!(fs::read_to_string(data).unwrap(), expected);
        }
    }

    fn git(path: &Path, args: &[&OsStr]) {
        use crate::timing::DeadlineCommand;
        let output = Command::new("git")
            .arg("-C")
            .arg(path)
            .args(args)
            .deadline_output(LOCAL_GIT_TIMEOUT)
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn staged_registration(bare: &Path, checkout: &Path, branch: &str) -> PathBuf {
        let repo = git2::Repository::init_bare(bare).unwrap();
        let signer = git2::Signature::now("test", "test@example.org").unwrap();
        let tree = repo
            .find_tree(repo.index().unwrap().write_tree().unwrap())
            .unwrap();
        repo.commit(Some("HEAD"), &signer, &signer, "seed", &tree, &[])
            .unwrap();
        fs::create_dir_all(checkout.parent().unwrap()).unwrap();
        git(
            bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                OsStr::new("-b"),
                OsStr::new(branch),
                checkout.as_os_str(),
            ],
        );
        let pointer = fs::read_to_string(checkout.join(".git")).unwrap();
        PathBuf::from(pointer.trim_end().strip_prefix("gitdir: ").unwrap())
    }

    #[tokio::test]
    async fn removal_unregisters_locked_and_linked_checkouts_without_pruning_others() {
        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let agent = AgentId::new("123");
        let bare = repos.join("one.git");
        let checkout = repos.join("worktrees/one/123");
        let reg = staged_registration(&bare, &checkout, "feature");
        let linked_bare = repos.join("two.git");
        let linked = repos.join("agents/123/scratch/deps/linked");
        let linked_reg = staged_registration(&linked_bare, &linked, "linked");
        let neighbor = repos.join("worktrees/one/124");
        git(
            &bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                OsStr::new("--detach"),
                neighbor.as_os_str(),
            ],
        );
        git(
            &bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("lock"),
                checkout.as_os_str(),
            ],
        );
        git(
            &linked_bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("lock"),
                linked.as_os_str(),
            ],
        );
        let result = engine.remove_agent_data(agent, Scope::Checkout).await;
        assert_eq!(result, serde_json::json!({"done": true}));
        assert!(!checkout.exists() && !reg.exists() && !linked.exists() && !linked_reg.exists());
        assert!(neighbor.join(".git").is_file());
        git(
            &bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                checkout.as_os_str(),
                OsStr::new("feature"),
            ],
        );
        assert!(checkout.join(".git").is_file());
    }

    #[tokio::test]
    async fn removal_skips_unreadable_foreign_repositories_and_overlong_backlinks() {
        use std::os::unix::fs::symlink;

        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let bare = repos.join("one.git");
        let agent = AgentId::new("123");
        let checkout = repos.join("worktrees/one/123");
        let registration = staged_registration(&bare, &checkout, "feature");
        let unknown = bare.join("worktrees/unknown");
        fs::create_dir(&unknown).unwrap();
        let oversized = vec![b'x'; MAX_BACKLINK_BYTES as usize + 1];
        fs::write(unknown.join("gitdir"), &oversized).unwrap();

        let foreign = repos.join("foreign.git");
        let foreign_data = dir.path().join("foreign-registrations");
        fs::create_dir(&foreign).unwrap();
        fs::create_dir(&foreign_data).unwrap();
        fs::write(foreign_data.join("keep"), "foreign").unwrap();
        // The scan refuses to follow an unpinned worktrees folder.
        symlink(&foreign_data, foreign.join("worktrees")).unwrap();

        let result = engine.remove_agent_data(agent, Scope::Checkout).await;
        assert_eq!(result, serde_json::json!({"done": true}));
        assert!(!checkout.exists() && !registration.exists());
        assert_eq!(fs::read(unknown.join("gitdir")).unwrap(), oversized);
        assert_eq!(
            fs::read_link(foreign.join("worktrees")).unwrap(),
            foreign_data
        );
        assert_eq!(
            fs::read_to_string(foreign_data.join("keep")).unwrap(),
            "foreign"
        );
    }

    #[tokio::test]
    async fn unregister_failure_keeps_the_open_removal_and_retry_finishes_it() {
        use std::os::unix::fs::symlink;
        let (dir, engine) = fixture();
        let roots = engine.cleanup_roots.clone().unwrap();
        let repos = roots.repos.path().to_path_buf();
        let id = Uuid::new_v4();
        let agent = AgentId::new("123");
        let checkout = repos.join("worktrees/one/123");
        let registration = staged_registration(&repos.join("one.git"), &checkout, "feature");
        let disk = MoveDisk::open(roots, Scope::Checkout, dir.path()).unwrap();
        let records = engine.conversation_records().unwrap();
        let mut record = RemovalRecord::new(&agent);
        disk.discover_moves(id, &mut record, vec![checkout.clone()], deadline())
            .unwrap();
        records
            .update_removal(id, Some(record), |_| Ok(()))
            .unwrap();
        let parked = dir.path().join("registration-backup");
        fs::rename(&registration, &parked).unwrap();
        symlink(&parked, &registration).unwrap();

        let first = engine
            .remove_agent_data(agent.clone(), Scope::Checkout)
            .await;
        assert_eq!(first["done"], false);
        assert!(!checkout.exists());
        assert!(!records.removal(id).unwrap().unwrap().closed);
        assert!(parked.is_dir());
        let moved = repos
            .join("runtime/.trash")
            .join(id.to_string())
            .join("move-0");
        assert!(moved.is_dir());
        engine.start_agent_trash().unwrap().finish().await;
        assert!(
            moved.is_dir(),
            "the worker must leave open removal files in place"
        );
        assert!(!records.removal(id).unwrap().unwrap().closed);
        fs::remove_file(&registration).unwrap();
        fs::rename(parked, &registration).unwrap();
        let second = engine.remove_agent_data(agent, Scope::Checkout).await;
        assert_eq!(second, serde_json::json!({"done": true}));
        assert!(records.removal(id).unwrap().unwrap().closed);
        assert!(!registration.exists());
    }

    #[tokio::test]
    async fn simultaneous_removals_in_one_repository_all_finish_on_the_first_command() {
        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let bare = repos.join("one.git");
        let mut paths = Vec::new();
        let lock = engine
            .cleanup_roots
            .as_ref()
            .unwrap()
            .repo_locks
            .acquire_normalized("one")
            .await;
        let mut waits = repository_waits();
        let mut commands = tokio::task::JoinSet::new();
        for n in 1..=8 {
            let agent = AgentId::new(n.to_string());
            let checkout = repos.join("worktrees/one").join(&agent.0);
            let reg = if n == 1 {
                staged_registration(&bare, &checkout, "feature")
            } else {
                detached_registration(&bare, &checkout)
            };
            paths.push((checkout, reg));
            let engine = engine.clone();
            commands.spawn(async move { engine.remove_agent_data(agent, Scope::Checkout).await });
        }
        let mut waiting = BTreeSet::new();
        for _ in 1..=8 {
            tokio::select! {
                early = commands.join_next() => panic!("removal answered with the lock held: {early:?}"),
                wait = waits.recv() => {
                    let (agent, bucket) = wait.unwrap();
                    assert_eq!(bucket, "one");
                    assert!(waiting.insert(agent.0));
                }
            }
        }
        drop(lock);
        while let Some(answer) = commands.join_next().await {
            assert_eq!(answer.unwrap(), serde_json::json!({"done": true}));
        }
        for (checkout, reg) in paths {
            assert!(!checkout.exists() && !reg.exists());
        }
    }

    fn detached_registration(bare: &Path, checkout: &Path) -> PathBuf {
        git(
            bare,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                OsStr::new("--detach"),
                checkout.as_os_str(),
            ],
        );
        let pointer = fs::read_to_string(checkout.join(".git")).unwrap();
        PathBuf::from(pointer.trim_end().strip_prefix("gitdir: ").unwrap())
    }

    #[tokio::test]
    async fn removals_wait_for_a_same_repository_operation_without_holding_file_workers() {
        let (_dir, engine) = fixture();
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let repos = roots.repos.path();
        let bare = repos.join("one.git");
        let agent = AgentId::new("123");
        let second = AgentId::new("124");
        let other = AgentId::new("125");
        let checkout = repos.join("worktrees/one/123");
        let second_checkout = repos.join("worktrees/one/124");
        let sibling = repos.join("worktrees/one/126");
        let other_checkout = repos.join("worktrees/two/125");
        let registration = staged_registration(&bare, &checkout, "feature");
        let second_registration = detached_registration(&bare, &second_checkout);
        let other_registration =
            staged_registration(&repos.join("two.git"), &other_checkout, "other");

        let repository = roots.repo_locks.acquire_normalized("one").await;
        let mut waits = repository_waits();
        let mut first = checkout_removal(&engine, &agent);
        assert_eq!(
            wait_for_repository(&mut waits, &mut first).await,
            (agent.clone(), "one".into())
        );
        let mut second_command = checkout_removal(&engine, &second);
        assert_eq!(
            wait_for_repository(&mut waits, &mut second_command).await,
            (second, "one".into())
        );
        assert!(checkout.exists() && registration.exists());
        assert!(second_checkout.exists() && second_registration.exists());

        // Both file workers must be available to run jobs while removals wait on Git.
        tokio::select! {
            early = &mut first => panic!("first removal answered while Git held the lock: {early:?}"),
            early = &mut second_command => panic!("second removal answered while Git held the lock: {early:?}"),
            result = engine.remove_agent_data(other, Scope::Checkout) => {
                assert_eq!(result, serde_json::json!({"done": true}));
            }
        }
        assert!(!other_checkout.exists() && !other_registration.exists());
        detached_registration(&bare, &sibling);
        drop(repository);
        for answer in [first.await.unwrap(), second_command.await.unwrap()] {
            assert_eq!(answer, serde_json::json!({"done": true}));
        }
        assert!(sibling.join(".git").is_file());
        assert!(!checkout.exists() && !registration.exists());
        assert!(!second_checkout.exists() && !second_registration.exists());
    }

    #[tokio::test(start_paused = true)]
    async fn removal_leaves_the_checkout_in_place_behind_a_same_repository_operation() {
        let (dir, engine) = fixture();
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let repos = dir.path().join("repos");
        let agent = AgentId::new("123");
        let checkout = repos.join("worktrees/one/123");
        let linked = repos.join("agents/123/scratch/linked");
        let registration = staged_registration(&repos.join("one.git"), &checkout, "feature");
        let linked_registration = staged_registration(&repos.join("two.git"), &linked, "linked");
        let first = roots.repo_locks.acquire_normalized("one").await;
        let _held = roots.repo_locks.acquire_normalized("two").await;
        // Keep virtual time under test control even when all file workers are busy.
        let clock_gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(clock_gate.clone());
        let clock = tokio::task::spawn_blocking({
            let gate = clock_gate.clone();
            move || gate.wait()
        });
        clock_gate.wait_for_entries(1).await;
        let mut waits = repository_waits();
        let mut command = checkout_removal(&engine, &agent);
        assert_eq!(
            wait_for_repository(&mut waits, &mut command).await,
            (agent.clone(), "one".into())
        );
        let started = Instant::now();
        tokio::time::advance(REPOSITORY_LOCK_WAIT_LIMIT / 2).await;
        drop(first);
        assert_eq!(
            wait_for_repository(&mut waits, &mut command).await,
            (agent.clone(), "two".into())
        );
        // A later contested repository shares the first one's wait budget.
        tokio::time::advance(REPOSITORY_LOCK_WAIT_LIMIT / 2 - Duration::from_secs(1)).await;
        assert!(!command.is_finished());
        tokio::time::advance(Duration::from_secs(1)).await;
        clock_gate.release();
        clock.await.unwrap();
        assert_eq!(
            command.await.unwrap(),
            serde_json::json!({"done": false, "retrySoon": true})
        );
        let elapsed = started.elapsed();
        assert!(elapsed >= REPOSITORY_LOCK_WAIT_LIMIT, "{elapsed:?}");
        assert!(
            elapsed <= REPOSITORY_LOCK_WAIT_LIMIT + Duration::from_millis(1),
            "{elapsed:?}"
        );
        for path in [checkout, registration, linked, linked_registration] {
            assert!(path.exists(), "missing {}", path.display());
        }
        let (_, open) = engine
            .conversation_records()
            .unwrap()
            .open_removal(&agent)
            .unwrap()
            .unwrap();
        assert!(!open.closed);
        assert_eq!(open.registrations.len(), 2);
    }

    #[tokio::test]
    async fn a_move_queued_for_file_workers_does_not_hold_the_repository_lock() {
        let (dir, engine) = fixture();
        let roots = engine.cleanup_roots.clone().unwrap();
        let bare = dir.path().join("repos/one.git");
        let checkout = dir.path().join("repos/worktrees/one/123");
        let registration = staged_registration(&bare, &checkout, "feature");
        let agent = AgentId::new("123");
        let records = engine.conversation_records().unwrap();
        let id = Uuid::new_v4();
        let disk = MoveDisk::open(roots.clone(), Scope::Checkout, dir.path()).unwrap();
        let mut record = RemovalRecord::new(&agent);
        disk.discover_moves(id, &mut record, vec![checkout.clone()], deadline())
            .unwrap();
        records
            .update_removal(id, Some(record.clone()), |_| Ok(()))
            .unwrap();
        let lock = roots.repo_locks.try_lock_normalized("one").await;
        let sibling = lock.clone().lock_owned().await;

        let executor = BlockingExecutor::new(2);
        let mut waits = repository_waits();
        let mut command = tokio::spawn({
            let executor = executor.clone();
            let lock = lock.clone();
            async move {
                RecordedMove {
                    disk,
                    id,
                    record,
                    records,
                    locks: vec![RepositoryLock {
                        bucket: "one".into(),
                        mutex: lock,
                    }],
                }
                .run(&agent, deadline(), &executor)
                .await
                .is_ok()
            }
        });
        let (agent, bucket) = wait_for_repository(&mut waits, &mut command).await;
        assert_eq!((agent.0.as_str(), bucket.as_str()), ("123", "one"));

        let gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(gate.clone());
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let gate = gate.clone();
                tokio::spawn(executor.run(move || gate.wait()))
            })
            .collect();
        gate.wait_for_entries(2).await;
        drop(sibling);
        // Wait for the retried job to queue, then take the lock before a worker is free.
        while executor.waiting() == 0 {
            assert!(!command.is_finished());
            tokio::task::yield_now().await;
        }
        let operation = lock
            .try_lock_owned()
            .expect("a queued move must not hold Git's lock");
        assert!(checkout.exists() && registration.exists());
        drop(operation);
        gate.release();
        for worker in workers {
            worker.await.unwrap().unwrap();
        }
        assert!(command.await.unwrap());
        assert!(!checkout.exists() && !registration.exists());
    }

    #[tokio::test]
    async fn closed_removal_never_answers_a_new_run_at_the_same_path() {
        let (dir, engine) = fixture();
        let repos = dir.path().join("repos");
        let agent = AgentId::new("123");
        let path = repos.join("worktrees/store/123");
        for bytes in ["first", "second"] {
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("marker"), bytes).unwrap();
            let result = engine
                .remove_agent_data(agent.clone(), Scope::Checkout)
                .await;
            assert_eq!(result, serde_json::json!({"done": true}));
            assert!(!path.exists());
        }
        let found = engine
            .conversation_records()
            .unwrap()
            .removal_records()
            .unwrap();
        assert_eq!(found.len(), 2);
        let mut markers = BTreeSet::new();
        for record in found.values() {
            assert!(record.closed);
            let target = &record.moves[0].target.path;
            markers.insert(
                fs::read_to_string(repos.join("runtime").join(target).join("marker")).unwrap(),
            );
        }
        assert_eq!(
            markers,
            BTreeSet::from(["first".to_owned(), "second".to_owned()])
        );
    }

    #[tokio::test]
    async fn full_removal_gives_up_the_conversation_after_a_closed_checkout_removal() {
        let (dir, engine) = fixture();
        let agent = AgentId::new("123");
        let records = engine.conversation_records().unwrap();
        records
            .started(&agent, Provider::Opencode, "retained", true, None)
            .await
            .unwrap();
        fs::create_dir_all(dir.path().join("repos/agents/123/scratch")).unwrap();
        let checkout = engine
            .remove_agent_data(agent.clone(), Scope::Checkout)
            .await;
        assert_eq!(checkout["session"]["id"], "retained");
        assert!(records.current(&agent).unwrap().is_some());
        let done = engine.remove_agent_data(agent.clone(), Scope::Agent).await;
        assert_eq!(done, serde_json::json!({"done": true}));
        assert!(records.current(&agent).unwrap().is_none());
        let entries = records.removal_records().unwrap();
        assert_eq!(entries.len(), 2);
        let full = entries.values().find(|r| r.scope == Scope::Agent).unwrap();
        assert!(full.closed);
        assert_eq!(full.conversations["retained"], Some(Provider::Opencode));
        assert!(full.pending_search.contains(&Provider::Opencode));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn unmovable_checkout_is_not_deleted_or_acknowledged() {
        use std::os::unix::fs::MetadataExt;
        let (dir, engine) = fixture();
        let Ok(other_device) = tempfile::tempdir_in("/dev/shm") else {
            return;
        };
        if fs::metadata(dir.path()).unwrap().dev()
            == fs::metadata(other_device.path()).unwrap().dev()
        {
            return;
        }
        let mut roots = engine.cleanup_roots.clone().unwrap();
        roots.worktrees = PinnedRoot::admit(other_device.path(), false).unwrap();
        let checkout = roots.worktrees.path().join("one/123");
        fs::create_dir_all(&checkout).unwrap();
        fs::write(checkout.join("keep"), "files").unwrap();
        let disk = MoveDisk::open(roots, Scope::Checkout, dir.path()).unwrap();
        let agent = AgentId::new("123");
        let id = Uuid::new_v4();
        let mut record = RemovalRecord::new(&agent);
        disk.discover_moves(id, &mut record, vec![checkout.clone()], deadline())
            .unwrap();
        let records = engine.conversation_records().unwrap();
        records
            .update_removal(id, Some(record.clone()), |_| Ok(()))
            .unwrap();
        assert!(disk.apply(id, &record, deadline()).is_err());
        assert_eq!(fs::read_to_string(checkout.join("keep")).unwrap(), "files");
        assert!(!records.removal(id).unwrap().unwrap().closed);
    }

    #[test]
    fn opencode_snapshot_moves_only_with_its_exact_old_checkout_and_on_its_volume() {
        let (dir, engine) = fixture();
        let cross = tempfile::tempdir_in("/dev/shm")
            .or_else(|_| tempfile::tempdir())
            .unwrap();
        let roots = engine.cleanup_roots.clone().unwrap();
        let opencode = cross.path().join("opencode");
        let checkout = roots.worktrees.path().join("bucket/123");
        let unrelated = roots.worktrees.path().join("bucket/123-similar");
        let old = opencode.join("snapshot/project/old");
        let other = opencode.join("snapshot/project/other");
        let broken = opencode.join("snapshot/project/broken");
        let unrelated_broken = opencode.join("snapshot/project/unrelated-broken");
        for (store, worktree) in [(&old, checkout), (&other, unrelated)] {
            fs::create_dir_all(store).unwrap();
            fs::write(
                store.join("config"),
                format!("[core]\nworktree = {}\n", worktree.display()),
            )
            .unwrap();
        }
        fs::create_dir(&broken).unwrap();
        fs::create_dir(&unrelated_broken).unwrap();
        // A substring match is not ownership evidence, nor is a broken config.
        let broken_config = "[core\nworktree = /other/1234\n";
        let unrelated_config = "[core\nworktree = /other/789\n";
        fs::write(broken.join("config"), broken_config).unwrap();
        fs::write(unrelated_broken.join("config"), unrelated_config).unwrap();
        let broken_store = PinnedRoot::admit(&broken, false).unwrap();
        let unrelated_store = PinnedRoot::admit(&unrelated_broken, false).unwrap();
        assert!(snapshot_worktree(&broken_store, "123", deadline()).is_err());
        assert!(snapshot_worktree(&unrelated_store, "123", deadline())
            .unwrap()
            .is_none());
        let disk = MoveDisk::open(roots, Scope::Agent, &opencode).unwrap();
        let id = Uuid::new_v4();
        let mut record = RemovalRecord::new(&AgentId::new("123"));
        record.scope = Scope::Agent;
        disk.discover_moves(id, &mut record, Vec::new(), deadline())
            .unwrap();
        assert_eq!(record.moves.len(), 1);
        disk.apply(id, &record, deadline()).unwrap();
        assert!(!old.exists() && other.is_dir());
        assert_eq!(
            fs::read_to_string(broken.join("config")).unwrap(),
            broken_config
        );
        assert_eq!(
            fs::read_to_string(unrelated_broken.join("config")).unwrap(),
            unrelated_config
        );
        fs::create_dir(&old).unwrap();
        assert!(old.is_dir());
        assert!(opencode
            .join(&record.moves[0].target.path)
            .join("config")
            .is_file());
        // The archive is relative to the provider root, not to the repos volume.
        assert!(!dir
            .path()
            .join("repos/runtime")
            .join(&record.moves[0].target.path)
            .exists());
    }
}
