//! Runtime-private conversation ownership and durable removal claims.
#![allow(dead_code)] // Removal and trash commands consume this module.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    sync::{Arc, Mutex},
};
use uuid::Uuid;

use crate::{safe_remove::PinnedRoot, types::AgentId, wire::RetainedCheckoutSession};

const JOURNALS: &str = ".sessions";
const TRASH: &str = ".trash";
const REMOVAL_FILE: &str = "record.json";
const MAX_JOURNAL_BYTES: u64 = 16 * 1024 * 1024;
const MAX_REMOVAL_BYTES: u64 = 16 * 1024 * 1024;
pub(super) const MISSING_SESSION: &str = "conversation missing; reset required";

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Provider {
    Claude,
    Codex,
    Opencode,
}

impl Provider {
    pub(super) fn from_adapter(name: &str) -> Option<Self> {
        match name {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "opencode" => Some(Self::Opencode),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LegacyClaim {
    pub agent_id: String,
    pub id: String,
    pub provider: Option<Provider>,
    pub generation: u64,
    pub ordinal: u64,
    pub resumable: bool,
    pub replaces: Option<String>,
    pub current: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Facts {
    id: String,
    provider: Option<Provider>,
    resumable: bool,
    replaces: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
enum Current {
    Legacy(u64, u64),
    Started,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Event {
    facts: Facts,
    current: Option<Current>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    version: u8,
    epoch: Uuid,
}

struct Journal {
    epoch: Uuid,
    /// Length through the last complete row. A failed append can leave a tail.
    length: u64,
    facts: BTreeMap<String, Facts>,
    current: Option<(Current, String)>,
}

impl Journal {
    fn apply(&mut self, event: Event) {
        let Event { facts, current } = event;
        let id = facts.id.clone();
        let entry = self
            .facts
            .entry(id.clone())
            .or_insert_with(|| facts.clone());
        entry.provider = facts.provider.or(entry.provider);
        entry.resumable |= facts.resumable;
        entry.replaces = facts.replaces.or(entry.replaces.take());
        if let Some(rank) = current {
            if self
                .current
                .as_ref()
                .is_none_or(|(existing, _)| rank >= *existing)
            {
                self.current = Some((rank, id));
            }
        }
    }

    fn was_released(&self, agent: &str, removals: &BTreeMap<Uuid, RemovalRecord>) -> bool {
        removals
            .values()
            .any(|r| r.agent_id == agent && r.released_journal == Some(self.epoch))
    }
}

/// One removal record, extended with move and service facts before any files
/// are moved. Exact IDs remain reserved while this record can delete them.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemovalRecord {
    pub agent_id: String,
    pub cutoff_seconds: Option<i64>,
    pub released_journal: Option<Uuid>,
    pub conversations: BTreeMap<String, Option<Provider>>,
    pub pending_search: BTreeSet<Provider>,
}

impl RemovalRecord {
    pub(super) fn new(agent_id: &AgentId) -> Self {
        Self {
            agent_id: agent_id.0.clone(),
            cutoff_seconds: None,
            released_journal: None,
            conversations: BTreeMap::new(),
            pending_search: BTreeSet::new(),
        }
    }
}

#[derive(Default)]
struct Index {
    journals: BTreeMap<String, Journal>,
    removals: BTreeMap<Uuid, RemovalRecord>,
}

impl Index {
    fn given_up(&self, id: &str) -> bool {
        self.removals
            .values()
            .any(|record| record.conversations.contains_key(id))
    }

    fn recorded_for_other(&self, id: &str, agent: Option<&str>) -> bool {
        self.journals.iter().any(|(owner, journal)| {
            Some(owner.as_str()) != agent
                && journal.facts.contains_key(id)
                && !journal.was_released(owner, &self.removals)
        })
    }
}

struct State {
    index: Option<Index>,
    legacy_ready: bool,
}

/// The lock serializes short ownership checks and the writes that commit them.
/// No provider is queried under this lock.
#[derive(Clone)]
pub(crate) struct ConversationRecords {
    root: PinnedRoot,
    state: Arc<Mutex<State>>,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn validate_facts(agent: &str, facts: &Facts) -> io::Result<()> {
    if !valid_name(agent)
        || !valid_name(&facts.id)
        || facts.replaces.as_deref().is_some_and(|id| !valid_name(id))
    {
        return Err(invalid("invalid conversation record identity"));
    }
    Ok(())
}

fn read_bounded(root: &PinnedRoot, name: &Path, cap: u64) -> io::Result<Vec<u8>> {
    let mut buffer = Vec::new();
    root.open_regular(name)?
        .take(cap + 1)
        .read_to_end(&mut buffer)?;
    if buffer.len() as u64 > cap {
        return Err(invalid("conversation record exceeds size limit"));
    }
    Ok(buffer)
}

fn complete_len(bytes: &[u8]) -> usize {
    bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1)
}

fn read_journal(root: &PinnedRoot, agent: &str) -> io::Result<Journal> {
    let bytes = read_bounded(root, Path::new(agent), MAX_JOURNAL_BYTES)?;
    let length = complete_len(&bytes);
    let mut lines = bytes[..length].split_inclusive(|&byte| byte == b'\n');
    let header: Header = serde_json::from_slice(
        lines
            .next()
            .ok_or_else(|| invalid("missing conversation journal header"))?,
    )?;
    if header.version != 1 || header.epoch.is_nil() {
        return Err(invalid("invalid conversation journal header"));
    }
    let mut journal = Journal {
        epoch: header.epoch,
        length: length as u64,
        facts: BTreeMap::new(),
        current: None,
    };
    for line in lines {
        let event: Event = serde_json::from_slice(line)?;
        validate_facts(agent, &event.facts)?;
        journal.apply(event);
    }
    Ok(journal)
}

fn removal_path(id: Uuid) -> std::path::PathBuf {
    Path::new(TRASH).join(id.to_string()).join(REMOVAL_FILE)
}

impl ConversationRecords {
    pub(crate) fn new(root: PinnedRoot) -> Self {
        Self {
            root,
            state: Arc::new(Mutex::new(State {
                index: None,
                legacy_ready: false,
            })),
        }
    }

    pub(super) fn journal_root(&self) -> io::Result<PinnedRoot> {
        self.root.child(Path::new(JOURNALS), true)
    }

    fn load(&self) -> io::Result<Index> {
        let mut index = Index::default();
        let sessions = self.journal_root()?;
        for entry in fs::read_dir(sessions.descriptor_path())? {
            let name = entry?.file_name();
            if name.as_encoded_bytes().starts_with(b".unc-") {
                continue;
            }
            let name = name
                .to_str()
                .filter(|name| valid_name(name))
                .ok_or_else(|| invalid("invalid conversation journal name"))?;
            index
                .journals
                .insert(name.into(), read_journal(&sessions, name)?);
        }
        let trash = self.root.child(Path::new(TRASH), true)?;
        self.root.sync_directory()?;
        for entry in fs::read_dir(trash.descriptor_path())? {
            let entry = entry?;
            let name = entry.file_name();
            let id = name
                .to_str()
                .and_then(|name| Uuid::parse_str(name).ok())
                .ok_or_else(|| invalid("invalid removal record directory"))?;
            let bytes = match read_bounded(&self.root, &removal_path(id), MAX_REMOVAL_BYTES) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            let record: RemovalRecord = serde_json::from_slice(&bytes)?;
            if !valid_name(&record.agent_id)
                || record.conversations.keys().any(|id| !valid_name(id))
            {
                return Err(invalid("invalid removal record identity"));
            }
            index.removals.insert(id, record);
        }
        Ok(index)
    }

    fn with_index<T>(
        &self,
        operation: impl FnOnce(&mut Index, bool) -> io::Result<T>,
    ) -> io::Result<T> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| invalid("conversation journal lock poisoned"))?;
        if state.index.is_none() {
            state.index = Some(self.load()?);
        }
        let ready = state.legacy_ready;
        let result = operation(state.index.as_mut().expect("index loaded"), ready);
        if result
            .as_ref()
            .is_err_and(|error| error.kind() != io::ErrorKind::NotFound)
        {
            state.index = None;
        }
        result
    }

    fn append(
        &self,
        index: &mut Index,
        agent: &str,
        event: Event,
        existing_only: bool,
        legacy: bool,
    ) -> io::Result<()> {
        validate_facts(agent, &event.facts)?;
        if index.given_up(&event.facts.id) {
            return if legacy || existing_only {
                Ok(())
            } else {
                Err(io::Error::new(io::ErrorKind::NotFound, MISSING_SESSION))
            };
        }
        let root = self.journal_root()?;
        if let Some(journal) = index.journals.get_mut(agent) {
            if journal.was_released(agent, &index.removals) {
                // A failed move can leave the journal in place. It cannot
                // become the journal of a new run while that record is open.
                return if legacy || existing_only {
                    Ok(())
                } else {
                    Err(io::Error::new(io::ErrorKind::NotFound, MISSING_SESSION))
                };
            }
            let old = journal.facts.get(&event.facts.id);
            if existing_only && old.is_none() {
                return Ok(());
            }
            let new_facts = old.is_none_or(|facts| {
                (event.facts.provider.is_some() && facts.provider != event.facts.provider)
                    || (event.facts.resumable && !facts.resumable)
                    || (event.facts.replaces.is_some() && facts.replaces != event.facts.replaces)
            });
            let new_current = event.current.is_some_and(|rank| {
                journal.current.as_ref().is_none_or(|(prior, id)| {
                    rank > *prior || (rank == *prior && id != &event.facts.id)
                })
            });
            if !new_facts && !new_current {
                return Ok(());
            }
            let mut line = serde_json::to_vec(&event)?;
            line.push(b'\n');
            if journal.length + line.len() as u64 > MAX_JOURNAL_BYTES {
                return Err(invalid("conversation journal is full"));
            }
            let mut file = OpenOptions::new()
                .append(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
                .open(root.descriptor_path().join(agent))?;
            let metadata = file.metadata()?;
            if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() < journal.length {
                return Err(invalid("invalid conversation journal file"));
            }
            if metadata.len() > journal.length {
                file.set_len(journal.length)?;
            }
            file.write_all(&line)?;
            file.sync_all()?;
            journal.length += line.len() as u64;
            journal.apply(event);
        } else if !existing_only {
            let epoch = Uuid::new_v4();
            let mut initial = serde_json::to_vec(&Header { version: 1, epoch })?;
            initial.push(b'\n');
            serde_json::to_writer(&mut initial, &event)?;
            initial.push(b'\n');
            root.write_regular_atomic(Path::new(agent), &initial)?;
            let mut journal = Journal {
                epoch,
                length: initial.len() as u64,
                facts: BTreeMap::new(),
                current: None,
            };
            journal.apply(event);
            index.journals.insert(agent.into(), journal);
        }
        Ok(())
    }

    pub(crate) fn import_legacy(&self, claims: &[LegacyClaim]) -> io::Result<()> {
        self.with_index(|index, _| {
            for claim in claims {
                self.append(
                    index,
                    &claim.agent_id,
                    Event {
                        facts: Facts {
                            id: claim.id.clone(),
                            provider: claim.provider,
                            resumable: claim.resumable,
                            replaces: claim.replaces.clone(),
                        },
                        current: claim
                            .current
                            .then_some(Current::Legacy(claim.generation, claim.ordinal)),
                    },
                    false,
                    true,
                )?;
            }
            Ok(())
        })?;
        self.state
            .lock()
            .map_err(|_| invalid("conversation journal lock poisoned"))?
            .legacy_ready = true;
        Ok(())
    }

    pub(super) async fn before_use(
        &self,
        agent: &AgentId,
        provider: Provider,
        id: &str,
    ) -> io::Result<()> {
        self.record(agent, provider, id, false, None, None, false)
            .await
    }

    pub(super) async fn started(
        &self,
        agent: &AgentId,
        provider: Provider,
        id: &str,
        resumable: bool,
        replaces: Option<&str>,
    ) -> io::Result<()> {
        self.record(
            agent,
            provider,
            id,
            resumable,
            replaces,
            Some(Current::Started),
            false,
        )
        .await
    }

    pub(super) async fn resumable(
        &self,
        agent: &AgentId,
        provider: Provider,
        id: &str,
    ) -> io::Result<()> {
        self.record(agent, provider, id, true, None, None, true)
            .await
    }

    async fn record(
        &self,
        agent: &AgentId,
        provider: Provider,
        id: &str,
        resumable: bool,
        replaces: Option<&str>,
        current: Option<Current>,
        existing_only: bool,
    ) -> io::Result<()> {
        let records = self.clone();
        let agent = agent.0.clone();
        let event = Event {
            facts: Facts {
                id: id.into(),
                provider: Some(provider),
                resumable,
                replaces: replaces.map(str::to_owned),
            },
            current,
        };
        crate::blocking::run_short_blocking(move || {
            records
                .with_index(|index, _| records.append(index, &agent, event, existing_only, false))
        })
        .await
        .map_err(io::Error::other)?
    }

    pub(super) fn is_given_up(&self, id: &str) -> io::Result<bool> {
        self.with_index(|index, _| Ok(index.given_up(id)))
    }

    pub(super) fn current(&self, agent: &AgentId) -> io::Result<Option<RetainedCheckoutSession>> {
        self.with_index(|index, _| {
            let Some(journal) = index.journals.get(&agent.0) else {
                return Ok(None);
            };
            let Some((_, id)) = &journal.current else {
                return Ok(None);
            };
            Ok(journal.facts.get(id).map(|facts| RetainedCheckoutSession {
                id: facts.id.clone(),
                resumable: facts.resumable,
                replaces: facts.replaces.clone(),
            }))
        })
    }

    fn persist_removal(
        &self,
        index: &mut Index,
        id: Uuid,
        record: RemovalRecord,
    ) -> io::Result<()> {
        self.root
            .child(Path::new(TRASH).join(id.to_string()).as_path(), true)?;
        // Persist the directory entry before making the record authoritative.
        self.root.child(Path::new(TRASH), false)?.sync_directory()?;
        self.root
            .write_regular_atomic(&removal_path(id), &serde_json::to_vec(&record)?)?;
        index.removals.insert(id, record);
        Ok(())
    }

    /// Check every live owner and publish the exact list alongside the move
    /// record. The journal's epoch, not just its name, is given up.
    pub(super) fn give_up_journal(&self, id: Uuid, record: &mut RemovalRecord) -> io::Result<()> {
        self.with_index(|index, ready| {
            if !ready {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "conversation recovery is incomplete",
                ));
            }
            if let Some(journal) = index.journals.get(&record.agent_id) {
                if record.released_journal.is_none() {
                    for (id, facts) in &journal.facts {
                        if !index.given_up(id)
                            && !index.recorded_for_other(id, Some(&record.agent_id))
                        {
                            record.conversations.insert(id.clone(), facts.provider);
                        }
                    }
                    record.released_journal = Some(journal.epoch);
                }
            }
            self.persist_removal(index, id, record.clone())
        })
    }

    /// Refresh the active journal after moving its pinned file into trash.
    pub(super) fn journal_moved(&self, agent: &AgentId, epoch: Uuid) -> io::Result<()> {
        self.with_index(|index, _| {
            if index
                .journals
                .get(&agent.0)
                .is_some_and(|journal| journal.epoch == epoch)
            {
                index.journals.remove(&agent.0);
            }
            Ok(())
        })
    }
}
