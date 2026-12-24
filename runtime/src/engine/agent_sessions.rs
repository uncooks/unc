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

#[derive(Clone)]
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
    unreadable: BTreeMap<String, (io::ErrorKind, String)>,
    removals: BTreeMap<Uuid, RemovalRecord>,
}

impl Index {
    fn check_readable(&self, agent: &str) -> io::Result<()> {
        self.unreadable.get(agent).map_or(Ok(()), |(kind, error)| {
            Err(io::Error::new(*kind, error.clone()))
        })
    }

    fn journal_released(&self, agent: &str) -> bool {
        self.journals
            .get(agent)
            .is_some_and(|journal| journal.was_released(agent, &self.removals))
    }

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
    logged_bad_paths: BTreeSet<std::path::PathBuf>,
}

/// The lock serializes short ownership checks and the writes that commit them.
/// No provider is queried under this lock.
#[derive(Clone)]
pub(crate) struct ConversationRecords {
    root: PinnedRoot,
    state: Arc<Mutex<State>>,
}

impl std::fmt::Debug for ConversationRecords {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConversationRecords")
            .finish_non_exhaustive()
    }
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

fn read_journal(root: &PinnedRoot, agent: &str) -> io::Result<(Journal, bool)> {
    let metadata = fs::symlink_metadata(root.descriptor_path().join(agent))?;
    if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > MAX_JOURNAL_BYTES {
        return Err(invalid("invalid conversation journal file"));
    }
    let bytes = read_bounded(root, Path::new(agent), MAX_JOURNAL_BYTES)?;
    let length = complete_len(&bytes);
    let mut lines = bytes[..length].split_inclusive(|&byte| byte == b'\n');
    let header: Header = serde_json::from_slice(
        lines
            .next()
            .ok_or_else(|| invalid("missing conversation journal header"))?,
    )
    .map_err(|_| invalid("invalid conversation journal header"))?;
    if header.version != 1 || header.epoch.is_nil() {
        return Err(invalid("invalid conversation journal header"));
    }
    let mut journal = Journal {
        epoch: header.epoch,
        length: length as u64,
        facts: BTreeMap::new(),
        current: None,
    };
    let mut skipped_rows = false;
    for line in lines {
        match serde_json::from_slice::<Event>(line) {
            Ok(event) if validate_facts(agent, &event.facts).is_ok() => journal.apply(event),
            _ => skipped_rows = true,
        }
    }
    Ok((journal, skipped_rows))
}

fn removal_path(id: Uuid) -> std::path::PathBuf {
    Path::new(TRASH).join(id.to_string()).join(REMOVAL_FILE)
}

fn read_removal(root: &PinnedRoot, id: Uuid) -> io::Result<RemovalRecord> {
    let path = removal_path(id);
    let meta = fs::symlink_metadata(root.descriptor_path().join(&path))?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(invalid("invalid removal record file"));
    }
    let bytes = read_bounded(root, &path, MAX_REMOVAL_BYTES).map_err(|error| {
        if matches!(
            error.raw_os_error(),
            Some(libc::ENOTDIR) | Some(libc::ELOOP)
        ) {
            invalid("invalid removal record directory")
        } else {
            error
        }
    })?;
    serde_json::from_slice(&bytes).map_err(|_| invalid("malformed removal record"))
}

impl ConversationRecords {
    pub(crate) fn new(root: PinnedRoot) -> Self {
        Self {
            root,
            state: Arc::new(Mutex::new(State {
                index: None,
                legacy_ready: false,
                logged_bad_paths: BTreeSet::new(),
            })),
        }
    }

    pub(super) fn journal_root(&self) -> io::Result<PinnedRoot> {
        self.root.child(Path::new(JOURNALS), true)
    }

    fn load(&self, logged: &mut BTreeSet<std::path::PathBuf>) -> io::Result<Index> {
        self.load_with(logged, read_journal, read_removal)
    }

