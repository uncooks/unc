//! Exact session identity and non-evicting purge obligations.
use super::*;

const PREFIX: &str = "metadata.session.v1.";
const MAX_RECEIPTS: usize = 32_768;
const MAX_COMMAND_IDS: usize = 32;

/// Scoped to this runtime by the private runtime-specific signal directory.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionExecutionKey {
    pub agent_id: String,
    pub task_id: String,
    pub generation: u64,
    pub incarnation: Uuid,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionRepo {
    pub endpoint_key: String,
    pub owner: crate::repo::RepoOwner,
}

/// A missing cwd is positive evidence only for a terminal, never-launched
/// first execution. An incomplete attempt has no SessionExecution at all.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionExecution {
    pub key: SessionExecutionKey,
    pub repo: Option<SessionRepo>,
    pub cwd: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionPurgeTargets {
    pub transcript: Option<DurableRelativePath>,
    pub agent: Option<DurableRelativePath>,
    pub runtime: Option<DurableRelativePath>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionPurgeReceipt {
    pub execution: SessionExecution,
    pub targets: SessionPurgeTargets,
    pub locator_revision: Option<Uuid>,
    pub commands: BTreeMap<String, [u8; 32]>,
    pub complete: bool,
}

/// Independent of the latest candidate cwd and of terminal envelope compaction.
/// Only verified checkout creation and an installed handle can supply this.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReviewProof {
    pub execution: SessionExecution,
    pub workspace: DurableRelativePath,
    pub bare: DurableRelativePath,
    pub installed: bool,
}

impl ReviewProof {
    pub(crate) fn same_checkout(&self, other: &Self) -> bool {
        self.workspace == other.workspace
            && self.bare == other.bare
            && self.execution.repo == other.execution.repo
            && self.execution.cwd == other.execution.cwd
            && self.execution.key.agent_id == other.execution.key.agent_id
            && self.execution.key.task_id == other.execution.key.task_id
    }

