//! Runtime-private conversation ownership and durable removal claims.

#[allow(dead_code)]
pub(crate) mod list;
pub(super) mod providers;

pub(crate) use providers::delete_conversations;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};
use uuid::Uuid;

use crate::{safe_remove::PinnedRoot, types::AgentId, wire::RetainedCheckoutSession};

const JOURNALS: &str = ".sessions";
const TRASH: &str = ".trash";
const REMOVAL_FILE: &str = "record.json";
const MAX_JOURNAL_BYTES: u64 = 16 * 1024 * 1024;
const MAX_REMOVAL_BYTES: u64 = 16 * 1024 * 1024;
#[derive(Clone, Debug)]
pub(in crate::engine) struct Conversation {
    pub id: String,
    pub cwd: Option<PathBuf>,
    pub created_ms: Option<i64>,
    pub(in crate::engine) parent: Option<String>,
}

pub(in crate::engine) struct CompleteInventory {
    provider: Provider,
    sessions: BTreeMap<String, Conversation>,
}

impl CompleteInventory {
    pub(in crate::engine) fn new(provider: Provider) -> Self {
        Self {
            provider,
            sessions: BTreeMap::new(),
        }
    }

    pub(in crate::engine) fn insert(&mut self, mut session: Conversation) {
        if let Some(prior) = self.sessions.get(&session.id) {
            if self.provider == Provider::Claude && prior.cwd != session.cwd {
                session.cwd = None;
            }
        }
        self.sessions.insert(session.id.clone(), session);
    }

    pub(in crate::engine) fn provider(&self) -> Provider {
        self.provider
    }

    pub(in crate::engine) fn values(&self) -> impl Iterator<Item = &Conversation> {
        self.sessions.values()
    }
}

pub(super) const MISSING_SESSION: &str = "conversation missing; reset required";

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Provider {
    Claude,
    Codex,
    Opencode,
}