    fn load_with(
        &self,
        logged: &mut BTreeSet<std::path::PathBuf>,
        read: impl Fn(&PinnedRoot, &str) -> io::Result<(Journal, bool)>,
        read_record: impl Fn(&PinnedRoot, Uuid) -> io::Result<RemovalRecord>,
    ) -> io::Result<Index> {
        let mut bad = |path: std::path::PathBuf, reason: &str| {
            if logged.insert(path.clone()) {
                tracing::error!(path = %path.display(), reason, "invalid conversation ownership file");
            }
        };
        let mut index = Index::default();
        let sessions = self.journal_root()?;
        for entry in fs::read_dir(sessions.descriptor_path())? {
            let name = entry?.file_name();
            if name.as_encoded_bytes().starts_with(b".unc-") {
                continue;
            }
            let path = sessions.path().join(&name);
            let Some(agent) = name.to_str().filter(|name| valid_name(name)) else {
                bad(path, "unexpected journal name");
                continue;
            };
            match read(&sessions, agent) {
                Ok((journal, skipped)) => {
                    if skipped {
                        bad(path, "skipped malformed journal rows");
                    }
                    index.journals.insert(agent.into(), journal);
                }
                Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                    // Renaming the directory entry does not follow a symlink.
                    // Keep the damaged journal for diagnosis, outside the index.
                    let directory = sessions.descriptor_path();
                    let moved = fs::rename(
                        directory.join(&name),
                        directory.join(format!(".unc-invalid-{}", Uuid::new_v4())),
                    )
                    .and_then(|_| sessions.sync_directory());
                    let reason = match moved {
                        Ok(()) => format!("set aside unreadable journal: {error}"),
                        Err(moved) => {
                            let reason =
                                format!("cannot set aside unreadable journal: {error}; {moved}");
                            index
                                .unreadable
                                .insert(agent.into(), (moved.kind(), reason.clone()));
                            reason
                        }
                    };
                    bad(path, &reason);
                }
                Err(error) => {
                    bad(path, &error.to_string());
                    index
                        .unreadable
                        .insert(agent.into(), (error.kind(), error.to_string()));
                }
            }
        }
        let trash = self.root.child(Path::new(TRASH), true)?;
        self.root.sync_directory()?;
        for entry in fs::read_dir(trash.descriptor_path())? {
            let entry = entry?;
            let name = entry.file_name();
            let path = trash.path().join(&name);
            if !entry.file_type()?.is_dir() {
                bad(path, "invalid removal record directory");
                continue;
            }
            let Some(id) = name.to_str().and_then(|name| {
                Uuid::parse_str(name)
                    .ok()
                    .filter(|id| id.to_string() == name)
            }) else {
                bad(path, "unexpected removal directory name");
                continue;
            };
            let record = read_record(&self.root, id);
            match record {
                Ok(record)
                    if valid_name(&record.agent_id)
                        && record.conversations.keys().all(|id| valid_name(id)) =>
                {
                    index.removals.insert(id, record);
                }
                Ok(_) => bad(path, "invalid removal identity"),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                    bad(path, &error.to_string())
                }
                Err(error) => {
                    // With an unreadable manifest there is no way to recover
                    // the exact given-up IDs or the released journal epoch.
                    bad(path, &error.to_string());
                    return Err(error);
                }
            }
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
        if state
            .index
            .as_ref()
            .is_none_or(|index| !index.unreadable.is_empty())
        {
            state.index = None;
            state.index = Some(self.load(&mut state.logged_bad_paths)?);
        }
        let ready = state.legacy_ready;
        let result = operation(state.index.as_mut().expect("index loaded"), ready);
        if result.as_ref().is_err_and(|error| {
            error.kind() != io::ErrorKind::NotFound || error.to_string() != MISSING_SESSION
        }) {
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
        index.check_readable(agent)?;
        if index.given_up(&event.facts.id) || index.journal_released(agent) {
            return if legacy || existing_only {
                Ok(())
            } else {
                Err(io::Error::new(io::ErrorKind::NotFound, MISSING_SESSION))
            };
        }
        self.append_events(index, agent, [event], existing_only)
    }

