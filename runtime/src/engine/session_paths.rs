//! Session paths are historical data, not Git checkout destinations.
use super::*;
use crate::safe_remove::PinnedRoot;
use crate::types::VerifiedRepoOwner;
use crate::ws_client::{
    DurableRelativePath, ExitedAgentRecord, SessionExecution, SessionExecutionKey,
    SessionPurgeReceipt, SessionPurgeTargets, SessionRepo,
};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const MISSING_CWD: &str = "session cwd cannot be proven; restore the recorded workspace or an authoritative locator from a verified backup at the original mount and retry";

fn ambiguous_cwd() -> RuntimeError {
    RuntimeError::Other(MISSING_CWD.into())
}

fn key(
    agent: &AgentId,
    task: &str,
    generation: u64,
    incarnation: uuid::Uuid,
) -> SessionExecutionKey {
    SessionExecutionKey {
        agent_id: agent.0.clone(),
        task_id: task.to_owned(),
        generation,
        incarnation,
    }
}

fn binding(url: &str, owner: &VerifiedRepoOwner) -> Result<repo::RepoBinding> {
    #[cfg(any(test, feature = "test-support"))]
    if url.starts_with('/') && owner.forge_origin == "local" {
        return Ok(repo::RepoBinding::local(Path::new(url))?);
    }
    Ok(repo::RepoBinding::new(
        url,
        owner.provider,
        &owner.forge_origin,
        &owner.repository_id,
    )?)
}

fn session_repo(binding: &repo::RepoBinding) -> SessionRepo {
    SessionRepo {
        endpoint_key: binding.endpoint_key().into(),
        owner: binding.owner().clone(),
    }
}

pub(super) fn spawn_session_repo(git: Option<&GitConfig>) -> Result<Option<SessionRepo>> {
    git.map(|g| binding(&g.repo_url, &g.verified_owner).map(|b| session_repo(&b)))
        .transpose()
}

#[derive(Clone)]
pub(super) struct SessionHints {
    pub repo: Option<SessionRepo>,
    pub cwd: Option<String>,
    route: Option<String>,
}

impl SessionHints {
    pub(super) fn new(
        url: Option<&str>,
        owner: Option<&VerifiedRepoOwner>,
        cwd: Option<String>,
    ) -> Result<Self> {
        let url = url.filter(|u| !u.is_empty());
        let repo = match (url, owner) {
            (Some(url), Some(owner)) => Some(session_repo(&binding(url, owner)?)),
            (_, None) => None,
            (None, Some(_)) => {
                return Err(RuntimeError::Other(
                    "incomplete verified session repository".into(),
                ))
            }
        };
        let route = url.map(repo::effective_git_endpoint).transpose()?;
        if cwd.as_ref().is_some_and(|s| !Path::new(s).is_absolute()) {
            return Err(ambiguous_cwd());
        }
        Ok(Self { repo, cwd, route })
    }

    pub(super) fn check(&self, execution: &SessionExecution) -> Result<()> {
        if self.matches(execution) {
            Ok(())
        } else {
            Err(RuntimeError::Other(
                "session address does not match execution".into(),
            ))
        }
    }

    fn matches(&self, execution: &SessionExecution) -> bool {
        let repo_matches = match (&self.repo, &self.route, &execution.repo) {
            (Some(expected), _, Some(actual)) => expected == actual,
            (None, Some(route), Some(actual)) => {
                let owner = VerifiedRepoOwner {
                    provider: actual.owner.provider,
                    forge_origin: actual.owner.forge_origin.clone(),
                    repository_id: actual.owner.repository_id.clone(),
                };
                binding(route, &owner).is_ok_and(|b| session_repo(&b) == *actual)
            }
            (None, None, _) => true,
            (_, _, None) => false,
        };
        repo_matches
            && self
                .cwd
                .as_ref()
                .is_none_or(|p| execution.cwd.as_ref() == Some(p))
    }
}

fn key_matches(record: &ExitedAgentRecord, execution: &SessionExecutionKey) -> bool {
    record.agent_id == execution.agent_id
        && record.execution_generation == Some(execution.generation)
        && record.spawn_incarnation_id == Some(execution.incarnation)
}

