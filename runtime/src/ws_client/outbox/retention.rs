//! Retained workspace reconciliation sidecars, serialized by the signal-store writer.
use super::*;
use crate::types::{RetainedEntry, RetainedScope};

const PREFIX: &str = "metadata.retention.v1.";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SessionLocator {
    pub agent_id: String,
    pub revision: Uuid,
    pub generation: u64,
    pub ordinal: u64,
    pub git: bool,
    pub cwd: Option<DurableRelativePath>,
    pub rollout: Option<DurableRelativePath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub execution: Option<SessionExecution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_checkout: Option<ArchivedCheckoutLocation>,
}

/// A checked or durably recorded cwd for transcript reads, not a launch or
/// review witness. The checkout can be gone when this address is used.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ArchivedCheckoutLocation {
    pub cwd: String,
    pub repo: Option<SessionRepo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Reconciliation {
    pub entry: RetainedEntry,
    pub scope: RetainedScope,
    pub done: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) enum Sidecar {
    Session(SessionLocator),
    Cleanup(Reconciliation),
}
impl Sidecar {
    fn name(&self) -> String {
        match self {
            Self::Session(l) => format!("{PREFIX}session.{}.json", hex_encode(&l.agent_id)),
            Self::Cleanup(r) => format!("{PREFIX}cleanup.{}.json", revision(&r.entry)),
        }
    }
}

fn exit_rank(r: &ExitedAgentRecord) -> (u64, u64) {
    (r.execution_generation.unwrap_or(0), r.ordinal.unwrap_or(0))
}
fn revision(e: &RetainedEntry) -> Uuid {
    match e {
        RetainedEntry::Workspace { revision, .. }
        | RetainedEntry::SessionLocator { revision, .. } => *revision,
    }
}
pub(crate) fn eligible(r: &ExitedAgentRecord) -> bool {
    r.phase.is_acknowledged()
        && r.keep_worktree
        && r.service_disposition == ExitedAgentDisposition::Cleaned
        && r.worktree_disposition == ExitedAgentDisposition::Retained
        && r.worktree.is_some()
        && r.ordinal.is_some()
        && r.signal_id.is_some()
        && r.agent_id
            .parse::<i32>()
            .is_ok_and(|id| id > 0 && id.to_string() == r.agent_id)
}

#[derive(Default, Debug)]
pub(super) struct Sidecars {
    pub(super) sessions: BTreeMap<String, SessionLocator>,
    pub(super) session_journal: session::SessionJournal,
    cleanups: HashMap<Uuid, Reconciliation>,
}
impl Sidecars {
    fn insert(&mut self, c: Sidecar) {
        match c {
            Sidecar::Session(l) => {
                self.sessions.insert(l.agent_id.clone(), l);
            }
            Sidecar::Cleanup(r) => {
                self.cleanups.insert(revision(&r.entry), r);
            }
        }
    }
    pub(super) fn load(&mut self, dir: &OwnedFd, name: &str) -> io::Result<bool> {
        if self.session_journal.load(dir, name)? {
            return Ok(true);
        }
        if !name.starts_with(PREFIX) {
            return Ok(false);
        }
        // A corrupt obligation cannot safely be discarded and re-observed.
        let (bytes, _) = read_regular_file(dir, name, MAX_EXITED_AGENT_BYTES)?;
        let c: Sidecar = serde_json::from_slice(&bytes)?;
        if c.name() != name {
            return Err(redacted_error("retention sidecar identity mismatch"));
        }
        if let Sidecar::Session(l) = &c {
            if l.cwd.as_ref().is_some_and(|p| !valid_relative_path(p, 2))
                || l.rollout
                    .as_ref()
                    .is_some_and(|p| !valid_relative_path(p, 16))
                || l.archived_checkout
                    .as_ref()
                    .is_some_and(|c| !Path::new(&c.cwd).is_absolute())
            {
                return Err(redacted_error("invalid session locator"));
            }
        }
        self.insert(c);
        Ok(true)
    }
}
pub(crate) enum RetainedItem {
    Exit(Box<ExitedAgentRecord>, u64, Option<Reconciliation>),
    Locator(SessionLocator),
}
impl DurableSignalOutbox {
    pub(super) fn preserve_review_facts(&mut self, id: &str) -> io::Result<()> {
        let journal = &self.exited.sidecars.session_journal;
        if !journal.has_review(id) {
            return Ok(());
        }
        let Some(execution) = journal.execution(id) else {
            return Ok(());
        };
        let key = (
            id.to_owned(),
            Some(execution.key.generation),
            Some(execution.key.incarnation),
        );
        if let Some(record) = self.exited.records.get(&key) {
            if record.live_session_facts.session_id.is_some() {
                self.write_exact_locator(Some(record.clone()), execution.clone())?;
            }
        }
        Ok(())
    }

