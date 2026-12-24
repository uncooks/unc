use super::{folder_owner, invalid, valid_name, LegacyClaim, Provider, MISSING_SESSION};
use crate::{safe_remove::PinnedRoot, types::AgentId, wire::RetainedCheckoutSession};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use uuid::Uuid;

const LIMIT: u64 = 16 * 1024 * 1024;
pub(in crate::engine) const TRASH_LIST: &str = "conversations.json";

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub(crate) struct Key {
    pub provider: Option<Provider>,
    pub id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub(crate) struct Entry {
    pub key: Key,
    pub folder: Option<PathBuf>,
    pub resumable: bool,
    pub replaces: Option<String>,
    pub found: bool,
}

impl Entry {
    fn new(provider: Provider, id: &str, folder: Option<&Path>) -> Self {
        Self {
            key: Key {
                provider: Some(provider),
                id: id.into(),
            },
            folder: folder.map(Path::to_owned),
            resumable: false,
            replaces: None,
            found: false,
        }
    }

    fn validate(&self) -> io::Result<()> {
        if !valid_name(&self.key.id)
            || self.replaces.as_deref().is_some_and(|id| !valid_name(id))
            || self.folder.as_ref().is_some_and(|path| {
                !path.is_absolute() || path.components().any(|c| c == Component::ParentDir)
            })
        {
            return Err(invalid("invalid conversation list entry"));
        }
        Ok(())
    }
}

#[derive(Clone, Default, Eq, PartialEq, Serialize, Deserialize)]
struct List {
    entries: Vec<Entry>,
    current: Option<Key>,
}

impl List {
    fn owner_position(&self, key: &Key) -> Option<usize> {
        self.entries
            .iter()
            .position(|e| !e.found && e.key == *key)
            .or_else(|| {
                self.entries
                    .iter()
                    .position(|e| !e.found && e.key.provider.is_none() && e.key.id == key.id)
            })
    }

    fn owned(&self, key: &Key) -> Option<&Entry> {
        self.owner_position(key).map(|pos| &self.entries[pos])
    }

    fn claim(&mut self, mut entry: Entry, update: bool, current: bool) {
        let exact = self.entries.iter().position(|e| e.key == entry.key);
        let legacy = || {
            self.entries.iter().position(|e| {
                e.key.id == entry.key.id
                    && (e.key.provider.is_none() || entry.key.provider.is_none())
            })
        };
        if let Some(position) = exact.or_else(legacy) {
            let prior = &mut self.entries[position];
            entry.key.provider = entry.key.provider.or(prior.key.provider);
            if self.current.as_ref() == Some(&prior.key) {
                self.current = Some(entry.key.clone());
            }
            prior.key = entry.key.clone();
            prior.found = false;
            if update {
                prior.folder = entry.folder.or(prior.folder.take());
                prior.resumable |= entry.resumable;
                prior.replaces = entry.replaces.or(prior.replaces.take());
            }
        } else {
            self.entries.push(entry.clone());
        }
        if current {
            self.current = Some(entry.key);
        }
    }
}

#[derive(Clone, Eq, Ord, PartialEq, PartialOrd)]
enum Location {
    Live(String),
    Trash(Uuid),
}

const LIVE: usize = 0;
const OWNED: usize = 1;
const TRASH: usize = 2;

#[derive(Default)]
struct Index {
    lists: BTreeMap<Location, io::Result<List>>,
    counts: BTreeMap<String, BTreeMap<Option<Provider>, [i32; 3]>>,
}

impl Index {
    fn set(&mut self, at: Location, value: Option<io::Result<List>>) {
        let prior = self.lists.remove(&at);
        let live = matches!(at, Location::Live(_));
        for (list, delta) in [(&prior, -1), (&value, 1)] {
            if let Some(Ok(list)) = list {
                for entry in &list.entries {
                    let kinds = self.counts.entry(entry.key.id.clone()).or_default();
                    let counts = kinds.entry(entry.key.provider).or_default();
                    counts[if live { LIVE } else { TRASH }] += delta;
                    counts[OWNED] += if live && !entry.found { delta } else { 0 };
                    kinds.retain(|_, counts| *counts != [0; 3]);
                    if kinds.is_empty() {
                        self.counts.remove(&entry.key.id);
                    }
                }
            }
        }
        if let Some(list) = value {
            self.lists.insert(at, list);
        }
    }

    fn get(&self, at: &Location) -> io::Result<Option<&List>> {
        self.lists
            .get(at)
            .map(|list| {
                list.as_ref()
                    .map_err(|e| io::Error::new(e.kind(), e.to_string()))
            })
            .transpose()
    }

    fn has(&self, key: &Key, slot: usize, exact: bool) -> bool {
        self.counts.get(&key.id).is_some_and(|kinds| {
            kinds.iter().any(|(provider, count)| {
                count[slot] > 0
                    && (*provider == key.provider
                        || !exact && (provider.is_none() || key.provider.is_none()))
            })
        })
    }
}

/// The private list index and filesystem commits share one lock; callers use blocking I/O.
pub(crate) struct SessionLists {
    sessions: PinnedRoot,
    trash: PinnedRoot,
    index: Mutex<Index>,
    #[cfg(test)]
    pub(in crate::engine) fail_handoff_sync: std::sync::atomic::AtomicBool,
}

impl SessionLists {
    /// Load both sets of lists without mistaking an unreadable file for an empty list.
    pub(crate) fn load(runtime: &PinnedRoot) -> io::Result<Self> {
        let sessions = runtime.child(Path::new(".sessions"), true)?;
        let trash = runtime.child(Path::new(".trash"), true)?;
        runtime.sync_directory()?;
        let mut index = Index::default();
        for entry in fs::read_dir(sessions.descriptor_path())? {
            let name = entry?.file_name();
            if let Some(agent) = name.to_str().filter(|name| valid_name(name)) {
                index.set(
                    Location::Live(agent.into()),
                    Some(read(&sessions, Path::new(agent), false)),
                );
            }
        }
        for entry in fs::read_dir(trash.descriptor_path())? {
            let name = entry?.file_name();
            let Some(batch) = name
                .to_str()
                .and_then(|name| Uuid::parse_str(name).ok())
                .filter(|id| id.to_string() == name.to_string_lossy())
            else {
                continue;
            };
            let dir = trash.child(Path::new(&name), false);
            let list = dir.and_then(|dir| read(&dir, Path::new(TRASH_LIST), true));
            if !matches!(&list, Err(e) if e.kind() == io::ErrorKind::NotFound) {
                index.set(Location::Trash(batch), Some(list));
            }
        }
        Ok(Self {
            sessions,
            trash,
            index: Mutex::new(index),
            #[cfg(test)]
            fail_handoff_sync: false.into(),
        })
    }

    /// Durably claim an authorized use unless only trash names the conversation.
    pub(crate) fn before_use(
        &self,
        agent: &AgentId,
        provider: Provider,
        id: &str,
        folder: Option<&Path>,
    ) -> io::Result<()> {
        self.record(agent, Entry::new(provider, id, folder), false)
    }

    /// Accept an owned entry or an uncontested hint in the named source's list.
    /// This does not claim the conversation or promote the hint.
    pub(crate) fn check_source(
        &self,
        agent: &AgentId,
        provider: Provider,
        id: &str,
    ) -> io::Result<Entry> {
        let key = Key {
            provider: Some(provider),
            id: id.into(),
        };
        let index = self.index.lock().unwrap();
        let list = index.get(&live(agent)?)?.ok_or_else(missing)?;
        if let Some(entry) = list.owned(&key) {
            return Ok(entry.clone());
        }
        let hint = list
            .entries
            .iter()
            .find(|entry| entry.found && entry.key == key)
            .ok_or_else(missing)?;
        if index.has(&key, OWNED, false)
            || index.has(&key, TRASH, false)
            || index
                .lists
                .iter()
                .any(|(location, list)| matches!(location, Location::Live(_)) && list.is_err())
        {
            return Err(missing());
        }
        Ok(hint.clone())
    }

    /// Claim the provider's successful start and persist its current address before publication.
    pub(crate) fn started(
        &self,
        agent: &AgentId,
        provider: Provider,
        id: &str,
        folder: Option<&Path>,
        resumable: bool,
        replaces: Option<&str>,
    ) -> io::Result<()> {
        let mut entry = Entry::new(provider, id, folder);
        entry.resumable = resumable;
        entry.replaces = replaces.map(str::to_owned);
        self.record(agent, entry, true)
    }

    /// Mark an existing owned entry resumable without creating one or changing current.
    pub(crate) fn resumable(
        &self,
        agent: &AgentId,
        provider: Provider,
        id: &str,
    ) -> io::Result<()> {
        let at = live(agent)?;
        let mut index = self.index.lock().unwrap();
        let Some(mut list) = index.get(&at)?.cloned() else {
            return Ok(());
        };
        let key = Key {
            provider: Some(provider),
            id: id.into(),
        };
        if let Some(pos) = list.owner_position(&key) {
            list.entries[pos].resumable = true;
            self.write_live(&mut index, at, list)?;
        }

        Ok(())
    }

    /// Return only the agent's real current conversation for checkout-only confirmation.
    pub(crate) fn retained_current(
        &self,
        agent: &AgentId,
    ) -> io::Result<Option<RetainedCheckoutSession>> {
        Ok(self
            .index
            .lock()
            .unwrap()
            .get(&live(agent)?)?
            .and_then(|list| {
                let entry = list.owned(list.current.as_ref()?)?;
                Some(RetainedCheckoutSession {
                    id: entry.key.id.clone(),
                    resumable: entry.resumable,
                    replaces: entry.replaces.clone(),
                })
            }))
    }

    /// Move the list last into a fresh batch and sync both parents.
    pub(in crate::engine) fn hand_off(&self, agent: &AgentId, batch: Uuid) -> io::Result<()> {
        let from = live(agent)?;
        let to = Location::Trash(batch);
        let mut index = self.index.lock().unwrap();
        let dir = self.batch(batch)?;
        let source = read(&self.sessions, Path::new(&agent.0), true);
        if !matches!(&source, Err(error) if error.kind() == io::ErrorKind::NotFound) {
            self.sessions
                .move_entry_to(OsStr::new(&agent.0), &dir, OsStr::new(TRASH_LIST))?;
            index.set(from, None);
            index.set(to, Some(source));
        } else if index.lists.contains_key(&from) {
            return Err(invalid("indexed conversation list missing from disk"));
        }
        #[cfg(test)]
        if self
            .fail_handoff_sync
            .swap(false, std::sync::atomic::Ordering::Relaxed)
        {
            return Err(io::Error::other("injected handoff sync failure"));
        }
        dir.sync_directory()?;
        self.trash.sync_directory()?;
        self.sessions.sync_directory()
    }

    /// Drop exact shared entries, returning only entries with no possible in-place owner.
    pub(in crate::engine) fn pending(&self, batch: Uuid) -> io::Result<Vec<Entry>> {
        let mut index = self.index.lock().unwrap();
        let at = Location::Trash(batch);
        if !index.lists.contains_key(&at) {
            return Ok(Vec::new());
        }
        let unreadable = index
            .lists
            .iter()
            .filter_map(|(at, list)| match (at, list) {
                (Location::Live(agent), Err(_)) => Some(agent.clone()),
                _ => None,
            })
            .collect::<Vec<_>>();
        for agent in unreadable {
            let restored = read(&self.sessions, Path::new(&agent), false)?;
            index.set(Location::Live(agent), Some(Ok(restored)));
        }
        if matches!(index.lists.get(&at), Some(Err(_))) {
            let restored = read(&self.batch(batch)?, Path::new(TRASH_LIST), true)?;
            index.set(at.clone(), Some(Ok(restored)));
        }
        let Some(list) = index.get(&at)? else {
            return Ok(Vec::new());
        };
        let mut pending = Vec::new();
        let mut shared = BTreeSet::new();
        for entry in &list.entries {
            if entry.key.provider.is_some() && index.has(&entry.key, OWNED, true) {
                shared.insert(entry.key.clone());
            } else if !index.has(&entry.key, OWNED, false) {
                pending.push(entry.clone());
            }
        }
        if !shared.is_empty() {
            self.settle_locked(&mut index, batch, &shared)?;
        }
        Ok(pending)
    }

    /// Retire only verified-gone entries; true means the trash list is durably absent.
    pub(in crate::engine) fn settle(&self, batch: Uuid, gone: &BTreeSet<Key>) -> io::Result<bool> {
        self.settle_locked(&mut self.index.lock().unwrap(), batch, gone)
    }

    /// Add new cwd-only hints with one durable rewrite per agent, never conferring ownership.
    pub(in crate::engine) fn add_found(
        &self,
        repos: &Path,
        conversations: impl IntoIterator<Item = (Provider, String, PathBuf)>,
    ) {
        let mut agents = BTreeMap::<_, Vec<_>>::new();
        for (provider, id, folder) in conversations {
            if let Ok(Some(agent)) = folder_owner(repos, &folder) {
                let mut entry = Entry::new(provider, &id, None);
                entry.found = true;
                agents.entry(agent.to_owned()).or_default().push(entry);
            }
        }
        for (agent, entries) in agents {
            let at = Location::Live(agent.clone());
            let mut index = self.index.lock().unwrap();
            let result = (|| {
                let mut list = index.get(&at)?.cloned().unwrap_or_default();
                let len = list.entries.len();
                let mut seen = BTreeSet::new();
                list.entries.extend(entries.into_iter().filter(|e| {
                    e.validate().is_ok()
                        && !index.has(&e.key, LIVE, false)
                        && !index.has(&e.key, TRASH, false)
                        && seen.insert(e.key.clone())
                }));
                if list.entries.len() != len {
                    self.write_live(&mut index, at, list)?;
                }
                Ok::<_, io::Error>(())
            })();
            if let Err(error) = result {
                tracing::error!(agent_id = agent, %error, "could not record discovered conversations");
            }
        }
    }

    /// Fold the outbox's legacy evidence once; the caller persists its capture bit.
    pub(crate) fn import_legacy(
        &self,
        captured: &mut bool,
        claims: impl IntoIterator<Item = (LegacyClaim, Option<PathBuf>)>,
    ) {
        if *captured {
            return;
        }
        let mut agents = BTreeMap::<_, Vec<_>>::new();
        for (claim, folder) in claims {
            agents
                .entry(claim.agent_id.clone())
                .or_default()
                .push((claim, folder));
        }
        for (agent, mut claims) in agents {
            claims.sort_by_key(|(claim, _)| (claim.generation, claim.ordinal));
            let mut index = self.index.lock().unwrap();
            let result = (|| {
                let at = live(&AgentId::new(&agent))?;
                let mut list = index.get(&at)?.cloned().unwrap_or_default();
                for (claim, folder) in &claims {
                    let entry = Entry {
                        key: Key {
                            provider: claim.provider,
                            id: claim.id.clone(),
                        },
                        folder: folder.clone(),
                        resumable: claim.resumable,
                        replaces: claim.replaces.clone(),
                        found: false,
                    };
                    if let Err(error) = entry.validate() {
                        tracing::error!(agent_id = agent, conversation_id = claim.id, %error, "invalid legacy conversation");
                        continue;
                    }
                    list.claim(entry, true, claim.current);
                }
                self.write_live(&mut index, at, list)
            })();
            if let Err(error) = result {
                for (claim, _) in claims {
                    tracing::error!(agent_id = agent, conversation_id = claim.id, %error, "could not import legacy conversation");
                }
            }
        }
        *captured = true;
    }

    fn batch(&self, batch: Uuid) -> io::Result<PinnedRoot> {
        self.trash.child(Path::new(&batch.to_string()), false)
    }

    fn record(&self, agent: &AgentId, entry: Entry, started: bool) -> io::Result<()> {
        entry.validate()?;
        let at = live(agent)?;
        let mut index = self.index.lock().unwrap();
        let mut list = index.get(&at)?.cloned().unwrap_or_default();
        if index.has(&entry.key, TRASH, false) && !index.has(&entry.key, OWNED, false) {
            return Err(missing());
        }
        list.claim(entry, started, started);
        self.write_live(&mut index, at, list)
    }

    fn write_live(&self, index: &mut Index, at: Location, list: List) -> io::Result<()> {
        let Location::Live(agent) = &at else {
            unreachable!()
        };
        if index.get(&at)?.is_none_or(|old| *old != list) {
            write(&self.sessions, Path::new(agent), &list)?;
            index.set(at, Some(Ok(list)));
        }
        Ok(())
    }

    fn settle_locked(
        &self,
        index: &mut Index,
        batch: Uuid,
        gone: &BTreeSet<Key>,
    ) -> io::Result<bool> {
        let at = Location::Trash(batch);
        let Some(mut list) = index.get(&at)?.cloned() else {
            return Ok(true);
        };
        let dir = self.batch(batch)?;
        let path = Path::new(TRASH_LIST);
        let old_len = list.entries.len();
        list.entries.retain(|e| !gone.contains(&e.key));
        let empty = list.entries.is_empty();
        if empty {
            if let Err(error) = dir.remove_regular(path) {
                if error.kind() != io::ErrorKind::NotFound {
                    return Err(error);
                }
            }
            dir.sync_directory()?;
        } else if list.entries.len() != old_len {
            list.current = None;
            write(&dir, path, &list)?;
        } else {
            return Ok(false);
        }
        index.set(at, (!empty).then_some(Ok(list)));
        Ok(empty)
    }
}

fn live(agent: &AgentId) -> io::Result<Location> {
    valid_name(&agent.0)
        .then(|| Location::Live(agent.0.clone()))
        .ok_or_else(|| invalid("invalid agent id"))
}

fn missing() -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, MISSING_SESSION)
}

