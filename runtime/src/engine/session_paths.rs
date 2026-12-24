//! Session paths are historical data, not Git checkout destinations.
use super::*;
use crate::safe_remove::PinnedRoot;
use crate::types::VerifiedRepoOwner;
use crate::ws_client::{ExitedAgentRecord, SessionExecution, SessionExecutionKey, SessionRepo};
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

    pub(super) fn check_address(
        &self,
        repo: Option<&SessionRepo>,
        cwd: Option<&str>,
    ) -> Result<()> {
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

pub(super) fn witness_path(
    roots: &CleanupRoots,
    record: &ExitedAgentRecord,
    saved: &Path,
) -> Result<PathBuf> {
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
                stores.open_workspace(&resolved, &cwd)?;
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

    /// Return the prior execution that witnesses a replacement under the
    /// workspace reservation and physical store lock.
    pub(super) async fn owned_session_before_replacement(
        &self,
        agent: &AgentId,
        binding: &repo::RepoBinding,
        workspace: &Path,
    ) -> Result<Option<CleanupExecutionKey>> {
        let Some(store) = self.signal_tx.durable_store() else {
            return Ok(None);
        };
        let execution = match store.session_execution(agent.0.clone()).await? {
            Some(execution) => execution,
            None => {
                let record = self
                    .latest_session_exit(agent)
                    .await
                    .ok_or_else(ambiguous_cwd)?;
                self.legacy_execution(&record, workspace).await?
            }
        };
        if execution.key.agent_id != agent.0
            || execution.repo.as_ref() != Some(&session_repo(binding))
            || execution.cwd.as_deref().map(Path::new) != Some(workspace)
        {
            return Err(ambiguous_cwd());
        }
        Ok(Some(CleanupExecutionKey {
            agent_id: agent.clone(),
            execution_generation: Some(execution.key.generation),
            spawn_incarnation_id: Some(execution.key.incarnation),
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
                stores.open_workspace(&resolved, &cwd)?;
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
}

#[cfg(test)]
mod tests {
    use super::super::agent_sessions::{ConversationRecords, Provider, RemovalRecord};

    fn conversation_fixture() -> (tempfile::TempDir, PinnedRoot, ConversationRecords) {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let records = ConversationRecords::new(root.clone());
        records.import_legacy(&[]).unwrap();
        (dir, root, records)
    }

    #[tokio::test]
    async fn conversation_late_facts_cannot_revoke_resumability() {
        let (_dir, root, records) = conversation_fixture();
        let agent = AgentId::new("41");
        records
            .started(&agent, Provider::Codex, "thread", false, Some("prior"))
            .await
            .unwrap();
        records
            .resumable(&agent, Provider::Codex, "thread")
            .await
            .unwrap();
        records
            .started(&agent, Provider::Codex, "thread", false, None)
            .await
            .unwrap();
        records
            .before_use(&agent, Provider::Codex, "failed-resume")
            .await
            .unwrap();
        let reopened = ConversationRecords::new(root);
        let current = reopened.current(&agent).unwrap().unwrap();
        assert_eq!(current.id, "thread");
        assert!(current.resumable);
        assert_eq!(current.replaces.as_deref(), Some("prior"));
    }

    #[tokio::test]
    async fn shared_conversation_is_given_up_by_the_last_owner_even_across_restart() {
        let (_dir, root, records) = conversation_fixture();
        let first = AgentId::new("41");
        let second = AgentId::new("42");
        records
            .started(&first, Provider::Claude, "shared", true, None)
            .await
            .unwrap();
        records
            .before_use(&second, Provider::Claude, "shared")
            .await
            .unwrap();
        assert!(records.current(&second).unwrap().is_none());
        let mut release = RemovalRecord::new(&first);
        records
            .give_up_journal(uuid::Uuid::new_v4(), &mut release)
            .unwrap();
        assert!(release.conversations.is_empty());

        let reopened = ConversationRecords::new(root);
        reopened.import_legacy(&[]).unwrap();
        let mut last = RemovalRecord::new(&second);
        reopened
            .give_up_journal(uuid::Uuid::new_v4(), &mut last)
            .unwrap();
        assert_eq!(
            last.conversations.get("shared"),
            Some(&Some(Provider::Claude))
        );
        let error = reopened
            .before_use(&AgentId::new("43"), Provider::Codex, "shared")
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
    }

    #[tokio::test]
    async fn concurrent_conversation_removals_claim_one_exact_id() {
        let (_dir, _root, records) = conversation_fixture();
        let agents = [AgentId::new("41"), AgentId::new("42")];
        for agent in &agents {
            records
                .before_use(agent, Provider::Opencode, "ses_fixture")
                .await
                .unwrap();
        }
        let gate = std::sync::Barrier::new(2);
        let claims = std::thread::scope(|scope| {
            agents
                .iter()
                .map(|agent| {
                    let gate = &gate;
                    let records = &records;
                    scope.spawn(move || {
                        let mut record = RemovalRecord::new(agent);
                        gate.wait();
                        records
                            .give_up_journal(uuid::Uuid::new_v4(), &mut record)
                            .unwrap();
                        record.conversations.len()
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|worker| worker.join().unwrap())
                .sum::<usize>()
        });
        assert_eq!(claims, 1);
    }
    #[tokio::test]
    async fn released_journal_refuses_new_entries_until_its_move_finishes() {
        let (_dir, _root, records) = conversation_fixture();
        let agent = AgentId::new("41");
        records
            .before_use(&agent, Provider::Claude, "original")
            .await
            .unwrap();
        let mut removal = RemovalRecord::new(&agent);
        records
            .give_up_journal(Uuid::new_v4(), &mut removal)
            .unwrap();
        let error = records
            .before_use(&agent, Provider::Claude, "fresh")
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);

        let journal = records.journal_root().unwrap();
        std::fs::rename(journal.path().join("41"), journal.path().join(".unc-moved")).unwrap();
        records
            .journal_moved(&agent, removal.released_journal.unwrap())
            .unwrap();
        records
            .before_use(&agent, Provider::Claude, "fresh")
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn damaged_conversation_files_do_not_block_other_agents() {
        let (_dir, root, records) = conversation_fixture();
        let good = AgentId::new("41");
        let bad = AgentId::new("42");
        for (id, resumable) in [("prior", false), ("current", true)] {
            records
                .started(&good, Provider::Codex, id, resumable, None)
                .await
                .unwrap();
        }
        let sessions = records.journal_root().unwrap();
        let bytes = std::fs::read(sessions.path().join("41")).unwrap();
        let split = bytes.iter().position(|&b| b == b'\n').unwrap() + 1;
        let mut damaged = bytes[..split].to_vec();
        damaged.extend(b"{bad-row}\n");
        damaged.extend(&bytes[split..]);
        std::fs::write(sessions.path().join("41"), damaged).unwrap();
        std::fs::write(sessions.path().join("42"), "bad header\n").unwrap();
        std::fs::write(sessions.path().join("bad.name"), "untouched").unwrap();
        let trash = root.path().join(".trash").join(Uuid::new_v4().to_string());
        std::fs::create_dir(&trash).unwrap();
        std::fs::write(trash.join("record.json"), "bad manifest").unwrap();

        let reopened = ConversationRecords::new(root);
        reopened.import_legacy(&[]).unwrap();
        let current = reopened.current(&good).unwrap().unwrap();
        assert_eq!(current.id, "current");
        assert!(current.resumable);
        reopened
            .started(&bad, Provider::Claude, "replace", false, None)
            .await
            .unwrap();
        assert!(std::fs::read_dir(sessions.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".unc-invalid-")
        }));
        assert!(trash.join("record.json").exists());
    }

    #[test]
    fn malformed_legacy_claim_is_skipped_among_valid_facts() {
        use super::super::agent_sessions::LegacyClaim;
        let (_dir, _root, records) = conversation_fixture();
        let claim = |id: &str, ordinal| LegacyClaim {
            agent_id: "41".into(),
            id: id.into(),
            provider: None,
            generation: 1,
            ordinal,
            resumable: true,
            replaces: None,
            current: true,
        };
        records
            .import_legacy(&[
                claim("valid", 1),
                claim("invalid/name", 2),
                claim("latest", 3),
            ])
            .unwrap();
        let agent = AgentId::new("41");
        assert_eq!(records.current(&agent).unwrap().unwrap().id, "latest");
        let mut removal = RemovalRecord::new(&agent);
        records
            .give_up_journal(Uuid::new_v4(), &mut removal)
            .unwrap();
        assert_eq!(
            removal.conversations.into_keys().collect::<Vec<_>>(),
            ["latest", "valid"]
        );
    }

    use super::*;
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
}