    pub(super) fn write_exact_locator(
        &mut self,
        record: Option<ExitedAgentRecord>,
        execution: SessionExecution,
    ) -> io::Result<()> {
        let rank = (
            execution.key.generation,
            record.as_ref().and_then(|r| r.ordinal).unwrap_or(0),
        );
        let revision = record
            .as_ref()
            .and_then(|r| r.signal_id)
            .unwrap_or(execution.key.incarnation);
        if let Some(old) = self.exited.sidecars.sessions.get(&execution.key.agent_id) {
            if old.archived_checkout.is_some() && old.generation >= rank.0 {
                return Ok(());
            }
            if (old.generation, old.ordinal) > rank {
                return Err(redacted_error("newer session locator already exists"));
            }
            if (old.generation, old.ordinal) == rank && old.execution.is_some() {
                return if old.execution.as_ref() == Some(&execution) {
                    Ok(())
                } else {
                    Err(redacted_error("conflicting exact session locator"))
                };
            }
        }
        self.write_sidecar(Sidecar::Session(SessionLocator {
            agent_id: execution.key.agent_id.clone(),
            revision,
            generation: rank.0,
            ordinal: rank.1,
            git: execution.repo.is_some(),
            cwd: record.as_ref().and_then(|r| r.worktree.clone()),
            session_id: record
                .as_ref()
                .and_then(|r| r.live_session_facts.session_id.clone()),
            rollout: record.and_then(|r| r.live_session_facts.codex_rollout),
            execution: Some(execution),
            archived_checkout: None,
        }))
    }

    pub(super) fn preserve_deleted_session(&mut self, r: &ExitedAgentRecord) -> io::Result<()> {
        if r.phase != ExitedAgentPhase::Deleted {
            return Ok(());
        }
        if r.review_reservation && r.live_session_facts.session_id.is_none() {
            return Ok(());
        }
        // A cleanup can belong to a later reservation that never recorded
        // a cwd. Its exit rank must not displace the actual session locator.
        if let Some(execution) = self.exited.sidecars.session_journal.execution(&r.agent_id) {
            if (
                Some(execution.key.generation),
                Some(execution.key.incarnation),
            ) != (r.execution_generation, r.spawn_incarnation_id)
                && self
                    .exited
                    .sidecars
                    .sessions
                    .get(&r.agent_id)
                    .is_some_and(|l| l.execution.as_ref() == Some(execution))
            {
                return Ok(());
            }
        }
        // An older kept exit can be reconciled after this row is gone, even
        // if its ACK/service cleanup and the first locator write are still pending.
        let older_retained = self
            .exited
            .by_agent
            .get(&r.agent_id)
            .into_iter()
            .flatten()
            .filter_map(|key| self.exited.records.get(key))
            .any(|older| {
                older.keep_worktree && older.worktree.is_some() && exit_rank(older) < exit_rank(r)
            });
        if older_retained || self.exited.sidecars.sessions.contains_key(&r.agent_id) {
            self.preserve_session(r)?;
        }
        Ok(())
    }
    fn preserve_session(&mut self, r: &ExitedAgentRecord) -> io::Result<()> {
        if r.review_reservation && r.live_session_facts.session_id.is_none() {
            return Ok(());
        }
        let rank = exit_rank(r);
        if !self
            .exited
            .sidecars
            .sessions
            .get(&r.agent_id)
            .is_some_and(|l| {
                (l.generation, l.ordinal) >= rank
                    || (l.archived_checkout.is_some() && l.generation >= rank.0)
            })
            && !self
                .exited
                .by_agent
                .get(&r.agent_id)
                .into_iter()
                .flatten()
                .filter_map(|key| self.exited.records.get(key))
                .any(|other| exit_rank(other) > rank)
        {
            self.write_sidecar(Sidecar::Session(SessionLocator {
                agent_id: r.agent_id.clone(),
                revision: r.signal_id.unwrap(),
                generation: rank.0,
                ordinal: rank.1,
                git: r.bare_repo.is_some(),
                cwd: r.worktree.clone(),
                rollout: r.live_session_facts.codex_rollout.clone(),
                session_id: r.live_session_facts.session_id.clone(),
                execution: self
                    .exited
                    .sidecars
                    .session_journal
                    .execution(&r.agent_id)
                    .filter(|e| {
                        Some(e.key.generation) == r.execution_generation
                            && Some(e.key.incarnation) == r.spawn_incarnation_id
                    })
                    .cloned(),
                archived_checkout: None,
            }))?;
        }
        Ok(())
    }
    fn write_sidecar(&mut self, c: Sidecar) -> io::Result<()> {
        write_atomic(&self.dir, &c.name(), &serde_json::to_vec(&c)?, true)?;
        sync_dir(&self.dir)?;
        self.exited.sidecars.insert(c);
        Ok(())
    }
    pub(super) fn retire_session_locator(&mut self, agent: &str, expected: Uuid) -> io::Result<()> {
        if let Some(l) = self
            .exited
            .sidecars
            .sessions
            .get(agent)
            .filter(|l| l.revision == expected)
            .cloned()
        {
            self.unlink_sidecar(Sidecar::Session(l))?;
        }
        Ok(())
    }