    fn valid_for(&self, attempt: &SessionExecutionKey) -> bool {
        let key = &self.execution.key;
        valid_execution(&self.execution)
            && self.execution.cwd.is_some()
            && self.execution.repo.is_some()
            && key.agent_id == attempt.agent_id
            && key.task_id == attempt.task_id
            && key.generation <= attempt.generation
            && valid_relative_path(&self.workspace, 2)
            && self.workspace.target_inode != 0
            && valid_relative_path(&self.bare, 1)
            && self.bare.target_inode != 0
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AgentSessions {
    attempt: SessionExecutionKey,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    review: Option<ReviewProof>,
    first: bool,
    execution: Option<SessionExecution>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
enum Entry {
    Agent(AgentSessions),
    Purge(SessionPurgeReceipt),
}

impl Entry {
    fn name(&self) -> String {
        match self {
            Self::Agent(a) => format!("{PREFIX}agent.{}.json", hex_encode(&a.attempt.agent_id)),
            Self::Purge(r) => {
                let key = &r.execution.key;
                format!(
                    "{PREFIX}purge.{}.{}.{}.json",
                    hex_encode(&key.agent_id),
                    key.generation,
                    key.incarnation
                )
            }
        }
    }
}

fn valid_key(k: &SessionExecutionKey) -> bool {
    !k.agent_id.is_empty()
        && k.agent_id.len() <= 64
        && crate::engine::is_safe_filename(&k.agent_id)
        && !k.task_id.is_empty()
        && k.task_id.len() <= 256
}

pub(super) fn valid_exact_cwd(s: &str) -> bool {
    let path = Path::new(s);
    s.len() <= 4096
        && !s.contains('\0')
        && path.is_absolute()
        && path.components().all(|c| {
            matches!(
                c,
                std::path::Component::RootDir | std::path::Component::Normal(_)
            )
        })
        && path.components().count() > 1
}

fn valid_execution(e: &SessionExecution) -> bool {
    valid_key(&e.key)
        && e.cwd.as_deref().map_or_else(
            || e.key.generation == 0 && e.repo.is_some(),
            valid_exact_cwd,
        )
}

#[derive(Default, Debug)]
pub(super) struct SessionJournal {
    agents: HashMap<String, AgentSessions>,
    receipts: HashMap<(String, u64, Uuid), SessionPurgeReceipt>,
    command_ids: HashMap<String, [u8; 32]>,
}

fn receipt_key(key: &SessionExecutionKey) -> (String, u64, Uuid) {
    (key.agent_id.clone(), key.generation, key.incarnation)
}

impl SessionJournal {
    pub(super) fn has_review(&self, id: &str) -> bool {
        self.agents
            .get(id)
            .is_some_and(|agent| agent.review.is_some())
    }

    /// A failed resume can advance the attempt without transferring the
    /// checkout. Only the physical proof owner can discard it.
    pub(super) fn review_for_cleanup(
        &self,
        id: &str,
        generation: Option<u64>,
        incarnation: Option<Uuid>,
    ) -> io::Result<Option<&ReviewProof>> {
        let Some(agent) = self.agents.get(id) else {
            return Ok(None);
        };
        let Some(proof) = agent.review.as_ref() else {
            return Ok(None);
        };
        let exact = |key: &SessionExecutionKey| {
            key.agent_id == id
                && Some(key.generation) == generation
                && Some(key.incarnation) == incarnation
        };
        if !exact(&proof.execution.key) {
            return Err(redacted_error("review checkout cleanup owner changed"));
        }
        Ok(Some(proof))
    }

    pub(super) fn owns_review(&self, record: &ExitedAgentRecord) -> bool {
        matches!(
            self.review_for_cleanup(
                &record.agent_id,
                record.execution_generation,
                record.spawn_incarnation_id
            ),
            Ok(Some(_))
        )
    }

    pub(super) fn execution(&self, agent: &str) -> Option<&SessionExecution> {
        self.agents.get(agent).and_then(|a| a.execution.as_ref())
    }

    pub(super) fn load(&mut self, dir: &OwnedFd, name: &str) -> io::Result<bool> {
        if !name.starts_with(PREFIX) {
            return Ok(false);
        }
        let (bytes, _) = read_regular_file(dir, name, MAX_EXITED_AGENT_BYTES)?;
        let entry: Entry = serde_json::from_slice(&bytes)?;
        if entry.name() != name {
            return Err(redacted_error("session journal identity mismatch"));
        }
        self.insert(entry)?;
        Ok(true)
    }

    fn insert(&mut self, entry: Entry) -> io::Result<()> {
        match entry {
            Entry::Agent(a) => {
                if !valid_key(&a.attempt)
                    || a.review.as_ref().is_some_and(|p| !p.valid_for(&a.attempt))
                    || a.execution.as_ref().is_some_and(|e| {
                        !valid_execution(e)
                            || e.key.agent_id != a.attempt.agent_id
                            || e.key.generation > a.attempt.generation
                    })
                {
                    return Err(redacted_error("invalid session attempt"));
                }
                self.agents.insert(a.attempt.agent_id.clone(), a);
            }
            Entry::Purge(r) => {
                let key = receipt_key(&r.execution.key);
                let old = self.receipts.get(&key);
                if !valid_execution(&r.execution)
                    || (old.is_none() && self.receipts.len() >= MAX_RECEIPTS)
                    || r.commands.is_empty()
                    || r.commands.len() > MAX_COMMAND_IDS
                    || [&r.targets.transcript, &r.targets.agent, &r.targets.runtime]
                        .into_iter()
                        .flatten()
                        .any(|p| {
                            !valid_relative_path(p, 1)
                                || p.target_device == 0
                                || p.target_inode == 0
                        })
                    || r.commands.iter().any(|(id, f)| {
                        id.is_empty()
                            || id.len() > 256
                            || self.command_ids.get(id).is_some_and(|found| {
                                found != f || old.is_none_or(|o| !o.commands.contains_key(id))
                            })
                    })
                {
                    return Err(redacted_error(
                        "invalid session purge receipt or capacity exhausted",
                    ));
                }
                self.command_ids.extend(r.commands.clone());
                self.receipts.insert(key, r);
            }
        }
        Ok(())
    }
}

impl DurableSignalOutbox {
    fn write_session_entry(&mut self, entry: Entry) -> io::Result<()> {
        let bytes = serde_json::to_vec(&entry)?;
        if bytes.len() as u64 > MAX_EXITED_AGENT_BYTES {
            return Err(redacted_error("session journal entry exceeds limit"));
        }
        write_atomic(&self.dir, &entry.name(), &bytes, true)?;
        sync_dir(&self.dir)?;
        self.exited.sidecars.session_journal.insert(entry)
    }
}

impl ExitedIndex {
    fn legacy_reviews(&self, id: &str) -> impl Iterator<Item = &ExitedAgentRecord> {
        self.by_agent
            .get(id)
            .into_iter()
            .flatten()
            .filter_map(|key| self.records.get(key))
            .filter(|r| {
                r.keep_worktree
                    && !r.physical_cleanup_complete
                    && !r.review_reservation
                    && r.bare_repo.as_ref().is_some_and(|b| b.target_inode == 0)
                    && r.worktree.as_ref().is_some_and(|p| p.target_inode != 0)
                    && r.worktree_disposition == ExitedAgentDisposition::Retained
                    && r.terminal_kind == ExitedAgentTerminalKind::AgentExited
            })
    }
}

impl DurableSignalStore {
    /// Retire the local owner after all moves and exact unregisters succeed;
    /// unacknowledged terminals remain in the FIFO with their original identity.
    pub(crate) async fn retire_removed_agent_workspace(
        &self,
        id: String,
        full: bool,
    ) -> io::Result<Vec<ExitedAgentRecord>> {
        let persisted = self.persisted_tx.clone();
        self.writer
            .run(move |o| {
                let keys = o.exited.by_agent.get(&id).cloned().unwrap_or_default();
                for key in &keys {
                    let Some(mut exit) = o.exited.records.get(key).cloned() else {
                        continue;
                    };
                    exit.keep_worktree = false;
                    exit.physical_cleanup_complete = true;
                    exit.service_disposition = ExitedAgentDisposition::Cleaned;
                    exit.worktree_disposition = ExitedAgentDisposition::Cleaned;
                    o.update_exited_agent(exit)?;
                    if full {
                        if let Some(mut exit) = o.exited.records.get(key).cloned() {
                            if exit.live_session_facts != DurableLiveSessionFacts::default() {
                                exit.live_session_facts = DurableLiveSessionFacts::default();
                                o.write_exited_agent(&exit)?;
                            }
                        }
                    }
                }
                if let Some(mut agent) = o.exited.sidecars.session_journal.agents.get(&id).cloned()
                {
                    if agent.review.is_some() || (full && agent.execution.is_some()) {
                        agent.review = None;
                        if full {
                            agent.execution = None;
                        }
                        o.write_session_entry(Entry::Agent(agent))?;
                    }
                }
                if full {
                    if let Some(revision) = o.exited.sidecars.sessions.get(&id).map(|l| l.revision)
                    {
                        o.retire_session_locator(&id, revision)?;
                    }
                    o.retire_removed_agent_codex_records(&id)?;
                    persisted.send_replace(o.meta.next);
                }
                Ok(keys
                    .iter()
                    .filter_map(|key| o.exited.records.get(key).cloned())
                    .collect())
            })
            .await
            .map_err(|_| redacted_error("agent workspace retirement failed"))?
    }

    pub(crate) async fn begin_session_execution(&self, key: SessionExecutionKey) -> io::Result<()> {
        self.writer
            .run(move |o| {
                if !valid_key(&key) {
                    return Err(redacted_error("invalid session execution key"));
                }
                if o.exited
                    .sidecars
                    .session_journal
                    .receipts
                    .contains_key(&receipt_key(&key))
                {
                    return Err(redacted_error("session purge fences this execution"));
                }
                let prior = o.exited.sidecars.session_journal.agents.get(&key.agent_id);
                if let Some(prior) = prior {
                    if prior.attempt == key {
                        return Ok(());
                    }
                    if prior.attempt.task_id != key.task_id
                        || prior.attempt.generation > key.generation
                    {
                        return Err(redacted_error("session execution is fenced"));
                    }
                }
                let first = key.generation == 0
                    && prior.is_none()
                    && !o.exited.by_agent.contains_key(&key.agent_id)
                    && !o.exited.sidecars.sessions.contains_key(&key.agent_id);
                let review = prior.and_then(|p| p.review.clone());
                let execution = prior.and_then(|p| p.execution.clone());
                o.write_session_entry(Entry::Agent(AgentSessions {
                    attempt: key,
                    review,
                    first,
                    execution,
                }))
            })
            .await
            .map_err(|_| redacted_error("session attempt journal unavailable"))?
    }

    /// Consult the writer's index: cleanup can retire a legacy park before
    /// the successor ACK reaches the engine's exit cache.
    pub(crate) async fn legacy_review(
        &self,
        agent: String,
    ) -> io::Result<Option<ExitedAgentRecord>> {
        self.writer
            .run(move |o| {
                let mut parks = o.exited.legacy_reviews(&agent);
                let park = parks.next().cloned();
                if parks.next().is_some() {
                    return Err(redacted_error("ambiguous legacy checkout"));
                }
                Ok(park)
            })
            .await
            .map_err(|_| redacted_error("legacy review lookup failed"))?
    }

    pub(crate) async fn review_proof(&self, agent: String) -> io::Result<Option<ReviewProof>> {
        self.writer
            .run(move |o| {
                o.exited
                    .sidecars
                    .session_journal
                    .agents
                    .get(&agent)
                    .and_then(|a| a.review.clone())
            })
            .await
            .map_err(|_| redacted_error("review journal unavailable"))
    }

    pub(crate) async fn review_for_cleanup(
        &self,
        id: String,
        generation: Option<u64>,
        incarnation: Option<Uuid>,
    ) -> io::Result<Option<ReviewProof>> {
        self.writer
            .run(move |o| {
                o.exited
                    .sidecars
                    .session_journal
                    .review_for_cleanup(&id, generation, incarnation)
                    .map(|proof| proof.cloned())
            })
            .await
            .map_err(|_| redacted_error("review journal unavailable"))?
    }

    /// Adoption preserves the incumbent owner until installation commits.
    pub(crate) async fn adopt_review(
        &self,
        mut proof: ReviewProof,
        park: ExitedAgentRecord,
    ) -> io::Result<()> {
        self.writer
            .run(move |o| {
                let id = &park.agent_id;
                let mut agent = o
                    .exited
                    .sidecars
                    .session_journal
                    .agents
                    .get(id)
                    .cloned()
                    .ok_or_else(|| redacted_error("missing review attempt"))?;
                let installed = park.installed_checkout;
                let exact_park = if installed {
                    o.exited.records.get(&exited_agent_key(&park)) == Some(&park)
                        && park.bare_repo.as_ref() == Some(&proof.bare)
                } else {
                    o.exited.legacy_reviews(id).any(|p| p == &park)
                        && park.bare_repo.as_ref()
                            == Some(&DurableRelativePath {
                                target_device: 0,
                                target_inode: 0,
                                ..proof.bare.clone()
                            })
                };
                if agent.review.is_some()
                    || agent.attempt != proof.execution.key
                    || !exact_park
                    || park.worktree.as_ref() != Some(&proof.workspace)
                {
                    return Err(redacted_error("review park witness changed"));
                }
                proof.installed = installed;
                proof.execution.key.generation = park
                    .execution_generation
                    .ok_or_else(|| redacted_error("missing parked generation"))?;
                proof.execution.key.incarnation = park
                    .spawn_incarnation_id
                    .ok_or_else(|| redacted_error("missing parked identity"))?;
                if !proof.valid_for(&agent.attempt)
                    || (installed && agent.execution.as_ref() != Some(&proof.execution))
                {
                    return Err(redacted_error("invalid parked review owner"));
                }
                if park.live_session_facts.session_id.is_some() {
                    if !installed
                        && read_agent_tasks(&o.agent_tasks).get(id) != Some(&agent.attempt.task_id)
                    {
                        return Err(redacted_error("legacy review task mismatch"));
                    }
                    o.write_exact_locator(Some(park), proof.execution.clone())?;
                }
                agent.review = Some(proof);
                o.write_session_entry(Entry::Agent(agent))
            })
            .await
            .map_err(|_| redacted_error("review journal unavailable"))?
    }

    pub(crate) async fn record_review(&self, proof: ReviewProof) -> io::Result<()> {
        self.writer
            .run(move |o| {
                let key = &proof.execution.key;
                let mut agent = o
                    .exited
                    .sidecars
                    .session_journal
                    .agents
                    .get(&key.agent_id)
                    .cloned()
                    .ok_or_else(|| redacted_error("missing review attempt"))?;
                if agent.attempt != *key
                    || !proof.valid_for(key)
                    || (proof.installed && agent.execution.as_ref() != Some(&proof.execution))
                    || agent.review.as_ref().is_some_and(|old| {
                        !old.same_checkout(&proof) || (old.installed && !proof.installed)
                    })
                {
                    return Err(redacted_error("review workspace identity changed"));
                }
                if agent.review.as_ref() == Some(&proof) {
                    return Ok(());
                }
                agent.review = Some(proof);
                o.write_session_entry(Entry::Agent(agent))
            })
            .await
            .map_err(|_| redacted_error("review journal unavailable"))?
    }

    pub(crate) async fn retire_review(&self, proof: ReviewProof) -> io::Result<()> {
        self.writer
            .run(move |o| {
                let Some(mut agent) = o
                    .exited
                    .sidecars
                    .session_journal
                    .agents
                    .get(&proof.execution.key.agent_id)
                    .cloned()
                else {
                    return Ok(());
                };
                if agent.review.as_ref() == Some(&proof) {
                    // Discard can finish before the successor ACK. Settle the
                    // adopted park first, while replay still has the proof.
                    let legacy_bare = DurableRelativePath {
                        target_device: 0,
                        target_inode: 0,
                        ..proof.bare
                    };
                    let parks: Vec<_> = o
                        .exited
                        .legacy_reviews(&agent.attempt.agent_id)
                        .filter(|r| {
                            r.worktree.as_ref() == Some(&proof.workspace)
                                && r.bare_repo.as_ref() == Some(&legacy_bare)
                        })
                        .cloned()
                        .collect();
                    for mut park in parks {
                        park.keep_worktree = false;
                        park.worktree_disposition = ExitedAgentDisposition::Cleaned;
                        o.update_exited_agent(park)?;
                    }
                    agent.review = None;
                    o.write_session_entry(Entry::Agent(agent))?;
                }
                Ok(())
            })
            .await
            .map_err(|_| redacted_error("review journal unavailable"))?
    }

    pub(crate) async fn record_session_execution(
        &self,
        execution: SessionExecution,
    ) -> io::Result<()> {
        self.writer
            .run(move |o| {
                let Some(mut agent) = o
                    .exited
                    .sidecars
                    .session_journal
                    .agents
                    .get(&execution.key.agent_id)
                    .cloned()
                else {
                    return Err(redacted_error("missing session attempt"));
                };
                if !valid_execution(&execution)
                    || agent.attempt != execution.key
                    || (execution.cwd.is_none() && (!agent.first || agent.execution.is_some()))
                    || agent
                        .execution
                        .as_ref()
                        .is_some_and(|e| e.key == execution.key && *e != execution)
                {
                    return Err(redacted_error("conflicting session execution evidence"));
                }
                if agent.execution.as_ref() != Some(&execution) {
                    o.preserve_review_facts(&execution.key.agent_id)?;
                }
                agent.execution = Some(execution);
                o.write_session_entry(Entry::Agent(agent))
            })
            .await
            .map_err(|_| redacted_error("session evidence journal unavailable"))?
    }

    pub(crate) async fn session_execution(
        &self,
        id: String,
    ) -> io::Result<Option<SessionExecution>> {
        self.writer
            .run(move |o| {
                o.exited
                    .sidecars
                    .session_journal
                    .agents
                    .get(&id)
                    .and_then(|a| a.execution.clone())
            })
            .await
            .map_err(|_| redacted_error("session execution lookup failed"))
    }

    pub(crate) async fn session_attempt(
        &self,
        id: String,
    ) -> io::Result<Option<SessionExecutionKey>> {
        self.writer
            .run(move |o| {
                o.exited
                    .sidecars
                    .session_journal
                    .agents
                    .get(&id)
                    .map(|a| a.attempt.clone())
            })
            .await
            .map_err(|_| redacted_error("session attempt lookup failed"))
    }

    pub(crate) async fn check_session_purge(
        &self,
        key: SessionExecutionKey,
        command: String,
        fingerprint: [u8; 32],
    ) -> io::Result<Option<SessionPurgeReceipt>> {
        self.writer
            .run(move |o| {
                let journal = &o.exited.sidecars.session_journal;
                let receipt = journal.receipts.get(&receipt_key(&key));
                if let Some(found) = journal.command_ids.get(&command) {
                    if *found != fingerprint
                        || receipt.is_none_or(|r| r.commands.get(&command) != Some(found))
                    {
                        return Err(redacted_error("session purge command id conflict"));
                    }
                }
                if receipt.is_some_and(|r| r.execution.key != key) {
                    return Err(redacted_error("session purge execution conflict"));
                }
                Ok(receipt.cloned())
            })
            .await
            .map_err(|_| redacted_error("session purge receipt lookup failed"))?
    }

    pub(crate) async fn retire_completed_session(
        &self,
        key: SessionExecutionKey,
        locator_revision: Option<Uuid>,
    ) -> io::Result<()> {
        self.writer
            .run(move |o| {
                let journal = &o.exited.sidecars.session_journal;
                if !journal.receipts.get(&receipt_key(&key)).is_some_and(|r| {
                    r.complete && r.execution.key == key && r.locator_revision == locator_revision
                }) {
                    return Err(redacted_error(
                        "session purge must complete before retirement",
                    ));
                }
                if let Some(agent) = journal
                    .agents
                    .get(&key.agent_id)
                    .filter(|a| a.execution.as_ref().is_some_and(|e| e.key == key))
                {
                    let mut agent = agent.clone();
                    agent.execution = None;
                    o.write_session_entry(Entry::Agent(agent))?;
                }
                if let Some(revision) = locator_revision {
                    o.retire_session_locator(&key.agent_id, revision)?;
                }
                Ok(())
            })
            .await
            .map_err(|_| redacted_error("completed session retirement failed"))?
    }

    pub(crate) async fn write_session_purge(
        &self,
        mut receipt: SessionPurgeReceipt,
        command: String,
        fingerprint: [u8; 32],
    ) -> io::Result<()> {
        self.writer
            .run(move |o| {
                let journal = &o.exited.sidecars.session_journal;
                let key = receipt_key(&receipt.execution.key);
                let prior = journal.receipts.get(&key);
                if let Some(r) = prior {
                    if r.execution != receipt.execution
                        || r.targets != receipt.targets
                        || r.locator_revision != receipt.locator_revision
                        || (r.complete && !receipt.complete)
                    {
                        return Err(redacted_error("session purge receipt changed"));
                    }
                    receipt.commands = r.commands.clone();
                } else if receipt.complete || journal.receipts.len() >= MAX_RECEIPTS {
                    return Err(redacted_error("session purge receipt capacity unavailable"));
                }
                if command.is_empty()
                    || command.len() > 256
                    || journal.command_ids.get(&command).is_some_and(|f| {
                        *f != fingerprint || !receipt.commands.contains_key(&command)
                    })
                    || (!receipt.commands.contains_key(&command)
                        && receipt.commands.len() >= MAX_COMMAND_IDS)
                {
                    return Err(redacted_error(
                        "session purge command id conflict or capacity exhausted",
                    ));
                }
                receipt.commands.insert(command, fingerprint);
                o.write_session_entry(Entry::Purge(receipt))
            })
            .await
            .map_err(|_| redacted_error("session purge receipt persistence failed"))?
    }
}