fn witness_path(roots: &CleanupRoots, record: &ExitedAgentRecord, saved: &Path) -> Result<PathBuf> {
    let relative = record.worktree.as_ref().ok_or_else(ambiguous_cwd)?;
    let root = if record.bare_repo.is_some() {
        &roots.worktrees
    } else {
        &roots.agents
    };
    if !RuntimeEngine::durable_root_matches(root, relative)
        || saved.as_os_str() != root.path().join(&relative.relative).as_os_str()
        || root.directory_identity(Path::new(&relative.relative))?
            != Some((relative.target_device, relative.target_inode))
        || saved.canonicalize().ok().as_deref() != Some(saved)
    {
        return Err(ambiguous_cwd());
    }
    Ok(saved.to_owned())
}

impl RuntimeEngine {
    pub(super) async fn begin_session_attempt(
        &self,
        agent: &AgentId,
        task: &str,
        generation: Option<u64>,
        incarnation: Option<uuid::Uuid>,
    ) -> Result<()> {
        if let (Some(store), Some(generation), Some(incarnation)) =
            (self.signal_tx.durable_store(), generation, incarnation)
        {
            store
                .begin_session_execution(key(agent, task, generation, incarnation))
                .await?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn record_session_cwd(
        &self,
        agent: &AgentId,
        task: &str,
        generation: Option<u64>,
        incarnation: Option<uuid::Uuid>,
        repo: Option<SessionRepo>,
        cwd: &Path,
    ) -> Result<()> {
        if let (Some(store), Some(generation), Some(incarnation)) =
            (self.signal_tx.durable_store(), generation, incarnation)
        {
            let cwd = cwd.to_str().ok_or_else(ambiguous_cwd)?.to_owned();
            store
                .record_session_execution(SessionExecution {
                    key: key(agent, task, generation, incarnation),
                    repo,
                    cwd: Some(cwd),
                })
                .await?;
        }
        Ok(())
    }

    pub(super) async fn record_prelaunch_no_session(
        &self,
        agent: &AgentId,
        task: &str,
        generation: Option<u64>,
        incarnation: Option<uuid::Uuid>,
        git: &GitConfig,
    ) -> Result<()> {
        if let (Some(store), Some(0), Some(incarnation)) =
            (self.signal_tx.durable_store(), generation, incarnation)
        {
            let repo = session_repo(&binding(&git.repo_url, &git.verified_owner)?);
            store
                .record_session_execution(SessionExecution {
                    key: key(agent, task, 0, incarnation),
                    repo: Some(repo),
                    cwd: None,
                })
                .await?;
        }
        Ok(())
    }

    async fn legacy_execution(
        &self,
        record: &ExitedAgentRecord,
        saved: &Path,
    ) -> Result<SessionExecution> {
        let roots = self.cleanup_roots.clone().ok_or_else(ambiguous_cwd)?;
        let store = self.signal_tx.durable_store().ok_or_else(ambiguous_cwd)?;
        let task = crate::ws_client::read_agent_tasks(&store.agent_tasks())
            .get(&record.agent_id)
            .cloned()
            .ok_or_else(ambiguous_cwd)?;
        let generation = record.execution_generation.ok_or_else(ambiguous_cwd)?;
        let incarnation = record.spawn_incarnation_id.ok_or_else(ambiguous_cwd)?;
        let record = record.clone();
        let saved = saved.to_owned();
        let engine = self.clone();
        blocking_phase(move || {
            let cwd = witness_path(&roots, &record, &saved)?;
            let repo = if let Some(bare) = record.bare_repo.as_ref() {
                let bucket = Path::new(&bare.relative)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .and_then(|s| s.strip_suffix(".git"))
                    .ok_or_else(ambiguous_cwd)?;
                let stores = engine.repo_store()?;
                let resolved = stores.lookup_bucket(bucket)?.ok_or_else(ambiguous_cwd)?;
                if resolved.layout().bare_relative().as_os_str()
                    != Path::new(&bare.relative).as_os_str()
                    || !Self::durable_root_matches(&roots.repos, bare)
                    || resolved.layout().worktree_path(&record.agent_id)? != cwd
                {
                    return Err(ambiguous_cwd());
                }
                stores.verify_workspace(&resolved, &cwd)?;
                Some(SessionRepo {
                    endpoint_key: resolved.marker().endpoint_key.clone(),
                    owner: resolved.marker().owner.clone(),
                })
            } else {
                if cwd != roots.agents.path().join(&record.agent_id).join("scratch") {
                    return Err(ambiguous_cwd());
                }
                None
            };
            Ok(SessionExecution {
                key: SessionExecutionKey {
                    agent_id: record.agent_id,
                    task_id: task,
                    generation,
                    incarnation,
                },
                repo,
                cwd: Some(cwd.to_str().ok_or_else(ambiguous_cwd)?.to_owned()),
            })
        })
        .await
    }

    pub(super) async fn persist_session_locator_before_removal(
        &self,
        record: &ExitedAgentRecord,
        exact_cwd: Option<&Path>,
    ) -> Result<()> {
        let Some(store) = self.signal_tx.durable_store() else {
            // Embedded engines without persistent ownership cannot be restarted.
            return Ok(());
        };
        if let Some(locator) = store.session_locator(record.agent_id.clone()).await? {
            if locator
                .execution
                .as_ref()
                .is_some_and(|e| key_matches(record, &e.key))
            {
                return Ok(());
            }
        }
        let execution = match store.session_execution(record.agent_id.clone()).await? {
            Some(e) if key_matches(record, &e.key) => e,
            _ => {
                self.legacy_execution(record, exact_cwd.ok_or_else(ambiguous_cwd)?)
                    .await?
            }
        };
        store
            .persist_exact_session_locator(Some(record.clone()), execution)
            .await?;
        Ok(())
    }

    pub(super) async fn persist_owned_session_before_removal(
        &self,
        agent: &AgentId,
        expected: Option<(u64, uuid::Uuid)>,
        workspace: &Path,
    ) -> Result<()> {
        let Some(store) = self.signal_tx.durable_store() else {
            return Ok(());
        };
        let matches = |e: &SessionExecution| match expected {
            Some(tuple) => (e.key.generation, e.key.incarnation) == tuple,
            None => e
                .cwd
                .as_deref()
                .is_some_and(|p| Path::new(p).as_os_str() == workspace.as_os_str()),
        };
        if let Some(locator) = store.session_locator(agent.0.clone()).await? {
            if locator.execution.as_ref().is_some_and(&matches) {
                return Ok(());
            }
        }
        let record = self.latest_session_exit(agent).await;
        if let Some(e) = store
            .session_execution(agent.0.clone())
            .await?
            .filter(&matches)
        {
            let record = record.filter(|r| key_matches(r, &e.key));
            store.persist_exact_session_locator(record, e).await?;
            return Ok(());
        }
        if let Some((generation, incarnation)) = expected {
            if let Some(record) = record.filter(|r| {
                r.execution_generation == Some(generation)
                    && r.spawn_incarnation_id == Some(incarnation)
            }) {
                return self
                    .persist_session_locator_before_removal(&record, Some(workspace))
                    .await;
            }
        }
        Err(ambiguous_cwd())
    }

    /// Check the caller's saved original spelling against the current physical
    /// workspace. A present directory alone does not establish a Git checkout.
    pub(super) async fn existing_export_cwd(
        &self,
        agent: &AgentId,
        hints: &SessionHints,
        url: Option<&str>,
        owner: Option<&VerifiedRepoOwner>,
    ) -> Result<PathBuf> {
        let agent = agent.0.clone();
        let cwd = PathBuf::from(hints.cwd.as_deref().ok_or_else(ambiguous_cwd)?);
        let roots = self.cleanup_roots.clone().ok_or_else(ambiguous_cwd)?;
        if hints.route.is_some() && owner.is_none() {
            return Err(ambiguous_cwd());
        }
        let binding = url
            .filter(|u| !u.is_empty())
            .zip(owner)
            .map(|(url, owner)| binding(url, owner))
            .transpose()?;
        let engine = self.clone();
        blocking_phase(move || {
            if let Some(binding) = binding {
                let stores = engine.repo_store()?;
                let resolved = stores.lookup(&binding)?.ok_or_else(ambiguous_cwd)?;
                if resolved.layout().worktree_path(&agent)? != cwd {
                    return Err(ambiguous_cwd());
                }
                stores.verify_workspace(&resolved, &cwd)?;
            } else {
                let relative = Path::new(&agent).join("scratch");
                if roots.agents.path().join(&relative) != cwd
                    || !roots.agents.is_directory(&relative)?
                {
                    return Err(ambiguous_cwd());
                }
            }
            if cwd.canonicalize().ok().as_ref() != Some(&cwd) {
                return Err(ambiguous_cwd());
            }
            Ok(cwd)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn purge_session(
        &self,
        agent_id: AgentId,
        task_id: String,
        generation: u64,
        incarnation: uuid::Uuid,
        hints: SessionHints,
        command_id: Option<String>,
    ) -> Result<Option<serde_json::Value>> {
        let roots = self.cleanup_roots.clone().ok_or_else(|| {
            RuntimeError::Other("--repos-dir required for PurgeAgentSession".into())
        })?;
        if !is_safe_filename(&agent_id.0) {
            return Err(RuntimeError::Other("invalid session agent id".into()));
        }
        let expected = key(&agent_id, &task_id, generation, incarnation);
        let payload = serde_json::to_vec(&(&expected, &hints.repo, &hints.route, &hints.cwd))
            .map_err(|_| RuntimeError::Other("invalid session purge address".into()))?;
        let fingerprint = Sha256::digest(&payload).into();
        let store = self.signal_tx.durable_store().ok_or_else(|| {
            RuntimeError::Other("PurgeAgentSession requires a durable session journal".into())
        })?;
        let command = command_id.unwrap_or_else(|| format!("local-{incarnation}"));
        // A replay of already completed work has no filesystem target and may
        // succeed even if a replacement is now live.
        if let Some(receipt) = store
            .check_session_purge(expected.clone(), command.clone(), fingerprint)
            .await?
            .filter(|r| r.complete)
        {
            return finish_purge_replay(&store, receipt, &hints, command, fingerprint).await;
        }
        let lease = self
            .claim_workspace_removal(
                workspace_claims::WorkspaceClaimKeys {
                    agent_id: Some(agent_id.clone()),
                    workspace: None,
                },
                "PurgeAgentSession",
            )
            .await?;
        crate::blocking::with_operation_lifetime(lease, async {
            let prior = store
                .check_session_purge(expected.clone(), command.clone(), fingerprint)
                .await?;
            if let Some(receipt) = prior.as_ref().filter(|r| r.complete) {
                return finish_purge_replay(&store, receipt.clone(), &hints, command, fingerprint)
                    .await;
            }
            // The same exclusion covers proof and every retry of partial I/O.
            if store
                .session_attempt(agent_id.0.clone())
                .await?
                .is_some_and(|a| a != expected)
            {
                return Err(RuntimeError::Other(
                    "session purge fenced by another execution".into(),
                ));
            }
            let record = self.latest_session_exit(&agent_id).await;
            if record.as_ref().is_some_and(|r| {
                r.execution_generation
                    .is_some_and(|g| g >= expected.generation)
                    && !key_matches(r, &expected)
            }) {
                return Err(RuntimeError::Other(
                    "session purge fenced by another exit".into(),
                ));
            }
            let locator = store.session_locator(agent_id.0.clone()).await?;
            let mut receipt = if let Some(r) = prior {
                r
            } else {
                let execution = match store.session_execution(agent_id.0.clone()).await? {
                    Some(e) if e.key == expected => e,
                    _ => match locator.as_ref().and_then(|l| l.execution.clone()) {
                        Some(e) if e.key == expected => e,
                        _ => {
                            let record = record.as_ref().ok_or_else(ambiguous_cwd)?;
                            if !key_matches(record, &expected) {
                                return Err(ambiguous_cwd());
                            }
                            let saved = hints.cwd.as_deref().ok_or_else(ambiguous_cwd)?;
                            self.legacy_execution(record, Path::new(saved)).await?
                        }
                    },
                };
                if execution.key != expected || !hints.matches(&execution) {
                    return Err(RuntimeError::Other(
                        "session purge address does not match execution".into(),
                    ));
                }
                let locator_revision = locator
                    .as_ref()
                    .filter(|l| l.execution.as_ref() == Some(&execution))
                    .map(|l| l.revision);
                let capture_roots = roots.clone();
                let capture_execution = execution.clone();
                let targets =
                    blocking_phase(move || capture_targets(&capture_roots, &capture_execution))
                        .await?;
                SessionPurgeReceipt {
                    execution,
                    targets,
                    locator_revision,
                    commands: Default::default(),
                    complete: false,
                }
            };
            if !hints.matches(&receipt.execution) {
                return Err(RuntimeError::Other(
                    "session purge address does not match receipt".into(),
                ));
            }
            store
                .write_session_purge(receipt.clone(), command.clone(), fingerprint)
                .await?;
            self.unlink_session_targets(&agent_id, roots, receipt.targets.clone())
                .await?;
            receipt.complete = true;
            finish_purge_replay(&store, receipt, &hints, command, fingerprint).await
        })
        .await
    }

    async fn unlink_session_targets(
        &self,
        agent: &AgentId,
        roots: CleanupRoots,
        targets: SessionPurgeTargets,
    ) -> Result<()> {
        #[cfg(test)]
        let transcript_gate = self.cleanup_unlink_gate.lock().unwrap().clone();
        #[cfg(test)]
        let artifact_gate = self.cleanup_artifact_gate.lock().unwrap().clone();
        let transcript = targets.transcript;
        let projects = roots.claude_projects.clone();
        blocking_phase(move || {
            #[cfg(test)]
            if let Some(gate) = transcript_gate {
                gate.wait();
            }
            unlink_target(&projects, transcript.as_ref())
        })
        .await?;

        let foreign = vec![(roots.agents.clone(), PathBuf::from(&agent.0))];
        let cleanup = move || {
            #[cfg(test)]
            if let Some(gate) = artifact_gate.as_ref() {
                gate.wait();
            }
            unlink_target(&roots.agents, targets.agent.as_ref())?;
            unlink_target(&roots.runtime_private, targets.runtime.as_ref())
        };
        self.with_foreign_reclaim(&agent.0, &foreign, || blocking_phase(cleanup.clone()))
            .await
    }
}

async fn finish_purge_replay(
    store: &crate::ws_client::DurableSignalStore,
    receipt: SessionPurgeReceipt,
    hints: &SessionHints,
    command: String,
    fingerprint: [u8; 32],
) -> Result<Option<serde_json::Value>> {
    if !hints.matches(&receipt.execution) {
        return Err(RuntimeError::Other(
            "session purge address does not match receipt".into(),
        ));
    }
    store
        .write_session_purge(receipt.clone(), command, fingerprint)
        .await?;
    if let Some(revision) = receipt.locator_revision {
        store
            .retire_locator(receipt.execution.key.agent_id, revision)
            .await?;
    }
    Ok(None)
}

fn capture_targets(
    roots: &CleanupRoots,
    execution: &SessionExecution,
) -> Result<SessionPurgeTargets> {
    let agent = Path::new(&execution.key.agent_id);
    let transcript = if let Some(cwd) = execution.cwd.as_deref() {
        let hash = crate::adapter::claude_jsonl::project_dir_for_exact_cwd(Path::new(cwd));
        let leaf = hash.file_name().ok_or_else(ambiguous_cwd)?;
        capture_target(&roots.claude_projects, Path::new(leaf))?
    } else {
        None
    };
    Ok(SessionPurgeTargets {
        transcript,
        agent: capture_target(&roots.agents, agent)?,
        runtime: capture_target(&roots.runtime_private, agent)?,
    })
}

fn capture_target(root: &PinnedRoot, relative: &Path) -> Result<Option<DurableRelativePath>> {
    root.directory_identity(relative)?
        .map(|identity| {
            RuntimeEngine::durable_relative_path(root, relative, Some(identity)).map_err(Into::into)
        })
        .transpose()
}

fn unlink_target(root: &PinnedRoot, target: Option<&DurableRelativePath>) -> Result<()> {
    if let Some(target) = target {
        if !RuntimeEngine::durable_root_matches(root, target) {
            return Err(RuntimeError::Other(
                "session purge target root changed".into(),
            ));
        }
        root.remove_dir_all_if_identity(
            Path::new(&target.relative),
            target.target_device,
            target.target_inode,
        )?;
        root.sync_directory()?;
    }
    Ok(())
}
