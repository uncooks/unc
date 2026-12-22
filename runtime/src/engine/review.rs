//! A review follows one registered checkout, independently of adapter sessions
//! and exit notifications. Only creation and installed handles supply identity.
use super::*;
use crate::safe_remove::PinnedRoot;
use crate::ws_client::{DurableSignalStore, ReviewProof, SessionExecution, SessionExecutionKey};
use std::path::{Path, PathBuf};

pub(super) fn mismatch() -> RuntimeError {
    RuntimeError::Other("ReviewCheckoutFailed: review checkout identity mismatch".into())
}

pub(super) struct LiveReview {
    binding: repo::RepoBinding,
    marker: repo::StoreOwnerMarker,
    path: PathBuf,
    bare: PathBuf,
    root: PinnedRoot,
}

impl LiveReview {
    pub(super) fn from_handle(handle: &SupervisorHandle) -> Result<Self> {
        Ok(Self {
            binding: handle.repo_binding.clone().ok_or_else(mismatch)?,
            marker: handle.store_marker.clone().ok_or_else(mismatch)?,
            path: handle.worktree_path.clone().ok_or_else(mismatch)?,
            bare: handle.repo_root.clone().ok_or_else(mismatch)?,
            root: handle.workspace_root.clone().ok_or_else(mismatch)?,
        })
    }
}

pub(super) fn proof(
    roots: &CleanupRoots,
    execution: SessionExecution,
    marker: &repo::StoreOwnerMarker,
    root: &PinnedRoot,
    installed: bool,
) -> Result<ReviewProof> {
    let relative = Path::new(&marker.bucket).join(&execution.key.agent_id);
    let bare = format!("{}.git", marker.bucket);
    let path = roots.worktrees.path().join(&relative);
    if execution.cwd.as_deref() != path.to_str()
        || !execution
            .repo
            .as_ref()
            .is_some_and(|r| r.endpoint_key == marker.endpoint_key && r.owner == marker.owner)
    {
        return Err(mismatch());
    }
    Ok(ReviewProof {
        workspace: RuntimeEngine::durable_relative_path(
            &roots.worktrees,
            &relative,
            Some(root.identity()?),
        )?,
        bare: RuntimeEngine::durable_relative_path(
            &roots.repos,
            Path::new(&bare),
            Some(marker.bare_identity),
        )?,
        execution,
        installed,
    })
}

/// A launched review supervisor owns teardown. Never drop an accepted
/// installation journal request and publish a competing reservation failure.
pub(super) async fn spawn_deadline<T>(
    deadline: tokio::time::Instant,
    launched: &AtomicBool,
    work: impl std::future::Future<Output = T>,
) -> std::result::Result<T, tokio::time::error::Elapsed> {
    tokio::pin!(work);
    match tokio::time::timeout_at(deadline, &mut work).await {
        Err(_) if launched.load(Ordering::Acquire) => Ok(work.await),
        result => result,
    }
}

/// Only the installer can release a review supervisor. A failed supervisor
/// wakes the installer too, so both sides agree on the terminal owner.
pub(super) struct Start {
    ready: watch::Sender<Option<bool>>,
    decision: watch::Sender<Option<bool>>,
    spawned: std::sync::Mutex<Option<Signal>>,
    pub(super) claude: std::sync::Mutex<Option<crate::adapter::claude::ResumeProbe>>,
}

impl Start {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self {
            ready: watch::channel(None).0,
            decision: watch::channel(None).0,
            spawned: Default::default(),
            claude: Default::default(),
        })
    }

    pub(super) async fn wait_ready(
        &self,
        deadline: std::time::Instant,
        cancel: &AtomicBool,
        notify: &tokio::sync::Notify,
    ) -> bool {
        let mut ready = self.ready.subscribe();

        loop {
            let changed = notify.notified();
            if cancel.load(Ordering::SeqCst) {
                return false;
            }
            tokio::select! {
                biased;
                _ = tokio::time::sleep_until(deadline.into()) => return false,
                r = ready.wait_for(Option::is_some) => return r.is_ok_and(|r| *r == Some(true)),
                _ = changed => {}
            }
        }
    }

    pub(super) async fn supervisor_ended(&self) -> bool {
        self.ready.send_replace(Some(false));
        let mut decision = self.decision.subscribe();
        let _ = decision.wait_for(Option::is_some).await;
        self.installed()
    }

    pub(super) fn finish(&self, installed: bool) {
        self.decision.send_if_modified(|d| {
            if d.is_some() {
                return false;
            }
            *d = Some(installed);
            true
        });
    }

    pub(super) fn installed(&self) -> bool {
        *self.decision.borrow() == Some(true)
    }
}

