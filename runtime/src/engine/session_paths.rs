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

pub(super) fn session_repo(binding: &repo::RepoBinding) -> SessionRepo {
    SessionRepo {
        endpoint_key: binding.endpoint_key().into(),
        owner: binding.owner().clone(),
    }
}

pub(super) fn spawn_session_repo(git: Option<&GitConfig>) -> Result<Option<SessionRepo>> {
    git.map(|g| repo_binding_for_command(&g.repo_url, &g.verified_owner).map(|b| session_repo(&b)))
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
            (Some(url), Some(owner)) => Some(session_repo(&repo_binding_for_command(url, owner)?)),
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

    pub(super) fn check_live(
        &self,
        binding: Option<&repo::RepoBinding>,
        cwd: Option<&Path>,
    ) -> Result<()> {
        self.check_address(
            binding.map(session_repo).as_ref(),
            cwd.and_then(Path::to_str),
        )
    }

    pub(super) fn check(&self, execution: &SessionExecution) -> Result<()> {
        self.check_address(execution.repo.as_ref(), execution.cwd.as_deref())
    }

    fn matches(&self, execution: &SessionExecution) -> bool {
        self.check(execution).is_ok()
    }

    fn check_address(&self, repo: Option<&SessionRepo>, cwd: Option<&str>) -> Result<()> {
        let repo_matches = match (&self.repo, &self.route, repo) {
            (Some(expected), _, Some(actual)) => expected == actual,
            (None, Some(route), Some(actual)) => {
                let owner = VerifiedRepoOwner {
                    provider: actual.owner.provider,
                    forge_origin: actual.owner.forge_origin.clone(),
                    repository_id: actual.owner.repository_id.clone(),
                };
                repo_binding_for_command(route, &owner).is_ok_and(|b| session_repo(&b) == *actual)
            }
            (None, None, _) => true,
            (_, _, None) => false,
        };
        if repo_matches && self.cwd.as_deref().is_none_or(|p| cwd == Some(p)) {
            Ok(())
        } else {
            Err(RuntimeError::Other(
                "session address does not match execution".into(),
            ))
        }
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

pub(super) enum ParkedSessionSource {
    Codex,
    Claude(PathBuf),
    Unsupported,
}

impl ParkedSessionSource {
    pub(super) fn for_spawn(adapter: &str, env: &crate::kbs::SecretMap) -> Self {
        match adapter {
            "codex" => Self::Codex,
            "claude" => Self::claude(env, crate::adapter::claude_home::child_config_dir(env)),
            _ => Self::Unsupported,
        }
    }

    fn claude(env: &crate::kbs::SecretMap, config: Option<String>) -> Self {
        if let Some(dir) = config {
            return Self::Claude(dir.into());
        }
        // macOS leaves CLAUDE_CONFIG_DIR unset for Keychain identity. Resolve
        // the child's implicit profile for proof only, without setting it.
        let home = crate::adapter::claude_jsonl::account_home(&|key| {
            env.get(key)
                .map(|value| value.to_string())
                .or_else(|| std::env::var(key).ok())
        });
        match home {
            Some(home) => Self::Claude(home.join(".claude")),
            None => Self::Unsupported,
        }
    }
}

pub(super) fn verify_parked_session(
    roots: &CleanupRoots,
    facts: &crate::ws_client::DurableLiveSessionFacts,
    path: &Path,
    source: ParkedSessionSource,
    requested: &str,
) -> Result<()> {
    use std::io::{BufRead, BufReader, Read};
    let failed = || RuntimeError::Other("parked adapter session could not be verified".into());
    if !is_safe_codex_session_id(requested)
        || facts
            .session_id
            .as_deref()
            .is_some_and(|id| id != requested)
    {
        return Err(failed());
    }
    let valid = match source {
        ParkedSessionSource::Codex => {
            let rollout = facts.codex_rollout.as_ref().ok_or_else(failed)?;
            RuntimeEngine::durable_root_matches(&roots.codex_home, rollout)
                && roots
                    .codex_home
                    .open_regular(Path::new(&rollout.relative))
                    .is_ok_and(|mut file| {
                        session_export::codex_rollout_names_session(&mut file, requested)
                    })
        }
        ParkedSessionSource::Claude(config) if facts.codex_rollout.is_none() => {
            let project = crate::adapter::claude_jsonl::project_dir_in(config, path);
            // The supervisor tails the runtime profile. A matching transcript in
            // another child profile cannot prove a continuation it can observe.
            if project != crate::adapter::claude_jsonl::project_dir_for(path) {
                return Err(failed());
            }
            let projects =
                PinnedRoot::open_absolute_no_follow(project.parent().ok_or_else(failed)?)
                    .map_err(|_| failed())?;
            if projects.identity()? != roots.claude_projects.identity()? {
                return Err(failed());
            }
            let dir = projects
                .child(Path::new(project.file_name().ok_or_else(failed)?), false)
                .map_err(|_| failed())?;
            let file = dir
                .open_regular(Path::new(&format!("{requested}.jsonl")))
                .map_err(|_| failed())?;
            let mut reader = BufReader::new(file.take(4 * 1024 * 1024));
            let mut line = Vec::new();
            loop {
                line.clear();
                if reader.read_until(b'\n', &mut line).map_err(|_| failed())? == 0
                    || line.last() != Some(&b'\n')
                {
                    break false;
                }
                let entry: serde_json::Value =
                    serde_json::from_slice(&line).map_err(|_| failed())?;
                if let (Some(id), Some(cwd)) = (entry["sessionId"].as_str(), entry["cwd"].as_str())
                {
                    break id == requested && path.as_os_str() == cwd;
                }
            }
        }
        _ => false,
    };
    valid.then_some(()).ok_or_else(failed)
}

// Called only during first store verification under the physical bucket lock.
// No sibling process, session or workspace operation is admitted here.
pub(super) fn verify_sibling_parks(
    roots: &CleanupRoots,
    store: &crate::ws_client::DurableSignalStore,
    candidate: &repo::ResolvedRepo,
    park: &crate::types::LegacyPark,
) -> std::io::Result<()> {
    let bad = || std::io::Error::other("unverified parked branch in shared Git store");
    for sibling in &park.siblings {
        let path = candidate.layout().worktree_path(&sibling.agent_id)?;
        if path.as_os_str() != sibling.worktree_path.as_os_str() || path == park.worktree_path {
            return Err(bad());
        }
        let record = tokio::runtime::Handle::current()
            .block_on(store.legacy_review(sibling.agent_id.clone()))?
            .ok_or_else(bad)?;
        let wt = record.worktree.ok_or_else(bad)?;
        if record.execution_generation != Some(sibling.execution_generation)
            || record.spawn_incarnation_id != Some(sibling.spawn_incarnation_id)
            || !record.phase.is_acknowledged()
            || record.bare_repo
                != Some(RuntimeEngine::durable_relative_path(
                    &roots.repos,
                    &candidate.layout().bare_relative(),
                    None,
                )?)
            || !RuntimeEngine::durable_root_matches(&roots.worktrees, &wt)
            || roots.worktrees.path().join(&wt.relative).as_os_str() != path.as_os_str()
            || roots
                .repo_store
                .verify_workspace(candidate, &path)?
                .identity()?
                != (wt.target_device, wt.target_inode)
            || repo::assigned_tip(&path, &sibling.branch)?.to_string() != sibling.head_sha
        {
            return Err(bad());
        }
    }
    Ok(())
}

impl RuntimeEngine {
    /// Even a sessionless branch wake must not move away from a parked
    /// validator simply because the provisional endpoint now selects elsewhere.
    pub(super) async fn legacy_spawn_park(
        &self,
        agent: &AgentId,
        spawn: &SpawnConfig,
        selection: &SpawnRepoSelection,
        path: &Path,
    ) -> Result<Option<ExitedAgentRecord>> {
        let expected = spawn.legacy_park.as_ref();
        let park = match self.signal_tx.durable_store() {
            Some(store) => store.legacy_review(agent.0.clone()).await?,
            None => None,
        };
        let Some(record) = park else {
            if expected.is_some() {
                return Err(ambiguous_cwd());
            }
            return Ok(None);
        };
        let roots = self.cleanup_roots.as_ref().ok_or_else(ambiguous_cwd)?;
        if let Some(expected) = expected {
            if self.runtime_id.as_ref() != Some(&expected.runtime_id)
                || expected.worktree_path.as_os_str() != path.as_os_str()
                || record.execution_generation != Some(expected.execution_generation)
                || !spawn
                    .execution_generation
                    .is_some_and(|g| expected.valid(g))
                || record.spawn_incarnation_id != Some(expected.spawn_incarnation_id)
                || record.spawn_incarnation_id == spawn.spawn_incarnation_id
                || !record.phase.is_acknowledged()
            {
                return Err(ambiguous_cwd());
            }
        }
        let wt = record.worktree.as_ref().ok_or_else(ambiguous_cwd)?;
        if roots.worktrees.path().join(&wt.relative).as_os_str() != path.as_os_str()
            || record.bare_repo
                != Some(Self::durable_relative_path(
                    &roots.repos,
                    &selection.layout.bare_relative(),
                    None,
                )?)
            || !Self::durable_root_matches(&roots.worktrees, wt)
        {
            return Err(ambiguous_cwd());
        }
        Ok(Some(record))
    }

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
            let repo = session_repo(&repo_binding_for_command(
                &git.repo_url,
                &git.verified_owner,
            )?);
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

    pub(super) async fn legacy_execution(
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

    /// Checkout ownership is independent of the last adapter cwd. A failed
    /// start may own cleanup of a verified checkout but have no session at all.
    /// Preserve the actual session if present; never synthesize one for a
    /// reservation. Physical removal still requires the exact unlink proof.
    async fn preserve_review_session(
        &self,
        id: &str,
        generation: Option<u64>,
        incarnation: Option<uuid::Uuid>,
        cwd: &Path,
    ) -> Result<Option<SessionRepo>> {
        let Some(store) = self.signal_tx.durable_store() else {
            return Ok(None);
        };
        let Some(proof) = store
            .review_for_cleanup(id.to_owned(), generation, incarnation)
            .await?
        else {
            return Ok(None);
        };
        if proof.execution.cwd.as_deref() != cwd.to_str() {
            return Err(ambiguous_cwd());
        }
        if let Some(session) = store
            .session_execution(id.to_owned())
            .await?
            .filter(|s| s.cwd.is_some())
        {
            if session.key.task_id != proof.execution.key.task_id
                || session.repo != proof.execution.repo
                || session.cwd != proof.execution.cwd
            {
                return Err(ambiguous_cwd());
            }
            let record = store
                .exited_agent((
                    id.to_owned(),
                    Some(session.key.generation),
                    Some(session.key.incarnation),
                ))
                .await?;
            if store
                .session_locator(id.to_owned())
                .await?
                .is_some_and(|locator| {
                    locator.execution.as_ref() == Some(&session)
                        || (locator.session_id.is_some()
                            && locator.execution.is_some()
                            && record.as_ref().is_none_or(|r| r.review_reservation))
                })
            {
                return Ok(proof.execution.repo);
            }
            store.persist_exact_session_locator(record, session).await?;
        }
        Ok(proof.execution.repo)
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
        if let (Some(workspace), Some(_), Some(roots)) =
            (&record.worktree, &record.bare_repo, &self.cleanup_roots)
        {
            let path = roots.worktrees.path().join(&workspace.relative);
            if self
                .preserve_review_session(
                    &record.agent_id,
                    record.execution_generation,
                    record.spawn_incarnation_id,
                    &path,
                )
                .await?
                .is_some()
            {
                return Ok(());
            }
        }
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
        self.persist_cleanup_session(agent, expected, None, workspace, false)
            .await
    }

    /// A legacy command without an incarnation must match the literal cwd
    /// and any generation it supplied; it cannot adopt a newer execution.
    pub(super) async fn persist_command_session_before_removal(
        &self,
        agent: &AgentId,
        expected_generation: Option<u64>,
        expected_incarnation: Option<uuid::Uuid>,
        workspace: &Path,
    ) -> Result<()> {
        if self
            .preserve_review_session(
                &agent.0,
                expected_generation,
                expected_incarnation,
                workspace,
            )
            .await?
            .is_some()
        {
            return Ok(());
        }
        self.persist_cleanup_session(
            agent,
            expected_generation.zip(expected_incarnation),
            expected_generation,
            workspace,
            true,
        )
        .await
    }

    async fn persist_cleanup_session(
        &self,
        agent: &AgentId,
        expected: Option<(u64, uuid::Uuid)>,
        expected_generation: Option<u64>,
        workspace: &Path,
        require_literal_path: bool,
    ) -> Result<()> {
        let Some(store) = self.signal_tx.durable_store() else {
            return Ok(());
        };
        let matches = |e: &SessionExecution| {
            let path_matches = e
                .cwd
                .as_deref()
                .is_some_and(|p| Path::new(p).as_os_str() == workspace.as_os_str());
            match expected {
                Some(tuple) => {
                    (e.key.generation, e.key.incarnation) == tuple
                        && (!require_literal_path || path_matches)
                }
                None => {
                    expected_generation.is_none_or(|generation| e.key.generation == generation)
                        && path_matches
                }
            }
        };
        let addresses_same_execution = |e: &SessionExecution| {
            expected.is_some_and(|tuple| (e.key.generation, e.key.incarnation) == tuple)
        };
        if let Some(locator) = store.session_locator(agent.0.clone()).await? {
            if let Some(execution) = locator.execution.as_ref() {
                if matches(execution) {
                    return Ok(());
                }
                if addresses_same_execution(execution) {
                    return Err(ambiguous_cwd());
                }
            }
        }
        let record = match expected {
            Some((generation, incarnation)) => {
                store
                    .exited_agent((agent.0.clone(), Some(generation), Some(incarnation)))
                    .await?
            }
            None => self.latest_session_exit(agent).await,
        };
        if let Some(e) = store.session_execution(agent.0.clone()).await? {
            if matches(&e) {
                let record = record.clone().filter(|r| key_matches(r, &e.key));
                store.persist_exact_session_locator(record, e).await?;
                return Ok(());
            }
            if addresses_same_execution(&e) {
                return Err(ambiguous_cwd());
            }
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

    /// Legacy removals may use the original session journal as independent
    /// proof. Never backfill repository identity from the caller or current origin.
    pub(super) async fn cleanup_session_repo(
        &self,
        key: &CleanupExecutionKey,
        cwd: &Path,
    ) -> Result<SessionRepo> {
        let store = self.signal_tx.durable_store().ok_or_else(ambiguous_cwd)?;
        let mut repo = None;
        for execution in [
            store
                .session_locator(key.agent_id.0.clone())
                .await?
                .and_then(|l| l.execution),
            store.session_execution(key.agent_id.0.clone()).await?,
        ]
        .into_iter()
        .flatten()
        {
            if Some(execution.key.generation) != key.execution_generation
                || Some(execution.key.incarnation) != key.spawn_incarnation_id
            {
                continue;
            }
            if execution.cwd.as_deref() != cwd.to_str() {
                return Err(ambiguous_cwd());
            }
            let candidate = execution.repo.ok_or_else(ambiguous_cwd)?;
            if repo.as_ref().is_some_and(|prior| prior != &candidate) {
                return Err(ambiguous_cwd());
            }
            repo = Some(candidate);
        }
        if repo.is_none() {
            repo = self
                .preserve_review_session(
                    &key.agent_id.0,
                    key.execution_generation,
                    key.spawn_incarnation_id,
                    cwd,
                )
                .await?;
        }
        repo.ok_or_else(ambiguous_cwd)
    }

    /// Return the exact prior execution that witnesses a replacement. The
    /// caller holds the workspace reservation and physical store lock.
    pub(super) async fn persist_owned_session_before_replacement(
        &self,
        agent: &AgentId,
        binding: &repo::RepoBinding,
        workspace: &Path,
    ) -> Result<Option<CleanupExecutionKey>> {
        let Some(store) = self.signal_tx.durable_store() else {
            return Ok(None);
        };
        let expected_repo = session_repo(binding);
        let matches = |e: &SessionExecution| {
            e.key.agent_id == agent.0
                && e.repo.as_ref() == Some(&expected_repo)
                && e.cwd
                    .as_deref()
                    .is_some_and(|p| Path::new(p).as_os_str() == workspace.as_os_str())
        };

        // begin_session_attempt retains the last recorded execution separately
        // from the pending replacement. Never derive authority from the new
        // attempt, or from the most recent exit of an unrelated workspace.
        let prior = store.session_execution(agent.0.clone()).await?;
        if prior.as_ref().is_some_and(|e| !matches(e)) {
            return Err(ambiguous_cwd());
        }
        let expected = prior
            .as_ref()
            .map(|e| (e.key.generation, e.key.incarnation));
        self.persist_cleanup_session(agent, expected, None, workspace, true)
            .await?;
        let locator = store
            .session_locator(agent.0.clone())
            .await?
            .and_then(|locator| locator.execution)
            .filter(matches)
            .filter(|e| expected.is_none_or(|tuple| (e.key.generation, e.key.incarnation) == tuple))
            .ok_or_else(ambiguous_cwd)?;
        Ok(Some(CleanupExecutionKey {
            agent_id: agent.clone(),
            execution_generation: Some(locator.key.generation),
            spawn_incarnation_id: Some(locator.key.incarnation),
        }))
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
            .map(|(url, owner)| repo_binding_for_command(url, owner))
            .transpose()?;
        let engine = self.clone();
        blocking_phase(move || {
            if let Some(binding) = binding {
                let stores = engine.repo_store()?;
                let resolved = stores.lookup(&binding)?.ok_or_else(ambiguous_cwd)?;
                if resolved.layout().worktree_path(&agent)?.as_os_str() != cwd.as_os_str() {
                    return Err(ambiguous_cwd());
                }
                stores.verify_workspace(&resolved, &cwd)?;
            } else {
                let relative = Path::new(&agent).join("scratch");
                if roots.agents.path().join(&relative).as_os_str() != cwd.as_os_str()
                    || !roots.agents.is_directory(&relative)?
                {
                    return Err(ambiguous_cwd());
                }
            }
            if cwd.canonicalize().ok().as_deref().map(Path::as_os_str) != Some(cwd.as_os_str()) {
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
                // Purge itself can unlink the scratch cwd. Keep an exact
                // locator until the final receipt is durable, including when
                // the only starting evidence was an extant v35 workspace.
                let locator_revision = if let Some(loc) = locator
                    .as_ref()
                    .filter(|l| l.execution.as_ref() == Some(&execution))
                {
                    Some(loc.revision)
                } else {
                    let owning_exit = record.filter(|r| key_matches(r, &execution.key));
                    store
                        .persist_exact_session_locator(owning_exit, execution.clone())
                        .await?;
                    store
                        .session_locator(agent_id.0.clone())
                        .await?
                        .map(|l| l.revision)
                };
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
        let agent_target = targets.agent.clone();
        let agent_relative = PathBuf::from(&agent.0);
        let proof_roots = roots.clone();
        let proof_path = agent_relative.clone();
        git_blocking_phase(move || {
            #[cfg(test)]
            if let Some(gate) = transcript_gate {
                gate.wait();
            }
            // Session ownership does not authorize removal of a quarantined
            // linked checkout. Recheck even when resuming a pending receipt,
            // before deleting the transcript or touching either artifact root.
            verify_purge_agent(&proof_roots, &proof_path, agent_target.as_ref())?;
            workspace_removal::verify_agent_subtree(&proof_roots, &proof_path)?;
            unlink_target(&proof_roots.claude_projects, transcript.as_ref())
        })
        .await?;

        let foreign = vec![(roots.agents.clone(), agent_relative.clone())];
        let cleanup = move || {
            #[cfg(test)]
            if let Some(gate) = artifact_gate.as_ref() {
                gate.wait();
            }
            verify_purge_agent(&roots, &agent_relative, targets.agent.as_ref())?;
            if let Some(target) = targets.agent.as_ref() {
                workspace_removal::unlink_agent_subtree(
                    &roots,
                    &agent_relative,
                    Some((target.target_device, target.target_inode)),
                    None,
                )?;
                roots.agents.sync_directory()?;
            }
            unlink_target(&roots.runtime_private, targets.runtime.as_ref())
        };
        self.with_foreign_reclaim(&agent.0, &foreign, || git_blocking_phase(cleanup.clone()))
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
    store
        .retire_completed_session(receipt.execution.key.clone(), receipt.locator_revision)
        .await?;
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

fn verify_purge_agent(
    roots: &CleanupRoots,
    relative: &Path,
    target: Option<&DurableRelativePath>,
) -> Result<()> {
    if target.is_some_and(|target| {
        !RuntimeEngine::durable_root_matches(&roots.agents, target)
            || relative != Path::new(&target.relative)
    }) || roots
        .agents
        .directory_identity(relative)?
        .is_some_and(|actual| {
            target.map(|target| (target.target_device, target.target_inode)) != Some(actual)
        })
    {
        return Err(RuntimeError::Other(
            "session purge agent target changed".into(),
        ));
    }
    Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ws_client::DurableSignalStore;
    use uuid::Uuid;

    #[test]
    fn parked_claude_session_requires_the_child_profile() {
        use crate::adapter::{Adapter, ClaudeAdapter, TailerEntry, TurnBoundary};
        use std::io::Write;

        let _guard = claude_config_guard_for_test();
        let disk = tempfile::tempdir().unwrap();
        let root = disk.path().canonicalize().unwrap();
        let roots = CleanupRoots::admit(&root.join("repos")).unwrap();
        let cwd = roots.worktrees.path().join("repo/42");
        std::fs::create_dir_all(&cwd).unwrap();
        let project = crate::adapter::claude_jsonl::project_dir_for_exact_cwd(&cwd);
        std::fs::create_dir_all(&project).unwrap();
        let line = format!("{}\n", serde_json::json!({"sessionId":"sess-1","cwd":cwd}));
        std::fs::write(project.join("sess-1.jsonl"), &line).unwrap();
        let verify = |env: &crate::kbs::SecretMap| {
            verify_parked_session(
                &roots,
                &Default::default(),
                &cwd,
                ParkedSessionSource::for_spawn("claude", env),
                "sess-1",
            )
        };
        let mut env = crate::kbs::SecretMap::new();
        verify(&env).unwrap();

        // Exercise the unset macOS launch variable on every test host.
        let home = root.join("child-home");
        env.insert("HOME".into(), home.display().to_string().into());
        let implicit = ParkedSessionSource::claude(&env, None);
        assert!(
            matches!(&implicit, ParkedSessionSource::Claude(dir) if *dir == home.join(".claude"))
        );
        assert!(
            verify_parked_session(&roots, &Default::default(), &cwd, implicit, "sess-1").is_err()
        );
        // The runtime's explicit config still wins over a different HOME.
        verify(&env).unwrap();

        let profile = root.join("other");
        env.insert(
            "CLAUDE_CONFIG_DIR".into(),
            profile.display().to_string().into(),
        );
        let other = profile.join("projects").join(project.file_name().unwrap());
        std::fs::create_dir_all(&other).unwrap();
        assert!(verify(&env).is_err());
        std::fs::write(other.join("sess-1.jsonl"), &line).unwrap();
        assert!(verify(&env).is_err());
        std::fs::remove_file(project.join("sess-1.jsonl")).unwrap();
        assert!(verify(&env).is_err());
        let alias = root.join("alias");
        std::os::unix::fs::symlink(profile, &alias).unwrap();
        env.insert(
            "CLAUDE_CONFIG_DIR".into(),
            alias.display().to_string().into(),
        );
        assert!(verify(&env).is_err());

        // An explicit override selecting the monitored profile is safe.
        let config = roots.claude_projects.path().parent().unwrap();
        env.insert(
            "CLAUDE_CONFIG_DIR".into(),
            config.display().to_string().into(),
        );
        std::fs::write(project.join("sess-1.jsonl"), line).unwrap();
        verify(&env).unwrap();
        let mut tailer = ClaudeAdapter
            .create_session_tailer(&cwd, Some("sess-1"))
            .unwrap();
        let append_turn = |dir: &Path, text: &str| {
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(dir.join("sess-1.jsonl"))
                .unwrap();
            writeln!(
                file,
                "{}",
                serde_json::json!({"type":"user","message":{"role":"user","content":"go"}})
            )
            .unwrap();
            writeln!(file, "{}", serde_json::json!({"type":"assistant","message":{
                "role":"assistant", "content":[{"type":"text","text":text}], "stop_reason":"end_turn",
                "usage":{"input_tokens":1,"output_tokens":1}
            }})).unwrap();
        };
        append_turn(&other, "unmonitored");
        append_turn(&project, "resumed");
        let entries = tailer.flush();
        let events: Vec<_> = entries
            .iter()
            .filter_map(|entry| match entry {
                TailerEntry::TurnBoundary(TurnBoundary::Start) => Some("start"),
                TailerEntry::AgentMessage { text } => Some(text.as_str()),
                TailerEntry::TurnBoundary(TurnBoundary::End) => Some("end"),
                _ => None,
            })
            .collect();
        assert_eq!(events, ["start", "resumed", "end"]);
    }

    struct Fixture {
        disk: tempfile::TempDir,
        agent: AgentId,
        token: Uuid,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                disk: tempfile::tempdir().unwrap(),
                agent: AgentId::new("84137"),
                token: Uuid::new_v4(),
            }
        }

        async fn engine_at(&self, mount: &str) -> RuntimeEngine {
            let path = self.disk.path();
            let repos = path.join(mount);
            let mut engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
            engine.cleanup_roots = Some(
                CleanupRoots::admit_with(&repos, &path.join("claude"), &path.join("codex"))
                    .unwrap(),
            );
            let store = Arc::new(
                DurableSignalStore::open(path, "01TEST00000000000000000000")
                    .await
                    .unwrap(),
            );
            engine.install_durable_signal_store(store).await.unwrap();
            engine
        }

        async fn launch(
            &self,
            engine: &RuntimeEngine,
            generation: u64,
            incarnation: Uuid,
        ) -> (PathBuf, PathBuf) {
            let roots = engine.cleanup_roots.as_ref().unwrap();
            let cwd = roots.agents.path().join(&self.agent.0).join("scratch");
            std::fs::create_dir_all(&cwd).unwrap();
            let project = crate::adapter::claude_jsonl::project_dir_for_exact_cwd(&cwd);
            let transcript = roots
                .claude_projects
                .path()
                .join(project.file_name().unwrap());
            std::fs::create_dir_all(&transcript).unwrap();
            std::fs::write(transcript.join("sess.jsonl"), b"transcript").unwrap();
            engine
                .begin_session_attempt(&self.agent, "task", Some(generation), Some(incarnation))
                .await
                .unwrap();
            engine
                .record_session_cwd(
                    &self.agent,
                    "task",
                    Some(generation),
                    Some(incarnation),
                    None,
                    &cwd,
                )
                .await
                .unwrap();
            (cwd, transcript)
        }

        fn command(&self, task: &str) -> Command {
            Command::PurgeAgentSession {
                agent_id: self.agent.clone(),
                task_id: task.into(),
                expected_execution_generation: 0,
                expected_spawn_incarnation_id: self.token,
                repo_url: None,
                verified_owner: None,
                worktree_path: None,
            }
        }
    }

    #[tokio::test]
    async fn session_paths_survive_unlink_restart_and_mount_rename_and_replay() {
        let f = Fixture::new();
        let engine = f.engine_at("repos").await;
        let (cwd, transcript) = f.launch(&engine, 0, f.token).await;
        engine
            .persist_owned_session_before_removal(&f.agent, Some((0, f.token)), &cwd)
            .await
            .unwrap();
        std::fs::remove_dir(&cwd).unwrap();
        drop(engine);
        std::fs::rename(f.disk.path().join("repos"), f.disk.path().join("renamed")).unwrap();
        let engine = f.engine_at("renamed").await;
        let metadata = engine
            .exited_export_metadata(&f.agent, engine.cleanup_roots.as_ref().unwrap())
            .await
            .unwrap();
        assert_eq!(metadata.execution.unwrap().cwd.as_deref(), cwd.to_str());
        engine
            .handle_command_with_id(f.command("task"), Some("invalidation"))
            .await
            .unwrap();
        assert!(!transcript.exists());
        drop(engine); // Simulate ACK loss followed by runtime restart.

        let engine = f.engine_at("renamed").await;
        let (_, new_transcript) = f.launch(&engine, 1, Uuid::new_v4()).await;
        let replacement_artifacts = engine
            .cleanup_roots
            .as_ref()
            .unwrap()
            .runtime_private
            .path()
            .join(&f.agent.0);
        std::fs::create_dir_all(&replacement_artifacts).unwrap();
        std::fs::write(replacement_artifacts.join("recording"), b"replacement").unwrap();
        for id in ["invalidation", "direct-delete", "task-retention"] {
            engine
                .handle_command_with_id(f.command("task"), Some(id))
                .await
                .unwrap();
        }
        assert!(new_transcript.join("sess.jsonl").exists());
        assert!(replacement_artifacts.join("recording").exists());
        let err = engine
            .handle_command_with_id(f.command("different-task"), Some("direct-delete"))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("conflict"), "{err}");
    }

    #[tokio::test]
    async fn session_paths_partial_receipt_retries_only_original_targets() {
        let _executors = crate::blocking::isolate_test_executors(2, 4);
        let f = Fixture::new();
        let engine = f.engine_at("repos").await;
        let (cwd, transcript) = f.launch(&engine, 0, f.token).await;
        let path = engine
            .cleanup_roots
            .as_ref()
            .unwrap()
            .runtime_private
            .path()
            .join(&f.agent.0);
        std::fs::create_dir(&path).unwrap();
        let aside = path.with_extension("original");
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        *engine.cleanup_artifact_gate.lock().unwrap() = Some(gate.clone());
        let purge = tokio::spawn({
            let engine = engine.clone();
            let command = f.command("task");
            async move {
                engine
                    .handle_command_with_id(command, Some("partial"))
                    .await
            }
        });
        tokio::time::timeout(std::time::Duration::from_secs(10), gate.wait_for_entries(1))
            .await
            .unwrap();
        assert!(!transcript.exists());
        std::fs::rename(&path, &aside).unwrap();
        std::fs::create_dir(&path).unwrap();
        gate.release();
        assert!(purge.await.unwrap().is_err());
        assert!(path.exists());
        assert!(!cwd.exists());
        assert!(engine
            .signal_tx
            .durable_store()
            .unwrap()
            .session_locator(f.agent.0.clone())
            .await
            .unwrap()
            .is_some());
        // Restore the exact target and prove recovery from the pending receipt,
        // not from re-snapshotting the current namespace.
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(aside, &path).unwrap();
        drop(engine);
        let engine = f.engine_at("repos").await;
        engine
            .handle_command_with_id(f.command("task"), Some("partial"))
            .await
            .unwrap();
        assert!(!path.exists());
        assert!(engine
            .signal_tx
            .durable_store()
            .unwrap()
            .session_locator(f.agent.0.clone())
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn session_paths_restarts_after_linked_pointer_unlink_without_quarantining_sibling() {
        let _executors = crate::blocking::isolate_test_executors(2, 4);
        let f = Fixture::new();
        let engine = f.engine_at("repos").await;
        let (cwd, transcript) = f.launch(&engine, 0, f.token).await;
        engine
            .persist_owned_session_before_removal(&f.agent, Some((0, f.token)), &cwd)
            .await
            .unwrap();

        let roots = engine.cleanup_roots.as_ref().unwrap();
        let stores = roots.repo_store.as_ref().clone();
        let binding = repo::RepoBinding::local(Path::new("/test/linked-retry")).unwrap();
        let (resolved, _) = crate::engine::fork_capture::tests::fixture_store(&stores, &binding);
        let sibling = resolved.layout().worktree_path("sibling").unwrap();
        worktree::add_detached_to_absent_path(&resolved.bare().descriptor_path(), &sibling, "HEAD")
            .unwrap();
        std::fs::write(sibling.join("keep"), b"dirty sibling").unwrap();
        let mut linked =
            crate::linked_repos::LinkedRepoReconciler::new(stores.clone(), &cwd, &f.agent.0)
                .unwrap();
        let (checkout, _) = linked
            .claim("linked", &binding, &resolved)
            .unwrap()
            .unwrap();
        worktree::add_detached_to_absent_path(
            &resolved.bare().descriptor_path(),
            &linked.checkout_destination("linked"),
            "HEAD",
        )
        .unwrap();

        // Stop the enclosing command after its durable receipt and transcript
        // removal. Simulate an interrupted linked teardown at its last unlink.
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        *engine.cleanup_artifact_gate.lock().unwrap() = Some(gate.clone());
        let purge = tokio::spawn({
            let engine = engine.clone();
            let command = f.command("task");
            async move {
                engine
                    .handle_command_with_id(command, Some("linked-restart"))
                    .await
            }
        });
        tokio::time::timeout(std::time::Duration::from_secs(10), gate.wait_for_entries(1))
            .await
            .unwrap();
        assert!(!transcript.exists());
        let guard = roots.repo_locks.acquire_normalized(resolved.bucket()).await;
        let witness = stores.verify_workspace(&resolved, &checkout).unwrap();
        stores
            .record_linked_unlink(&resolved, &checkout, &witness)
            .unwrap();
        witness.remove_regular(Path::new(".git")).unwrap();
        witness.sync_directory().unwrap();
        // Keep the lock until the worker refuses rather than allowing cleanup
        // now; the same durable state is then replayed by a fresh runtime.
        drop(release);
        assert!(purge.await.unwrap().is_err());
        drop(guard);
        assert!(checkout.exists());
        drop(engine);

        let engine = f.engine_at("repos").await;
        let stores = engine.repo_store().unwrap();
        let reopened = stores.lookup(&binding).unwrap().unwrap();
        stores.verify_workspace(&reopened, &sibling).unwrap();
        let proof = stores.linked_unlink_proof(&checkout).unwrap().unwrap();
        let original = checkout.with_extension("original");
        std::fs::rename(&checkout, &original).unwrap();
        std::fs::create_dir(&checkout).unwrap();
        assert!(stores
            .resume_linked_unlink(&reopened, &checkout, &proof)
            .is_err());
        assert!(checkout.exists());
        std::fs::remove_dir(&checkout).unwrap();
        std::fs::rename(&original, &checkout).unwrap();

        engine
            .handle_command_with_id(f.command("task"), Some("linked-restart"))
            .await
            .unwrap();
        assert!(!cwd.exists());
        assert!(stores.linked_unlink_proof(&checkout).unwrap().is_none());
        let reopened = stores.lookup(&binding).unwrap().unwrap();
        stores.verify_workspace(&reopened, &sibling).unwrap();
        assert_eq!(
            std::fs::read(sibling.join("keep")).unwrap(),
            b"dirty sibling"
        );
    }

    #[tokio::test]
    async fn session_paths_quarantined_linked_checkout_fences_initial_purge_and_retry() {
        let _executors = crate::blocking::isolate_test_executors(2, 4);
        for pending in [false, true] {
            let f = Fixture::new();
            let engine = f.engine_at("repos").await;
            let (cwd, transcript) = f.launch(&engine, 0, f.token).await;
            engine
                .persist_owned_session_before_removal(&f.agent, Some((0, f.token)), &cwd)
                .await
                .unwrap();

            let roots = engine.cleanup_roots.as_ref().unwrap();
            let volume = roots.repos.clone();
            let stores = roots.repo_store.as_ref().clone();
            let binding = repo::RepoBinding::local(Path::new("/test/linked-repo")).unwrap();
            let layout = stores.provisional(&binding).unwrap();
            let linked_store = stores
                .initialize(&layout, &binding, |staged| {
                    let bare = git2::Repository::init_bare(staged.descriptor_path()).unwrap();
                    bare.remote("origin", binding.endpoint()).unwrap();
                    let tree = bare.treebuilder(None).unwrap().write().unwrap();
                    let sig = git2::Signature::now("test", "test@example.com").unwrap();
                    bare.commit(
                        Some("HEAD"),
                        &sig,
                        &sig,
                        "seed",
                        &bare.find_tree(tree).unwrap(),
                        &[],
                    )
                    .unwrap();
                    Ok(())
                })
                .unwrap();
            let mut linked =
                crate::linked_repos::LinkedRepoReconciler::new(stores, &cwd, &f.agent.0).unwrap();
            let (checkout, exists) = linked
                .claim("linked", &binding, &linked_store)
                .unwrap()
                .unwrap();
            assert!(!exists);
            worktree::add_detached_to_absent_path(
                &linked_store.bare().descriptor_path(),
                &linked.checkout_destination("linked"),
                "HEAD",
            )
            .unwrap();
            let dirty = checkout.join("dirty.txt");
            std::fs::write(&dirty, b"unpublished work").unwrap();
            let manifest = roots
                .runtime_private
                .path()
                .join(&f.agent.0)
                .join("linked-repos.json");
            let saved_manifest = std::fs::read(&manifest).unwrap();
            workspace_removal::verify_agent_subtree(roots, Path::new(&f.agent.0)).unwrap();

            if pending {
                // Leave a pending receipt without deleting any target: change
                // the transcript inode after capture, then put it back.
                let gate = Arc::new(crate::blocking::DelayGate::default());
                let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
                *engine.cleanup_unlink_gate.lock().unwrap() = Some(gate.clone());
                let purge = tokio::spawn({
                    let engine = engine.clone();
                    let command = f.command("task");
                    async move { engine.handle_command_with_id(command, Some("purge")).await }
                });
                tokio::time::timeout(std::time::Duration::from_secs(10), gate.wait_for_entries(1))
                    .await
                    .unwrap();
                let original = transcript.with_extension("original");
                std::fs::rename(&transcript, &original).unwrap();
                std::fs::create_dir(&transcript).unwrap();
                gate.release();
                assert!(purge.await.unwrap().is_err());
                std::fs::remove_dir(&transcript).unwrap();
                std::fs::rename(&original, &transcript).unwrap();
            }
            drop(engine);
            repo::RepoStore::quarantine_offline(
                volume,
                linked_store.bucket(),
                &[binding.endpoint().into()],
            )
            .unwrap();

            let engine = f.engine_at("repos").await;
            let store = engine.signal_tx.durable_store().unwrap();
            let lookup = || {
                store.check_session_purge(
                    key(&f.agent, "task", 0, f.token),
                    "unused-command-id".into(),
                    [0; 32],
                )
            };
            assert_eq!(lookup().await.unwrap().is_some(), pending);
            let error = engine
                .handle_command_with_id(f.command("task"), Some("purge"))
                .await
                .unwrap_err();
            assert!(error.to_string().contains("quarantined"), "{error}");
            assert_eq!(std::fs::read(&dirty).unwrap(), b"unpublished work");
            assert!(checkout.join(".git").exists());
            assert_eq!(std::fs::read(&manifest).unwrap(), saved_manifest);
            assert!(transcript.join("sess.jsonl").exists());
            assert!(lookup().await.unwrap().is_none_or(|r| !r.complete));
            assert!(store
                .session_locator(f.agent.0.clone())
                .await
                .unwrap()
                .is_some());
        }
    }

    #[tokio::test]
    async fn session_paths_same_checkout_new_execution_fences_first_purge() {
        let f = Fixture::new();
        let engine = f.engine_at("repos").await;
        let (_, transcript) = f.launch(&engine, 0, f.token).await;
        let same_generation_replacement = Uuid::new_v4();
        let (cwd, _) = f.launch(&engine, 0, same_generation_replacement).await;
        let artifact = cwd.parent().unwrap().join("retained");
        std::fs::write(&artifact, b"replacement").unwrap();
        drop(engine);
        let engine = f.engine_at("repos").await;
        let error = engine
            .handle_command_with_id(f.command("task"), Some("late"))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("fenced"), "{error}");
        assert!(transcript.exists());
        assert_eq!(std::fs::read(artifact).unwrap(), b"replacement");
    }

    #[tokio::test]
    async fn session_paths_unknown_history_is_not_never_launched() {
        let f = Fixture::new();
        let engine = f.engine_at("repos").await;
        let roots = engine.cleanup_roots.as_ref().unwrap();
        let relative = Path::new(&f.agent.0).join("scratch");
        std::fs::create_dir_all(roots.agents.path().join(&relative)).unwrap();
        let witness = RuntimeEngine::durable_relative_path(
            &roots.agents,
            &relative,
            roots.agents.directory_identity(&relative).unwrap(),
        )
        .unwrap();
        std::fs::remove_dir(roots.agents.path().join(&relative)).unwrap();
        let generation = Some(0);
        let incarnation = Some(f.token);
        let retired = RuntimeEngine::exited_agent_record(
            &f.agent,
            generation,
            incarnation,
            &Signal::AgentExited {
                agent_id: f.agent.clone(),
                execution_generation: generation,
                spawn_incarnation_id: incarnation,
                exit_code: Some(0),
                signal: None,
                exit_reason: ExitReason::Clean,
            },
            true,
            Some(witness),
            None,
            None,
            None,
            Default::default(),
        )
        .unwrap();
        engine.exited_agents.write().await.insert(
            CleanupExecutionKey {
                agent_id: f.agent.clone(),
                execution_generation: generation,
                spawn_incarnation_id: incarnation,
            },
            retired,
        );
        let store = engine.signal_tx.durable_store().unwrap();
        store.register_agent_task(&f.agent.0, "task").await.unwrap();
        let mut command = f.command("task");
        if let Command::PurgeAgentSession { worktree_path, .. } = &mut command {
            *worktree_path = Some(roots.agents.path().join(relative).to_str().unwrap().into());
        }
        let error = engine
            .handle_command_with_id(command, Some("historical"))
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains("cwd cannot be proven"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn session_paths_only_positive_initial_no_launch_proof_allows_purge_without_cwd() {
        let f = Fixture::new();
        let engine = f.engine_at("repos").await;
        let owner = VerifiedRepoOwner {
            provider: crate::types::GitProviderKind::Gitlab,
            forge_origin: "https://forge.example".into(),
            repository_id: "51".into(),
        };
        let git = GitConfig {
            repo_url: "https://forge.example/o/r.git".into(),
            verified_owner: owner,
            git_token: crate::kbs::SecretString::new("".into()),
            auth_scheme: None,
            worktree: WorktreeKind::Detached {
                parent_branch: "main".into(),
            },
            user_name: None,
            user_email: None,
        };
        let failed_resume = AgentId::new("84138");
        let resume_token = Uuid::new_v4();
        engine
            .begin_session_attempt(&failed_resume, "task", Some(1), Some(resume_token))
            .await
            .unwrap();
        engine
            .record_prelaunch_no_session(&failed_resume, "task", Some(1), Some(resume_token), &git)
            .await
            .unwrap();
        assert!(engine
            .purge_session(
                failed_resume,
                "task".into(),
                1,
                resume_token,
                SessionHints::new(None, None, None).unwrap(),
                Some("failed-resume".into())
            )
            .await
            .is_err());

        engine
            .begin_session_attempt(&f.agent, "task", Some(0), Some(f.token))
            .await
            .unwrap();
        engine
            .record_prelaunch_no_session(&f.agent, "task", Some(0), Some(f.token), &git)
            .await
            .unwrap();
        let artifact = engine
            .cleanup_roots
            .as_ref()
            .unwrap()
            .runtime_private
            .path()
            .join(&f.agent.0);
        std::fs::create_dir(&artifact).unwrap();
        drop(engine);
        let engine = f.engine_at("repos").await;
        engine
            .handle_command_with_id(f.command("task"), Some("never-launched"))
            .await
            .unwrap();
        assert!(!artifact.exists());
    }
}