impl Provider {
    pub(super) const ALL: [Self; 3] = [Self::Claude, Self::Codex, Self::Opencode];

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
    #[serde(default)]
    pub scope: RemovalScope,
    #[serde(default)]
    pub closed: bool,
    #[serde(default)]
    pub moves: Vec<RemovalMove>,
    #[serde(default)]
    pub registrations: Vec<RemovalRegistration>,
    pub cutoff_seconds: Option<i64>,
    pub released_journal: Option<Uuid>,
    pub conversations: BTreeMap<String, Option<Provider>>,
    pub pending_search: BTreeSet<Provider>,
    #[serde(default)]
    pub settled_conversations: BTreeSet<String>,
    #[serde(default)]
    pub trash: TrashProgress,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct TrashProgress {
    pub files_done: bool,
    pub files_retry_ms: Option<i64>,
    pub retire_retry_ms: Option<i64>,
    pub search_retry_ms: BTreeMap<Provider, i64>,
    pub conversation_retry_ms: BTreeMap<String, i64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum RemovalScope {
    #[default]
    Checkout,
    Agent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum RemovalRoot {
    Worktrees,
    Agents,
    Runtime,
    OpenCode,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemovalPath {
    pub root: RemovalRoot,
    pub path: PathBuf,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemovalMove {
    pub source: RemovalPath,
    pub target: RemovalPath,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemovalRegistration {
    pub bucket: String,
    pub name: PathBuf,
    pub checkout: PathBuf,
    pub identity: (u64, u64),
}

impl RemovalRecord {
    pub(super) fn new(agent_id: &AgentId) -> Self {
        Self {
            agent_id: agent_id.0.clone(),
            scope: RemovalScope::Checkout,
            closed: false,
            moves: Vec::new(),
            registrations: Vec::new(),
            cutoff_seconds: None,
            released_journal: None,
            conversations: BTreeMap::new(),
            pending_search: BTreeSet::new(),
            settled_conversations: BTreeSet::new(),
            trash: TrashProgress::default(),
        }
    }

    pub(super) fn ready_to_retire(&self) -> bool {
        self.closed
            && (self.scope == RemovalScope::Checkout || self.cutoff_seconds.is_some())
            && self.trash.files_done
            && self.pending_search.is_empty()
            && self
                .conversations
                .keys()
                .all(|id| self.settled_conversations.contains(id))
    }

    /// Call when closing a full removal. Do not acknowledge the removal until
    /// the clock has reached this cutoff.
    pub(super) fn schedule_search(&mut self, stopped_ms: i64) -> i64 {
        let cutoff = stopped_ms.div_euclid(1_000) + 1;
        self.cutoff_seconds = Some(cutoff);
        self.pending_search = Provider::ALL.into_iter().collect();
        cutoff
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

/// Provider paths are what the provider records, not necessarily paths that
/// are still on disk. A relative path or traversal never proves ownership.
fn folder_owner<'a>(repos: &Path, cwd: &'a Path) -> Result<Option<&'a str>, ()> {
    if !cwd.is_absolute()
        || cwd
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(());
    }
    let Ok(relative) = cwd.strip_prefix(repos) else {
        return Ok(None);
    };
    let mut parts = relative.components();
    let component = |part| match part {
        Some(Component::Normal(value)) => value.to_str(),
        _ => None,
    };
    let id = match component(parts.next()) {
        Some("worktrees") => {
            if !matches!(parts.next(), Some(Component::Normal(_))) {
                return Ok(None);
            }
            component(parts.next())
        }
        Some("agents") => {
            let id = component(parts.next());
            if component(parts.next()) != Some("scratch") {
                return Ok(None);
            }
            id
        }
        _ => None,
    };
    Ok(id.filter(|id| {
        id.parse::<i32>()
            .is_ok_and(|value| value > 0 && value.to_string() == *id)
    }))
}

fn before_cutoff(conversation: &Conversation, cutoff_seconds: i64) -> bool {
    conversation
        .created_ms
        .is_some_and(|time| time.div_euclid(1_000) < cutoff_seconds)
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
        let create = !index.journals.contains_key(agent);
        let mut new_journal = None;
        let journal = index.journals.get_mut(agent).unwrap_or_else(|| {
            new_journal.insert(Journal {
                epoch: Uuid::new_v4(),
                length: 0,
                facts: BTreeMap::new(),
                current: None,
            })
        });
        let mut rows = Vec::new();
        if create {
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
        if !create {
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
            file.write_all(&rows)?;
            file.sync_all()?;
        } else {
            root.write_regular_atomic(Path::new(agent), &rows)?;
        }
        journal.length += rows.len() as u64;
        if let Some(new_journal) = new_journal {
            index.journals.insert(agent.into(), new_journal);
        }
        Ok(())
    }

    /// The caller orders imports by agent, generation and ordinal.
    #[cfg(test)]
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
        if !index.removals.contains_key(&id) {
            self.root
                .child(Path::new(TRASH).join(id.to_string()).as_path(), true)?;
            // Make a new directory entry durable before publishing its record.
            self.root.child(Path::new(TRASH), false)?.sync_directory()?;
        }
        self.root
            .write_regular_atomic(&removal_path(id), &serde_json::to_vec(&record)?)?;
        self.root
            .child(removal_path(id).parent().unwrap(), false)?
            .sync_directory()?;
        index.removals.insert(id, record);
        Ok(())
    }

    /// Retire the durable claims last. An empty UUID directory carries no claims.
    pub(super) fn retire_removal(&self, id: Uuid) -> io::Result<()> {
        self.with_index(|index, _| {
            if !index.removals.get(&id).is_some_and(RemovalRecord::ready_to_retire) {
                return Err(invalid("removal still has pending work"));
            }
            let trash = self.root.child(Path::new(TRASH), false)?;
            let name = id.to_string();
            let directory = trash.child(Path::new(&name), false)?;
            // A crash before publishing an atomic record update can leave
            // its private temporary file. No other write can be active here.
            for entry in fs::read_dir(directory.descriptor_path())? {
                let name = entry?.file_name();
                if name == REMOVAL_FILE {
                    continue;
                }
                let temporary = name.to_str().and_then(|name| {
                    let uuid = name.strip_prefix(".unc-")?.strip_suffix(".tmp")?;
                    Uuid::parse_str(uuid).ok().filter(|id| id.to_string() == uuid)
                });
                if temporary.is_none() {
                    return Err(invalid("unexpected entry in completed removal record"));
                }
                let path = Path::new(&name);
                let metadata = directory.open_regular(path)?.metadata()?;
                directory.remove_regular_if_identity(path, (metadata.dev(), metadata.ino()))?;
            }
            let path = Path::new(REMOVAL_FILE);
            let meta = directory.open_regular(path)?.metadata()?;
            directory.remove_regular_if_identity(path, (meta.dev(), meta.ino()))?;
            directory.sync_directory()?;
            index.removals.remove(&id);
            if let Err(error) = rustix::fs::unlinkat(trash.descriptor(), name.as_str(), rustix::fs::AtFlags::REMOVEDIR)
                .map_err(io::Error::from)
                .and_then(|_| trash.sync_directory()) {
                tracing::warn!(removal = %id, %error, "could not finish removing empty trash directory");
            }
            Ok(())
        })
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
                if record.released_journal != Some(journal.epoch) {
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

    pub(super) fn removal(&self, id: Uuid) -> io::Result<Option<RemovalRecord>> {
        self.with_index(|index, _| Ok(index.removals.get(&id).cloned()))
    }

    pub(super) fn removal_records(&self) -> io::Result<BTreeMap<Uuid, RemovalRecord>> {
        self.with_index(|index, _| Ok(index.removals.clone()))
    }

    pub(crate) fn trash_counts(&self) -> Option<(usize, usize)> {
        let state = self.state.try_lock().ok()?;
        let records = &state.index.as_ref()?.removals;
        Some((
            records.values().filter(|record| !record.closed).count(),
            records.len(),
        ))
    }

    /// Full and checkout-only removal both depend on imported exit and park evidence.
    pub(super) fn open_removal(
        &self,
        agent: &AgentId,
    ) -> io::Result<Option<(Uuid, RemovalRecord)>> {
        if !self
            .state
            .lock()
            .map_err(|_| invalid("conversation journal lock poisoned"))?
            .legacy_ready
        {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "conversation recovery is incomplete",
            ));
        }
        self.with_index(|index, _| {
            let mut matching = index
                .removals
                .iter()
                .filter(|(_, r)| !r.closed && r.agent_id == agent.0);
            let open = matching.next().map(|(id, r)| (*id, r.clone()));
            if matching.next().is_some() {
                return Err(invalid("agent has multiple open removal records"));
            }
            Ok(open)
        })
    }

    /// Edit the authoritative record under the ownership lock. The worker
    /// never replaces the current claims with a stale snapshot.
    pub(super) fn update_removal<T>(
        &self,
        id: Uuid,
        create: Option<RemovalRecord>,
        edit: impl FnOnce(&mut RemovalRecord) -> io::Result<T>,
    ) -> io::Result<T> {
        self.with_index(|index, _| {
            let mut record = index.removals.get(&id).cloned().or(create).ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "removal record is missing")
            })?;
            let result = edit(&mut record)?;
            self.persist_removal(index, id, record)?;
            Ok(result)
        })
    }

    /// Use one complete provider inventory for all eligible pending searches.
    /// A failed provider query has no inventory and cannot settle a search.
    pub(super) fn settle_searches(
        &self,
        repos: &Path,
        inventory: &CompleteInventory,
        eligible: &BTreeSet<Uuid>,
    ) -> io::Result<()> {
        self.settle_searches_with(repos, inventory, eligible, |_| {})
    }

    fn settle_searches_with(
        &self,
        repos: &Path,
        inventory: &CompleteInventory,
        eligible: &BTreeSet<Uuid>,
        mut after_record: impl FnMut(Uuid),
    ) -> io::Result<()> {
        let provider = inventory.provider();
        let pending = self.with_index(|index, ready| {
            if !ready {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "conversation recovery is incomplete",
                ));
            }
            let mut pending = BTreeMap::<String, Vec<(i64, Uuid)>>::new();
            for id in eligible {
                if let Some(record) = index.removals.get(id) {
                    if let Some(cutoff) = record
                        .cutoff_seconds
                        .filter(|_| record.pending_search.contains(&provider))
                    {
                        pending
                            .entry(record.agent_id.clone())
                            .or_default()
                            .push((cutoff, *id));
                    }
                }
            }
            Ok(pending)
        })?;
        let mut candidates = BTreeMap::<&str, Vec<&Conversation>>::new();
        for conversation in inventory.values() {
            if let Some(agent) = conversation
                .cwd
                .as_deref()
                .and_then(|cwd| folder_owner(repos, cwd).ok().flatten())
            {
                if pending.contains_key(agent) {
                    candidates.entry(agent).or_default().push(conversation);
                }
            }
        }
        let mut failure = None;
        for (agent, mut removals) in pending {
            removals.sort_unstable();
            let rows = candidates
                .get(agent.as_str())
                .map_or(&[] as &[&Conversation], Vec::as_slice);
            for (_, id) in removals {
                let applied = self.with_index(|index, _| {
                    let Some(mut record) = index.removals.get(&id).cloned() else {
                        return Ok(());
                    };
                    let Some(cutoff) = record.cutoff_seconds.filter(|_| {
                        record.agent_id == agent && record.pending_search.contains(&provider)
                    }) else {
                        return Ok(());
                    };
                    for conversation in rows {
                        if before_cutoff(conversation, cutoff)
                            && !index.given_up(&conversation.id)
                            && !index.recorded_for_other(&conversation.id, None)
                        {
                            record
                                .conversations
                                .insert(conversation.id.clone(), Some(provider));
                        }
                    }
                    record.pending_search.remove(&provider);
                    record.trash.search_retry_ms.remove(&provider);
                    self.persist_removal(index, id, record)
                });
                if let Err(error) = applied {
                    tracing::warn!(removal = %id, ?provider, %error, "cannot settle provider inventory for removal");
                    failure.get_or_insert(error);
                    // The oldest cutoff must get first claim on this agent's
                    // conversations. Other agents do not depend on it.
                    break;
                }
                after_record(id);
            }
        }
        failure.map_or(Ok(()), Err)
    }

    /// Includes every active recorded owner; only unrecorded conversations use
    /// their directory. A removal excludes exact IDs, not their agent.
    pub(super) fn conversation_agent_ids(
        &self,
        repos: &Path,
        inventories: &[&CompleteInventory],
    ) -> io::Result<BTreeSet<String>> {
        self.with_index(|index, _| {
            let mut agents = BTreeSet::new();
            let mut recorded = BTreeSet::new();
            let mut closed_claims = BTreeSet::new();
            for record in index.removals.values() {
                if record.closed {
                    closed_claims.extend(record.conversations.keys());
                } else {
                    agents.insert(record.agent_id.clone());
                }
            }
            for (agent, journal) in &index.journals {
                if journal.was_released(agent, &index.removals) {
                    continue;
                }
                for id in journal
                    .facts
                    .keys()
                    .filter(|id| !closed_claims.contains(id))
                {
                    recorded.insert(id);
                    agents.insert(agent.clone());
                }
            }
            for conversation in inventories.iter().flat_map(|inventory| inventory.values()) {
                if !recorded.contains(&conversation.id) && !closed_claims.contains(&conversation.id)
                {
                    if let Some(owner) = conversation
                        .cwd
                        .as_deref()
                        .and_then(|cwd| folder_owner(repos, cwd).ok().flatten())
                    {
                        agents.insert(owner.into());
                    }
                }
            }
            Ok(agents)
        })
    }

    /// All linked conversations must pass ownership and cutoff checks before a
    /// provider can recursively delete any of them. A false result means a
    /// longer retry, not permission to delete the root on its own.
    pub(super) fn claim_descendants(
        &self,
        removal: Uuid,
        provider: Provider,
        id: &str,
        descendants: &[Conversation],
        repos: &Path,
    ) -> io::Result<bool> {
        self.with_index(|index, ready| {
            let Some(mut record) = index.removals.get(&removal).cloned() else {
                return Ok(false);
            };
            let Some(cutoff) = record.cutoff_seconds else {
                return Ok(false);
            };
            if !ready {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "conversation recovery is incomplete",
                ));
            }
            if record.conversations.get(id) != Some(&Some(provider)) {
                return Ok(false);
            }
            let mut new = false;
            for child in descendants {
                if child.id == id || !valid_name(&child.id) {
                    return Err(invalid("invalid linked conversation ID"));
                }
                if index.given_up(&child.id) {
                    continue;
                }
                // A still-active record for this agent is its newer run.
                if index.recorded_for_other(&child.id, None) || !before_cutoff(child, cutoff) {
                    return Ok(false);
                }
                let folder = child.cwd.as_deref().map(|cwd| folder_owner(repos, cwd));
                if !matches!(folder, None | Some(Ok(None)))
                    && !matches!(folder, Some(Ok(Some(owner))) if owner == record.agent_id)
                {
                    return Ok(false);
                }
                record
                    .conversations
                    .insert(child.id.clone(), Some(provider));
                new = true;
            }
            if new {
                self.persist_removal(index, removal, record)?;
            }
            Ok(true)
        })
    }

    pub(super) fn resolve_provider(
        &self,
        removal: Uuid,
        id: &str,
        provider: Provider,
    ) -> io::Result<()> {
        self.update_removal(removal, None, |record| {
            if record.cutoff_seconds.is_none() {
                return Err(invalid("cannot resolve a conversation in an open removal"));
            }
            match record.conversations.get_mut(id) {
                Some(known @ None) => *known = Some(provider),
                Some(Some(known)) if *known == provider => {}
                _ => {
                    return Err(invalid(
                        "conversation does not belong to this provider and removal",
                    ))
                }
            }
            Ok(())
        })
    }

    /// Keep a settled ID fenced until the entire removal record is retired.
    pub(super) fn settle_conversation(&self, removal: Uuid, id: &str) -> io::Result<()> {
        self.update_removal(removal, None, |record| {
            if record.cutoff_seconds.is_none() || !record.conversations.contains_key(id) {
                return Err(invalid("conversation is not eligible for settlement"));
            }
            record.settled_conversations.insert(id.to_owned());
            record.trash.conversation_retry_ms.remove(id);
            Ok(())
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

    #[test]
    fn search_releases_the_ownership_lock_between_removal_records() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let records = ConversationRecords::new(root);
        records.import_legacy(&[]).unwrap();
        let one = Uuid::new_v4();
        let two = Uuid::new_v4();
        let repos = Path::new("/repos");
        let mut inventory = CompleteInventory::new(Provider::Codex);
        for (agent, id) in [("41", one), ("42", two)] {
            records
                .update_removal(
                    id,
                    Some(RemovalRecord::new(&AgentId::new(agent))),
                    |record| {
                        record.schedule_search(5_999);
                        Ok(())
                    },
                )
                .unwrap();
            inventory.insert(Conversation {
                id: format!("session-{agent}"),
                cwd: Some(format!("/repos/agents/{agent}/scratch").into()),
                created_ms: Some(5_000),
                parent: None,
            });
        }
        let mut ran = false;
        records
            .settle_searches_with(repos, &inventory, &BTreeSet::from([one, two]), |id| {
                if id == one {
                    assert!(records.state.try_lock().is_ok());
                    records
                        .with_index(|index, _| {
                            records.append(
                                index,
                                "42",
                                Event {
                                    facts: Facts {
                                        id: "session-42".into(),
                                        provider: Some(Provider::Codex),
                                        resumable: false,
                                        replaces: None,
                                    },
                                    current: Some(Current::Started),
                                },
                                false,
                                false,
                            )
                        })
                        .unwrap();
                    ran = true;
                }
            })
            .unwrap();
        assert!(ran);
        assert!(records
            .removal(one)
            .unwrap()
            .unwrap()
            .conversations
            .contains_key("session-41"));
        assert!(records
            .removal(two)
            .unwrap()
            .unwrap()
            .conversations
            .is_empty());
    }

    #[test]
    fn search_claims_old_unrecorded_cwds_for_multiple_removals_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let one = Uuid::new_v4();
        let two = Uuid::new_v4();
        let repos = Path::new("/repos");
        let records = ConversationRecords::new(root.clone());
        records.import_legacy(&[]).unwrap();
        for (agent, id) in [("41", one), ("42", two)] {
            let agent = AgentId::new(agent);
            records
                .update_removal(id, Some(RemovalRecord::new(&agent)), |record| {
                    record.closed = true;
                    assert_eq!(record.schedule_search(5_999), 6);
                    Ok(())
                })
                .unwrap();
        }
        let claims = |id, time, cwd: &str| Conversation {
            id: String::from(id),
            cwd: Some(cwd.into()),
            created_ms: Some(time),
            parent: None,
        };
        let mut inventory = CompleteInventory::new(Provider::Codex);
        for row in [
            claims("old", 5_999, "/repos/worktrees/repo/41/subdir"),
            claims("new", 6_000, "/repos/worktrees/repo/41/subdir"),
            claims("scratch", 4_000, "/repos/agents/42/scratch/project"),
            claims("outside", 4_000, "/somewhere/worktrees/repo/41"),
            claims("not-a-component", 4_000, "/repos/worktrees/repo/410"),
            claims("not-scratch", 4_000, "/repos/agents/42/logs"),
            claims("traversal", 4_000, "/repos/worktrees/repo/41/../42"),
        ] {
            inventory.insert(row);
        }
        let reopened = ConversationRecords::new(root);
        reopened.import_legacy(&[]).unwrap();
        reopened
            .settle_searches(repos, &inventory, &BTreeSet::from([one, two]))
            .unwrap();
        let first = reopened.removal(one).unwrap().unwrap();
        assert_eq!(first.conversations.into_keys().collect::<Vec<_>>(), ["old"]);
        assert!(!first.pending_search.contains(&Provider::Codex));
        let second = reopened.removal(two).unwrap().unwrap();
        assert_eq!(
            second.conversations.into_keys().collect::<Vec<_>>(),
            ["scratch"]
        );
        assert!(second.pending_search.contains(&Provider::Claude));
        assert_eq!(
            reopened
                .conversation_agent_ids(repos, &[&inventory])
                .unwrap(),
            BTreeSet::from(["41".into(), "410".into()])
        );
    }

    #[tokio::test]
    async fn recorded_fork_and_new_run_win_over_cwd_and_block_linked_claims() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let owner = AgentId::new("41");
        let other = AgentId::new("42");
        let records = ConversationRecords::new(root.clone());
        records.import_legacy(&[]).unwrap();
        records
            .before_use(&owner, Provider::Codex, "parent")
            .await
            .unwrap();
        records
            .before_use(&other, Provider::Codex, "recorded-fork")
            .await
            .unwrap();
        let id = Uuid::new_v4();
        let mut removal = RemovalRecord::new(&owner);
        records.give_up_journal(id, &mut removal).unwrap();
        let epoch = removal.released_journal.unwrap();
        let dir = records.journal_root().unwrap();
        fs::rename(dir.path().join("41"), dir.path().join(".unc-moved")).unwrap();
        records.journal_moved(&owner, epoch).unwrap();
        records
            .before_use(&owner, Provider::Codex, "new-run")
            .await
            .unwrap();
        records
            .update_removal(id, None, |record| {
                record.schedule_search(4_000);
                Ok(())
            })
            .unwrap();
        let row = |id: &str, time, cwd: &str| Conversation {
            id: id.into(),
            cwd: Some(cwd.into()),
            created_ms: Some(time),
            parent: None,
        };
        let repo = Path::new("/repos");
        let outside = row("outside", 2_000, "/not-managed");
        let reopening = ConversationRecords::new(root);
        assert_eq!(
            reopening
                .claim_descendants(id, Provider::Codex, "parent", &[outside.clone()], repo)
                .unwrap_err()
                .kind(),
            io::ErrorKind::WouldBlock
        );
        for blocked in [
            row("new-run", 2_000, "/repos/worktrees/bucket/41"),
            row("newer", 5_000, "/repos/worktrees/bucket/41"),
            row("recorded-fork", 1_000, "/repos/worktrees/bucket/41"),
            row("another-owner", 2_000, "/repos/agents/42/scratch/child"),
        ] {
            assert!(!records
                .claim_descendants(
                    id,
                    Provider::Codex,
                    "parent",
                    &[outside.clone(), blocked],
                    repo
                )
                .unwrap());
            assert!(!records
                .removal(id)
                .unwrap()
                .unwrap()
                .conversations
                .contains_key("outside"));
        }
        assert!(records
            .claim_descendants(id, Provider::Codex, "parent", &[outside], repo)
            .unwrap());
        let mut inventory = CompleteInventory::new(Provider::Codex);
        inventory.insert(row("recorded-fork", 1_000, "/repos/worktrees/bucket/41"));
        inventory.insert(row("new-run", 2_000, "/repos/worktrees/bucket/41"));
        inventory.insert(row("unrecorded-fork", 2_000, "/repos/worktrees/bucket/41"));
        records
            .settle_searches(repo, &inventory, &BTreeSet::from([id]))
            .unwrap();
        assert_eq!(
            records
                .removal(id)
                .unwrap()
                .unwrap()
                .conversations
                .into_keys()
                .collect::<Vec<_>>(),
            ["outside", "parent", "unrecorded-fork"]
        );
    }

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