impl SignalSender {
    pub(super) fn defer_http_review(&self, signal: Signal) -> Option<Signal> {
        if let Some(start) = &self.review_start {
            *start.spawned.lock().unwrap() = Some(signal);
            None
        } else {
            Some(signal)
        }
    }

    pub(crate) async fn review_ready(&self) -> bool {
        let Some(start) = &self.review_start else {
            return true;
        };
        start.ready.send_replace(Some(true));
        let mut decision = start.decision.subscribe();
        if decision.wait_for(Option::is_some).await.is_err() || !start.installed() {
            return false;
        }
        let spawned = start.spawned.lock().unwrap().take();
        if let Some(signal) = spawned {
            let _ = self.send(signal).await;
        }
        true
    }
}

impl RuntimeEngine {
    pub(super) async fn install_review(
        &self,
        id: &AgentId,
        handle: &SupervisorHandle,
    ) -> Result<()> {
        let store = self.signal_tx.durable_store().ok_or_else(mismatch)?;
        let execution = store
            .session_execution(id.0.clone())
            .await?
            .ok_or_else(mismatch)?;
        {
            let status = handle.status_rx.borrow();
            if Some(execution.key.generation) != status.execution_generation
                || Some(execution.key.incarnation) != status.spawn_incarnation_id
            {
                return Err(mismatch());
            }
        }
        let live = LiveReview::from_handle(handle)?;
        let current = proof(
            self.cleanup_roots.as_ref().ok_or_else(mismatch)?,
            execution,
            &live.marker,
            &live.root,
            true,
        )?;
        store.record_review(current).await?;
        Ok(())
    }

    // A prelaunch cancellation can emit AgentExited too. Only the installed
    // owner reaches this path, and only its original descriptors are trusted.
    pub(super) async fn promote_review_on_exit(
        &self,
        store: &DurableSignalStore,
        key: &CleanupExecutionKey,
    ) -> Result<()> {
        let old = store.review_proof(key.agent_id.0.clone()).await?;
        // A registered legacy checkout can also resume as an ordinary
        // branch. Its installed handle corroborates the handoff before ACK.
        let legacy = if old.is_none() {
            let Some(park) = store.legacy_review(key.agent_id.0.clone()).await? else {
                return Ok(());
            };
            Some(park)
        } else {
            None
        };
        let Some(execution) = store.session_execution(key.agent_id.0.clone()).await? else {
            return Ok(());
        };
        if Some(execution.key.generation) != key.execution_generation
            || Some(execution.key.incarnation) != key.spawn_incarnation_id
        {
            return Ok(());
        }
        let live = {
            let agents = self.agents.read().await;
            let Some(handle) = agents.get(&key.agent_id) else {
                return Ok(());
            };
            let status = handle.status_rx.borrow();
            if status.execution_generation != key.execution_generation
                || status.spawn_incarnation_id != key.spawn_incarnation_id
            {
                return Ok(());
            }
            LiveReview::from_handle(handle)?
        };
        let current = proof(
            self.cleanup_roots.as_ref().ok_or_else(mismatch)?,
            execution,
            &live.marker,
            &live.root,
            true,
        )?;
        let same = match old {
            Some(old) => old.same_checkout(&current) && old != current,
            None => {
                live.marker.legacy
                    && legacy.is_some_and(|park| {
                        park.worktree.as_ref() == Some(&current.workspace)
                            && park.bare_repo
                                == Some(crate::ws_client::DurableRelativePath {
                                    target_device: 0,
                                    target_inode: 0,
                                    ..current.bare.clone()
                                })
                    })
            }
        };
        if same {
            store.record_review(current).await?;
        }
        Ok(())
    }