fn read(root: &PinnedRoot, path: &Path, optional: bool) -> io::Result<List> {
    let result: io::Result<List> = (|| {
        let mut bytes = Vec::new();
        root.open_regular(path)?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > LIMIT {
            return Err(invalid("conversation list exceeds size limit"));
        }
        let list: List = serde_json::from_slice(&bytes)?;
        let mut keys = BTreeSet::new();
        for entry in &list.entries {
            entry.validate()?;
            if !keys.insert(&entry.key) {
                return Err(invalid("duplicate conversation list entry"));
            }
        }
        if let Some(current) = &list.current {
            if !list.entries.iter().any(|e| e.key == *current && !e.found) {
                return Err(invalid("invalid current conversation"));
            }
        }
        Ok(list)
    })();
    if let Err(error) = &result {
        if !optional || error.kind() != io::ErrorKind::NotFound {
            tracing::error!(path = %root.path().join(path).display(), %error, "unreadable conversation list");
        }
    }
    result
}

fn write(root: &PinnedRoot, path: &Path, list: &List) -> io::Result<()> {
    let bytes = serde_json::to_vec(list)?;
    if bytes.len() as u64 > LIMIT {
        return Err(invalid("conversation list exceeds size limit"));
    }
    root.write_regular_atomic(path, &bytes)?;
    root.sync_directory()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Barrier, thread};

    const SESSION: &str = "session-a";
    const P: Provider = Provider::Codex;

    fn fixture() -> (tempfile::TempDir, PinnedRoot, SessionLists) {
        let temp = tempfile::tempdir().unwrap();
        let runtime = PinnedRoot::admit(&temp.path().join("runtime"), true).unwrap();
        let lists = SessionLists::load(&runtime).unwrap();
        (temp, runtime, lists)
    }

    fn batch(lists: &SessionLists) -> Uuid {
        let batch = Uuid::new_v4();
        lists
            .trash
            .child(Path::new(&batch.to_string()), true)
            .unwrap();
        batch
    }

    #[test]
    fn torn_write_keeps_previous_current_and_interrupted_temp_is_ignored() {
        let (_temp, runtime, lists) = fixture();
        let agent = AgentId::new("41");
        let checkout = Path::new("/repos/worktrees/store/41");
        lists
            .started(&agent, P, SESSION, Some(checkout), true, None)
            .unwrap();
        lists
            .before_use(&agent, P, SESSION, Some(Path::new("/wrong")))
            .unwrap();
        assert_eq!(
            lists
                .check_source(&agent, P, SESSION)
                .unwrap()
                .folder
                .as_deref(),
            Some(checkout)
        );
        let root = lists.sessions.descriptor_path();
        fs::write(root.join(".unc-list.tmp"), b"{").unwrap();
        fs::rename(root.join("41"), root.join(".backup")).unwrap();
        fs::create_dir(root.join("41")).unwrap();
        assert!(lists.started(&agent, P, "next", None, false, None).is_err());
        assert_eq!(lists.retained_current(&agent).unwrap().unwrap().id, SESSION);
        fs::remove_dir(root.join("41")).unwrap();
        fs::rename(root.join(".backup"), root.join("41")).unwrap();
        let reopened = SessionLists::load(&runtime).unwrap();
        assert_eq!(
            reopened.retained_current(&agent).unwrap().unwrap().id,
            SESSION
        );
        assert!(reopened.check_source(&agent, P, "next").is_err());
    }

    #[test]
    fn handoff_wins_over_later_start_and_source_use_even_after_restart() {
        let (_temp, runtime, lists) = fixture();
        let a = AgentId::new("41");
        let b = AgentId::new("42");
        lists.started(&a, P, SESSION, None, false, None).unwrap();
        assert!(lists.check_source(&b, P, SESSION).is_err());
        let old = batch(&lists);
        lists.hand_off(&a, old).unwrap();
        let reopened = SessionLists::load(&runtime).unwrap();
        for agent in [&a, &b] {
            let error = reopened.before_use(agent, P, SESSION, None).unwrap_err();
            assert_eq!(error.to_string(), MISSING_SESSION);
            assert!(reopened
                .started(agent, P, SESSION, None, false, None)
                .is_err());
            assert!(reopened.check_source(agent, P, SESSION).is_err());
        }
        let pending = reopened.pending(old).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(reopened
            .settle(old, &BTreeSet::from([pending[0].key.clone()]))
            .unwrap());
        assert!(reopened
            .batch(old)
            .unwrap()
            .open_regular(Path::new(TRASH_LIST))
            .is_err());
    }

    #[test]
    fn real_owner_written_first_wins_until_its_own_handoff() {
        let (_temp, _runtime, lists) = fixture();
        let a = AgentId::new("41");
        let b = AgentId::new("42");
        for agent in [&a, &b] {
            lists.before_use(agent, P, SESSION, None).unwrap();
        }
        let first = batch(&lists);
        lists.hand_off(&a, first).unwrap();
        assert!(lists.pending(first).unwrap().is_empty());
        assert!(lists.settle(first, &BTreeSet::new()).unwrap());
        assert!(lists.check_source(&a, P, SESSION).is_err());
        assert!(lists.check_source(&b, P, SESSION).is_ok());
        let last = batch(&lists);
        lists.hand_off(&b, last).unwrap();
        assert_eq!(lists.pending(last).unwrap()[0].key.id, SESSION);
    }

    #[test]
    fn simultaneous_handoffs_both_keep_the_pending_conversation() {
        let (_temp, _runtime, lists) = fixture();
        let a = AgentId::new("41");
        let b = AgentId::new("42");
        for agent in [&a, &b] {
            lists.before_use(agent, P, SESSION, None).unwrap();
        }
        let one = batch(&lists);
        let two = batch(&lists);
        let barrier = Barrier::new(2);
        thread::scope(|scope| {
            let run = |agent: &AgentId, batch| {
                barrier.wait();
                lists.hand_off(agent, batch).unwrap();
            };
            scope.spawn(move || run(&a, one));
            scope.spawn(move || run(&b, two));
        });
        for batch in [one, two] {
            assert_eq!(lists.pending(batch).unwrap()[0].key.id, SESSION);
        }
    }

    #[test]
    fn found_hints_authorize_only_the_named_source_without_ownership_or_trash() {
        let (temp, _runtime, lists) = fixture();
        let a = AgentId::new("41");
        let b = AgentId::new("42");
        let folder = temp.path().join("agents/41/scratch/inside");
        lists.add_found(temp.path(), [(P, SESSION.into(), folder.clone())]);
        let hint = lists.check_source(&a, P, SESSION).unwrap();
        assert!(hint.found);
        assert!(hint.folder.is_none());
        assert!(lists.check_source(&b, P, SESSION).is_err());
        assert!(lists.check_source(&a, Provider::Claude, SESSION).is_err());
        assert!(lists.retained_current(&a).unwrap().is_none());
        lists.before_use(&b, P, SESSION, None).unwrap();
        assert!(!lists.check_source(&b, P, SESSION).unwrap().found);
        assert!(lists.check_source(&a, P, SESSION).is_err());
        let old = batch(&lists);
        lists.hand_off(&b, old).unwrap();
        assert!(lists.check_source(&a, P, SESSION).is_err());
        assert_eq!(lists.pending(old).unwrap()[0].key.id, SESSION);
        assert!(lists.before_use(&a, P, SESSION, Some(&folder)).is_err());
        lists.add_found(temp.path(), [(P, "other".into(), folder.clone())]);
        lists.before_use(&a, P, "other", Some(&folder)).unwrap();
        assert!(!lists.check_source(&a, P, "other").unwrap().found);
        assert!(lists.retained_current(&a).unwrap().is_none());
    }

    #[test]
    fn unreadable_live_list_blocks_the_hint_fallback_but_not_own_entries() {
        let (temp, runtime, lists) = fixture();
        let agent = AgentId::new("41");
        lists.add_found(
            temp.path(),
            [(P, SESSION.into(), temp.path().join("agents/41/scratch"))],
        );
        lists.before_use(&agent, P, "known", None).unwrap();
        lists
            .sessions
            .write_regular_atomic(Path::new("42"), b"{")
            .unwrap();
        let reopened = SessionLists::load(&runtime).unwrap();
        assert!(reopened.check_source(&agent, P, SESSION).is_err());
        assert!(!reopened.check_source(&agent, P, "known").unwrap().found);
    }

    #[test]
    fn handoff_keeps_a_rename_visible_even_if_the_index_was_not_updated() {
        let (_temp, _runtime, lists) = fixture();
        let a = AgentId::new("41");
        let entry = Entry::new(P, SESSION, None);
        write(
            &lists.sessions,
            Path::new(&a.0),
            &List {
                entries: vec![entry],
                current: None,
            },
        )
        .unwrap();
        let batch = batch(&lists);
        lists.hand_off(&a, batch).unwrap();
        assert_eq!(lists.pending(batch).unwrap()[0].key.id, SESSION);
        assert!(lists.before_use(&a, P, SESSION, None).is_err());
    }

    #[test]
    fn same_agent_can_start_again_without_reopening_its_old_trash() {
        let (_temp, runtime, lists) = fixture();
        let agent = AgentId::new("41");
        lists
            .started(&agent, P, SESSION, None, false, None)
            .unwrap();
        let old = batch(&lists);
        lists.hand_off(&agent, old).unwrap();
        lists.resumable(&agent, P, SESSION).unwrap();
        lists.started(&agent, P, "new", None, false, None).unwrap();
        lists.resumable(&agent, P, "new").unwrap();
        assert!(lists.hand_off(&agent, old).is_err());
        let reopened = SessionLists::load(&runtime).unwrap();
        let current = reopened.retained_current(&agent).unwrap().unwrap();
        assert_eq!(current.id, "new");
        assert!(current.resumable);
        assert_eq!(reopened.pending(old).unwrap()[0].key.id, SESSION);
    }

    #[test]
    fn unreadable_live_list_blocks_deletion_but_unreadable_trash_is_isolated() {
        let (_temp, runtime, lists) = fixture();
        let a = AgentId::new("41");
        lists.started(&a, P, SESSION, None, false, None).unwrap();
        let good = batch(&lists);
        lists.hand_off(&a, good).unwrap();
        let broken = batch(&lists);
        let corrupt = b"{";
        lists
            .batch(broken)
            .unwrap()
            .write_regular_atomic(Path::new(TRASH_LIST), corrupt)
            .unwrap();
        lists
            .sessions
            .write_regular_atomic(Path::new("42"), corrupt)
            .unwrap();
        let lists = SessionLists::load(&runtime).unwrap();
        assert!(lists
            .before_use(&AgentId::new("42"), P, "new", None)
            .is_err());
        assert!(lists.pending(good).is_err());
        write(&lists.sessions, Path::new("42"), &List::default()).unwrap();
        assert_eq!(lists.pending(good).unwrap()[0].key.id, SESSION);
        assert!(lists.pending(broken).is_err());
        assert!(lists.settle(broken, &BTreeSet::new()).is_err());
    }

    #[test]
    fn v36_import_folds_sorted_evidence_once_and_retains_unknown_provider() {
        let (_temp, runtime, lists) = fixture();
        let agent = AgentId::new("41");
        let claim = |id: &str, ordinal, provider, current, resumable| LegacyClaim {
            agent_id: agent.0.clone(),
            id: id.into(),
            provider,
            generation: 1,
            ordinal,
            resumable,
            replaces: None,
            current,
        };
        let folder = PathBuf::from("/repos/agents/41/scratch");
        let claims = || {
            [
                (claim("new", 4, None, false, true), None),
                (claim("new", 3, None, true, false), Some(folder.clone())),
                (claim("old", 2, Some(P), true, true), None),
                (claim("invalid/name", 5, None, true, true), None),
            ]
        };
        let mut captured = false;
        lists.import_legacy(&mut captured, claims());
        assert!(captured);
        let old = lists.check_source(&agent, P, "old").unwrap();
        assert!(old.resumable);
        let new = lists.check_source(&agent, Provider::Claude, "new").unwrap();
        assert_eq!(new.key.provider, None);
        assert_eq!(new.folder, Some(folder.clone()));
        let current = lists.retained_current(&agent).unwrap().unwrap();
        assert_eq!(current.id, "new");
        assert!(current.resumable);

        let batch = batch(&lists);
        lists.hand_off(&agent, batch).unwrap();
        let gone: BTreeSet<_> = lists
            .pending(batch)
            .unwrap()
            .into_iter()
            .map(|e| e.key)
            .collect();
        assert_eq!(gone.len(), 2);
        assert!(lists.settle(batch, &gone).unwrap());
        let reopened = SessionLists::load(&runtime).unwrap();
        reopened.import_legacy(&mut captured, claims());
        assert!(reopened.retained_current(&agent).unwrap().is_none());
    }

    #[test]
    fn legacy_live_claim_blocks_destructive_absence_for_either_uuid_provider() {
        let (_temp, _runtime, lists) = fixture();
        let retiring = AgentId::new("41");
        let legacy = AgentId::new("42");
        let mut captured = false;
        lists.import_legacy(
            &mut captured,
            [(
                LegacyClaim {
                    agent_id: legacy.0.clone(),
                    id: SESSION.into(),
                    provider: None,
                    generation: 0,
                    ordinal: 0,
                    resumable: true,
                    replaces: None,
                    current: true,
                },
                None,
            )],
        );
        lists
            .started(&retiring, P, SESSION, None, false, None)
            .unwrap();
        let retired = batch(&lists);
        lists.hand_off(&retiring, retired).unwrap();
        assert!(lists.pending(retired).unwrap().is_empty());
        assert!(!lists.settle(retired, &BTreeSet::new()).unwrap());
        lists
            .before_use(&legacy, Provider::Claude, SESSION, None)
            .unwrap();
        assert_eq!(lists.pending(retired).unwrap()[0].key.provider, Some(P));
    }
}