    fn unlink_sidecar(&mut self, c: Sidecar) -> io::Result<()> {
        match unlink_name(&self.dir, c.name()) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        sync_dir(&self.dir)?;
        match c {
            Sidecar::Session(l) => {
                self.exited.sidecars.sessions.remove(&l.agent_id);
            }
            Sidecar::Cleanup(r) => {
                self.exited.sidecars.cleanups.remove(&revision(&r.entry));
            }
        }
        Ok(())
    }
    pub(super) fn forget_cleanup(&mut self, id: Option<Uuid>) -> io::Result<()> {
        if let Some(c) = id
            .and_then(|id| self.exited.sidecars.cleanups.get(&id))
            .cloned()
        {
            self.unlink_sidecar(Sidecar::Cleanup(c))?
        }
        Ok(())
    }
    pub(super) fn repair_cleanup_sidecars(&mut self) -> io::Result<()> {
        let stale = self
            .exited
            .sidecars
            .cleanups
            .iter()
            .filter_map(|(id, r)| self.retained_record(&r.entry).is_none().then_some(*id))
            .collect::<Vec<_>>();
        for id in stale {
            self.forget_cleanup(Some(id))?
        }
        Ok(())
    }
    fn latest_retained_ordinal(&self, id: &str) -> u64 {
        self.exited
            .by_agent
            .get(id)
            .into_iter()
            .flatten()
            .filter_map(|key| self.exited.records.get(key)?.ordinal)
            .max()
            .unwrap_or(0)
    }
    fn retained_record(&self, entry: &RetainedEntry) -> Option<&ExitedAgentRecord> {
        let RetainedEntry::Workspace {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            revision,
            ordinal,
            ..
        } = entry
        else {
            return None;
        };
        self.exited
            .records
            .get(&(
                agent_id.clone(),
                *execution_generation,
                *spawn_incarnation_id,
            ))
            .filter(|r| {
                eligible(r) && r.signal_id == Some(*revision) && r.ordinal == Some(*ordinal)
            })
    }
}
impl DurableSignalStore {
    pub(crate) async fn retained_page(
        &self,
        cursor: Option<String>,
        size: usize,
    ) -> io::Result<(Vec<RetainedItem>, Option<String>)> {
        self.writer
            .run(move |o| {
                use std::ops::Bound::{Excluded, Unbounded};
                let after = cursor.unwrap_or_default();
                let mut page = BTreeMap::new();
                if !after.starts_with("w:") {
                    let from = after.strip_prefix("s:").unwrap_or("");
                    for (id, l) in o
                        .exited
                        .sidecars
                        .sessions
                        .range::<str, _>((Excluded(from), Unbounded))
                        .take(size + 1)
                    {
                        page.insert(format!("s:{id}"), RetainedItem::Locator(l.clone()));
                    }
                }
                for (k, key) in o
                    .exited
                    .retained
                    .range((Excluded(after), Unbounded))
                    .filter(|(_, key)| {
                        let record = &o.exited.records[*key];
                        // An admitted retirement owns its replay address
                        // even after the physical proof has been consumed.
                        o.exited
                            .sidecars
                            .cleanups
                            .contains_key(&record.signal_id.unwrap())
                            || !record.review_reservation
                            || o.exited.sidecars.session_journal.owns_review(record)
                    })
                    .take(size + 1 - page.len())
                {
                    let r = &o.exited.records[key];
                    page.insert(
                        k.clone(),
                        RetainedItem::Exit(
                            Box::new(r.clone()),
                            o.latest_retained_ordinal(&r.agent_id),
                            o.exited
                                .sidecars
                                .cleanups
                                .get(&r.signal_id.unwrap())
                                .cloned(),
                        ),
                    );
                }
                let next = if page.len() > size {
                    page.pop_last();
                    page.last_key_value().map(|(k, _)| k.clone())
                } else {
                    None
                };
                (page.into_values().collect(), next)
            })
            .await
            .map_err(|_| redacted_error("retained inventory failed"))
    }
    pub(crate) async fn retained_record(
        &self,
        e: RetainedEntry,
    ) -> io::Result<Option<ExitedAgentRecord>> {
        self.writer
            .run(move |o| o.retained_record(&e).cloned())
            .await
            .map_err(|_| redacted_error("retained lookup failed"))
    }
    pub(crate) async fn retirement_started(&self, entry: RetainedEntry) -> io::Result<bool> {
        self.writer
            .run(move |o| o.exited.sidecars.cleanups.contains_key(&revision(&entry)))
            .await
            .map_err(|_| redacted_error("retirement lookup failed"))
    }