    fn append_events(
        &self,
        index: &mut Index,
        agent: &str,
        events: impl IntoIterator<Item = Event>,
        existing_only: bool,
    ) -> io::Result<()> {
        index.check_readable(agent)?;
        let original = index.journals.get(agent);
        let mut journal = original.cloned().unwrap_or_else(|| Journal {
            epoch: Uuid::new_v4(),
            length: 0,
            facts: BTreeMap::new(),
            current: None,
        });
        let mut rows = Vec::new();
        if original.is_none() {
            serde_json::to_writer(
                &mut rows,
                &Header {
                    version: 1,
                    epoch: journal.epoch,
                },
            )?;
            rows.push(b'\n');
        }
        let header_length = rows.len();
        for event in events {
            let old = journal.facts.get(&event.facts.id);
            if existing_only && old.is_none() {
                continue;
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
            if new_facts || new_current {
                serde_json::to_writer(&mut rows, &event)?;
                rows.push(b'\n');
                journal.apply(event);
            }
        }
        if rows.len() == header_length {
            return Ok(());
        }
        let root = self.journal_root()?;
        if journal.length + rows.len() as u64 > MAX_JOURNAL_BYTES {
            return Err(invalid("conversation journal is full"));
        }
        if let Some(original) = original {
            let mut file = OpenOptions::new()
                .append(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
                .open(root.descriptor_path().join(agent))?;
            let metadata = file.metadata()?;
            if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() < original.length {
                return Err(invalid("invalid conversation journal file"));
            }
            if metadata.len() > original.length {
                file.set_len(original.length)?;
            }
            file.write_all(&rows)?;
            file.sync_all()?;
        } else {
            root.write_regular_atomic(Path::new(agent), &rows)?;
        }
        journal.length += rows.len() as u64;
        index.journals.insert(agent.into(), journal);
        Ok(())
    }

    /// The caller orders imports by agent, generation and ordinal.
    pub(crate) fn import_legacy(&self, claims: &[LegacyClaim]) -> io::Result<()> {
        self.import_legacy_chunk(claims, true)
    }

    pub(crate) fn import_legacy_chunk(
        &self,
        claims: &[LegacyClaim],
        complete: bool,
    ) -> io::Result<()> {
        self.with_index(|index, _| {
            let mut first_error = None;
            for group in claims.chunk_by(|a, b| a.agent_id == b.agent_id) {
                let agent = &group[0].agent_id;
                if index.journal_released(agent) {
                    continue;
                }
                let events: Vec<_> = group.iter().filter_map(|claim| {
                    let facts = Facts {
                        id: claim.id.clone(),
                        provider: claim.provider,
                        resumable: claim.resumable,
                        replaces: claim.replaces.clone(),
                    };
                    if validate_facts(agent, &facts).is_err() {
                        tracing::error!(agent_id = %agent, "skipping malformed legacy conversation claim");
                        return None;
                    }
                    (!index.given_up(&facts.id)).then_some(Event {
                        facts,
                        current: claim.current.then_some(Current::Legacy(claim.generation, claim.ordinal)),
                    })
                }).collect();
                if let Err(error) = self.append_events(index, agent, events, false) {
                    first_error.get_or_insert(error);
                }
            }
            first_error.map_or(Ok(()), Err)
        })?;
        if complete {
            self.state
                .lock()
                .map_err(|_| invalid("conversation journal lock poisoned"))?
                .legacy_ready = true;
        }
        Ok(())
    }

    /// Record a readiness fact for an existing conversation, never an owner.
    pub(crate) fn codex_resumable(&self, agent: &str, id: &str) -> io::Result<()> {
        self.with_index(|index, _| {
            self.append(
                index,
                agent,
                Event {
                    facts: Facts {
                        id: id.into(),
                        provider: Some(Provider::Codex),
                        resumable: true,
                        replaces: None,
                    },
                    current: None,
                },
                true,
                false,
            )
        })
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

    pub(super) fn current(&self, agent: &AgentId) -> io::Result<Option<RetainedCheckoutSession>> {
        self.with_index(|index, _| {
            index.check_readable(&agent.0)?;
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
            index.check_readable(&record.agent_id)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn temporary_journal_read_error_cannot_replace_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let records = ConversationRecords::new(root.clone());
        let agent = AgentId::new("41");
        records
            .started(&agent, Provider::Claude, "original", true, None)
            .await
            .unwrap();
        let file = dir.path().join(".sessions/41");
        let original = fs::read(&file).unwrap();

        let reopened = ConversationRecords::new(root);
        let mut index = reopened
            .load_with(
                &mut BTreeSet::new(),
                |sessions, id| {
                    if id == "41" {
                        return Err(io::Error::from_raw_os_error(libc::EMFILE));
                    }
                    read_journal(sessions, id)
                },
                read_removal,
            )
            .unwrap();
        let event = Event {
            facts: Facts {
                id: "other".into(),
                provider: Some(Provider::Claude),
                resumable: false,
                replaces: None,
            },
            current: None,
        };
        assert!(reopened
            .append(&mut index, "41", event, false, false)
            .is_err());
        assert_eq!(fs::read(&file).unwrap(), original);
        reopened.state.lock().unwrap().index = Some(index);
        reopened
            .before_use(&agent, Provider::Claude, "other")
            .await
            .unwrap();
        assert_eq!(reopened.current(&agent).unwrap().unwrap().id, "original");
    }

    #[tokio::test]
    async fn transient_removal_read_error_never_reopens_a_released_journal() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let records = ConversationRecords::new(root.clone());
        records.import_legacy(&[]).unwrap();
        let agent = AgentId::new("41");
        records
            .before_use(&agent, Provider::Codex, "given-up")
            .await
            .unwrap();
        let id = Uuid::new_v4();
        records
            .give_up_journal(id, &mut RemovalRecord::new(&agent))
            .unwrap();

        let reopened = ConversationRecords::new(root);
        assert!(reopened
            .load_with(&mut BTreeSet::new(), read_journal, |_, _| Err(
                io::Error::from_raw_os_error(libc::EMFILE)
            ))
            .is_err());
        assert!(reopened.state.lock().unwrap().index.is_none());
        assert_eq!(
            reopened
                .before_use(&agent, Provider::Codex, "new")
                .await
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound
        );
    }

    #[tokio::test]
    async fn legacy_import_keeps_processing_agents_after_one_write_fails() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let records = ConversationRecords::new(root);
        records
            .before_use(&AgentId::new("41"), Provider::Codex, "original")
            .await
            .unwrap();
        records
            .state
            .lock()
            .unwrap()
            .index
            .as_mut()
            .unwrap()
            .journals
            .get_mut("41")
            .unwrap()
            .length = MAX_JOURNAL_BYTES;
        let claim = |agent: &str| LegacyClaim {
            agent_id: agent.into(),
            id: format!("legacy-{agent}"),
            provider: None,
            generation: 1,
            ordinal: 1,
            resumable: true,
            replaces: None,
            current: true,
        };
        assert!(records.import_legacy(&[claim("41"), claim("42")]).is_err());
        assert_eq!(
            records.current(&AgentId::new("42")).unwrap().unwrap().id,
            "legacy-42"
        );
        assert!(!records.state.lock().unwrap().legacy_ready);
    }
}