    pub(super) async fn check_live_review(
        &self,
        id: &AgentId,
        generation: u64,
        incarnation: uuid::Uuid,
        sha: String,
        checkout: bool,
    ) -> Result<Arc<WorkspaceClaimLease>> {
        let live = self.review_worktree(id, generation, incarnation).await?;
        let lease = self.try_git_workspace_claim(id, &live.path).await?;
        let guard = self
            .repo_locks
            .acquire_normalized(&live.marker.bucket)
            .await;
        let live = self.review_worktree(id, generation, incarnation).await?;
        let roots = self.cleanup_roots.clone().ok_or_else(mismatch)?;
        let store = self.signal_tx.durable_store().ok_or_else(mismatch)?;
        let execution = store
            .session_execution(id.0.clone())
            .await?
            .ok_or_else(mismatch)?;
        if execution.key.generation != generation
            || execution.key.incarnation != incarnation
            || execution.repo != Some(session_paths::session_repo(&live.binding))
            || execution.cwd.as_deref() != live.path.to_str()
        {
            return Err(mismatch());
        }
        let prior = store.review_proof(id.0.clone()).await?;
        let claim = lease.clone();
        let id = id.clone();
        git_blocking_phase(move || {
            let _claim = claim;
            let _guard = guard;
            let selected = GitStoreSelection {
                operation: "review",
                store: (*roots.repo_store).clone(),
                layout: roots
                    .repo_store
                    .provisional(&live.binding)
                    .map_err(|_| mismatch())?,
                binding: live.binding,
            };
            if selected.worktree_path(&id)?.as_os_str() != live.path.as_os_str()
                || selected.layout.bare_path() != live.bare
            {
                return Err(mismatch());
            }
            let workspace =
                PushWorkspace::admit(selected, live.path, PushExecutionEvidence::Live(live.root))
                    .map_err(|_| mismatch())?;
            if workspace.expected_repo.marker() != &live.marker {
                return Err(mismatch());
            }
            let current = proof(
                &roots,
                execution,
                &live.marker,
                &workspace.expected_workspace,
                true,
            )?;
            if prior
                .as_ref()
                .is_some_and(|old| !old.same_checkout(&current))
            {
                return Err(mismatch());
            }
            let pinned = workspace.expected_workspace.descriptor_path();
            if !worktree::review_head_matches(&pinned, &sha) {
                if !checkout {
                    return Err(RuntimeError::Other(format!(
                        "ReviewHeadMoved: worktree of agent {id} is not detached at {sha}"
                    )));
                }
                worktree::checkout_review_commit(&pinned, &sha)?;
            }
            if prior.as_ref() != Some(&current) {
                tokio::runtime::Handle::current().block_on(store.record_review(current))?;
            }
            workspace.verify().map_err(|_| mismatch())?;
            Ok(())
        })
        .await?;
        Ok(lease)
    }
}

/// An installed branch can park before its first review assignment.
/// Resolve the exact exit of the journaled execution across later reservations.
pub(super) async fn installed_park(
    store: &DurableSignalStore,
    key: &SessionExecutionKey,
) -> Result<Option<crate::ws_client::ExitedAgentRecord>> {
    Ok(store
        .exited_agent((
            key.agent_id.clone(),
            Some(key.generation),
            Some(key.incarnation),
        ))
        .await?
        .filter(|r| {
            r.installed_checkout
                && !r.review_reservation
                && r.keep_worktree
                && !r.physical_cleanup_complete
                && r.worktree_disposition == crate::ws_client::ExitedAgentDisposition::Retained
                && r.terminal_kind == crate::ws_client::ExitedAgentTerminalKind::AgentExited
        }))
}

pub(super) struct Resume {
    execution: SessionExecution,
    prior: Option<ReviewProof>,
    store: Arc<DurableSignalStore>,
    park: Option<crate::ws_client::ExitedAgentRecord>,
}