    pub(crate) async fn advance_retirement(
        &self,
        entry: RetainedEntry,
        scope: RetainedScope,
        done: usize,
    ) -> io::Result<usize> {
        self.writer
            .run(move |o| {
                if o.retained_record(&entry).is_none() {
                    return Err(redacted_error("retained execution changed"));
                }
                let RetainedEntry::Workspace { owner_ordinal, .. } = &entry else {
                    return Err(redacted_error("invalid retained execution"));
                };
                let prior = o.exited.sidecars.cleanups.get(&revision(&entry));
                // A new execution can reuse an existing agent directory in place.
                // Its terminal record fences delayed cleanup even if its inode matches.
                if o.latest_retained_ordinal(entry.agent_id()) > *owner_ordinal {
                    if prior.is_none() {
                        return Err(redacted_error("newer execution after retained inventory"));
                    }
                    let settled = if scope == RetainedScope::Agent { 3 } else { 1 };
                    o.write_sidecar(Sidecar::Cleanup(Reconciliation {
                        entry,
                        scope,
                        done: settled,
                    }))?;
                    return Ok(settled);
                }
                if let Some(p) = prior {
                    if p.entry != entry
                        || (p.scope != scope
                            && !(p.scope == RetainedScope::Workspace
                                && scope == RetainedScope::Agent))
                    {
                        return Err(redacted_error("retained obligation changed"));
                    }
                    if p.scope != scope {
                        let done = p.done;
                        o.write_sidecar(Sidecar::Cleanup(Reconciliation { entry, scope, done }))?;
                        return Ok(done);
                    }
                    if p.done >= done {
                        return Ok(p.done);
                    }
                }
                o.write_sidecar(Sidecar::Cleanup(Reconciliation { entry, scope, done }))?;
                Ok(done)
            })
            .await
            .map_err(|_| redacted_error("retirement progress failed"))?
    }
    pub(crate) async fn finish_retirement(
        &self,
        e: RetainedEntry,
        scope: RetainedScope,
    ) -> io::Result<()> {
        self.writer
            .run(move |o| {
                let Some(r) = o.retained_record(&e).cloned() else {
                    return Ok(());
                };
                let progress = o
                    .exited
                    .sidecars
                    .cleanups
                    .get(&revision(&e))
                    .filter(|p| p.entry == e && p.scope == scope);
                if !progress
                    .is_some_and(|p| p.done == if scope == RetainedScope::Agent { 3 } else { 1 })
                {
                    return Err(redacted_error("retained cleanup incomplete"));
                }
                if scope == RetainedScope::Workspace {
                    o.preserve_session(&r)?;
                }
                o.delete_exited_agent(&r)
            })
            .await
            .map_err(|_| redacted_error("retained retirement failed"))?
    }
    pub(crate) async fn persist_exact_session_locator(
        &self,
        record: Option<ExitedAgentRecord>,
        execution: SessionExecution,
    ) -> io::Result<()> {
        self.writer
            .run(move |o| o.write_exact_locator(record, execution))
            .await
            .map_err(|_| redacted_error("exact session locator persistence failed"))?
    }

    pub(crate) async fn session_locator(&self, id: String) -> io::Result<Option<SessionLocator>> {
        self.writer
            .run(move |o| o.exited.sidecars.sessions.get(&id).cloned())
            .await
            .map_err(|_| redacted_error("session locator lookup failed"))
    }

    pub(crate) async fn persist_checkout_removal_locator(
        &self,
        locator: SessionLocator,
    ) -> io::Result<()> {
        self.writer
            .run(move |outbox| {
                let sidecar = Sidecar::Session(locator.clone());
                let name = sidecar.name();
                outbox.write_sidecar(sidecar)?;
                let (bytes, _) = read_regular_file(&outbox.dir, &name, MAX_EXITED_AGENT_BYTES)?;
                match serde_json::from_slice::<Sidecar>(&bytes)? {
                    Sidecar::Session(readback) if readback == locator => Ok(()),
                    _ => Err(redacted_error("checkout session locator readback failed")),
                }
            })
            .await
            .map_err(|_| redacted_error("checkout session locator persistence failed"))?
    }
    pub(crate) async fn retire_locator(&self, id: String, expected: Uuid) -> io::Result<()> {
        self.writer
            .run(move |o| o.retire_session_locator(&id, expected))
            .await
            .map_err(|_| redacted_error("session locator retirement failed"))?
    }
}