impl Resume {
    pub(super) async fn load(
        engine: &RuntimeEngine,
        key: SessionExecutionKey,
        selection: &SpawnRepoSelection,
        path: &Path,
        prior: Option<ReviewProof>,
    ) -> Result<Self> {
        let store = engine.signal_tx.durable_store().ok_or_else(mismatch)?;
        let execution = SessionExecution {
            key,
            repo: Some(session_paths::session_repo(&selection.binding)),
            cwd: Some(path.to_str().ok_or_else(mismatch)?.to_owned()),
        };
        let id = &execution.key.agent_id;
        let recorded = store.session_execution(id.clone()).await?;
        for address in recorded.iter().chain(prior.iter().map(|p| &p.execution)) {
            if address.key.task_id != execution.key.task_id
                || address.repo != execution.repo
                || (address.cwd.is_some() && address.cwd != execution.cwd)
            {
                return Err(mismatch());
            }
        }
        let park = match (&prior, recorded) {
            (None, None) => store.legacy_review(id.clone()).await?,
            (None, Some(e)) => installed_park(&store, &e.key).await?,
            _ => None,
        };
        Ok(Self {
            execution,
            prior,
            store,
            park,
        })
    }

    pub(super) fn checkout(
        &self,
        roots: &CleanupRoots,
        checked: &repo::ResolvedRepo,
        prior: Option<&PinnedRoot>,
        branch: &str,
        sha: &str,
        cancelled: impl Fn() -> bool,
    ) -> Result<()> {
        let path = checked
            .layout()
            .worktree_path(&self.execution.key.agent_id)?;
        let pinned = roots.repo_store.verify_workspace(checked, &path)?;
        let descriptor = pinned.descriptor_path();
        if let Some(old) = prior {
            if old.identity()? != pinned.identity()?
                || !worktree::worktree_is_healthy_for_review(&descriptor, branch)
            {
                return Err(mismatch());
            }
        }
        let current = proof(
            roots,
            self.execution.clone(),
            checked.marker(),
            &pinned,
            false,
        )?;
        if let Some(old) = &self.prior {
            if !old.same_checkout(&current) {
                return Err(mismatch());
            }
        } else if prior.is_none() {
            tokio::runtime::Handle::current().block_on(self.store.record_review(current))?;
        }
        if !cancelled() && !worktree::review_head_matches(&descriptor, sha) {
            if prior.is_some() {
                worktree::resume_review(&descriptor, sha)?;
            } else {
                worktree::checkout_review_commit(&descriptor, sha)?;
            }
        }
        if roots
            .repo_store
            .verify_workspace(checked, &path)?
            .identity()?
            != pinned.identity()?
        {
            return Err(mismatch());
        }
        Ok(())
    }

    pub(super) fn verify(
        &self,
        roots: &CleanupRoots,
        selected: &SpawnRepoSelection,
        path: &Path,
        exists: bool,
    ) -> Result<()> {
        let (workspace, bare) = if let Some(old) = &self.prior {
            (old.workspace.clone(), old.bare.clone())
        } else if let Some(record) = &self.park {
            let resolved = roots
                .repo_store
                .lookup(&selected.binding)?
                .ok_or_else(mismatch)?;
            if !record.installed_checkout && !resolved.marker().legacy {
                return Err(mismatch());
            }
            (
                record.worktree.clone().ok_or_else(mismatch)?,
                record.bare_repo.clone().ok_or_else(mismatch)?,
            )
        } else if exists {
            return Err(mismatch());
        } else {
            return Ok(());
        };
        if !exists
            || roots.worktrees.path().join(&workspace.relative).as_os_str() != path.as_os_str()
        {
            return Err(mismatch());
        }
        let selection = GitStoreSelection {
            operation: "review",
            store: (*roots.repo_store).clone(),
            layout: selected.layout.clone(),
            binding: selected.binding.clone(),
        };
        let admitted = PushWorkspace::admit(
            selection,
            path.to_owned(),
            PushExecutionEvidence::Parked {
                root: roots.worktrees.clone(),
                workspace,
                bare,
            },
        )?;
        // Preserve the corroborated predecessor through fetch or startup failure.
        if let Some(park) = &self.park {
            let adopted = proof(
                roots,
                self.execution.clone(),
                admitted.expected_repo.marker(),
                &admitted.expected_workspace,
                false,
            )?;
            tokio::runtime::Handle::current()
                .block_on(self.store.adopt_review(adopted, park.clone()))?;
        }
        Ok(())
    }
}
