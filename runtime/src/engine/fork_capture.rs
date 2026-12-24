//! Immutable Claude fork inputs retained independently of a failed incarnation.
use super::*;
use crate::safe_remove::PinnedRoot;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

const MAX_TRANSCRIPT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_CAPTURE_BYTES: u64 = 2 * MAX_TRANSCRIPT_BYTES + 8192;
const MAX_CAPTURES: usize = 128;
const MAX_AGE_SECS: i64 = 24 * 60 * 60;

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForkCapture {
    version: u8,
    capture_id: uuid::Uuid,
    destination: String,
    source_agent: String,
    source_session: String,
    adapter: String,
    repo_url: String,
    created_at: i64,
    pub snapshot: String,
    pub commit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store: Option<repo::StoreOwnerMarker>,
}

fn invalid() -> RuntimeError {
    RuntimeError::Other("fork capture missing, expired or mismatched".into())
}

pub(super) fn busy() -> RuntimeError {
    crate::types::WorktreeCliError::Transport {
        message: "fork source Git store is busy".into(),
        transient: true,
    }
    .into()
}

impl ForkCapture {
    fn bucket(&self) -> Result<String> {
        match &self.store {
            Some(store) => Ok(store.bucket.clone()),
            None => repo::repo_dir_name(&self.repo_url).ok_or_else(invalid),
        }
    }

    fn expired(&self, now: i64) -> bool {
        now.saturating_sub(self.created_at) >= MAX_AGE_SECS
    }

    fn matches_source(&self, source: &ForkSource, destination: &AgentId) -> bool {
        source.capture_id == Some(self.capture_id)
            && destination.0 == self.destination
            && source.agent_id.0 == self.source_agent
            && source.session_id == self.source_session
            && self.adapter == "claude"
    }

    fn matches_store(&self, resolved: &repo::ResolvedRepo) -> Result<()> {
        let marker = resolved.marker();
        let same = match &self.store {
            Some(store) => store == marker,
            None => marker.legacy && self.bucket()? == marker.bucket,
        };
        if !same || !resolved.matches_endpoint(&self.repo_url)? {
            return Err(invalid());
        }
        Ok(())
    }
}

struct Store {
    root: PinnedRoot,
    repos: PinnedRoot,
    lock: std::fs::File,
}

impl Drop for Store {
    fn drop(&mut self) {
        // A forked child can still hold this file description before exec.
        let _ = FileExt::unlock(&self.lock);
    }
}

impl Store {
    fn open(repos: PinnedRoot) -> Result<Self> {
        let root = repos.child(Path::new("fork-captures"), true)?;
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(root.descriptor_path().join(".lock"))?;
        let meta = lock.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(invalid());
        }
        lock.try_lock_exclusive()?;
        let store = Self { root, repos, lock };
        store.root.child(Path::new("entries"), true)?;
        Ok(store)
    }

    fn filename(id: uuid::Uuid) -> std::path::PathBuf {
        format!("entries/{id}.json").into()
    }

    fn reference(id: uuid::Uuid) -> String {
        format!("refs/unc/fork-captures/{id}")
    }

    fn read_record(&self, id: uuid::Uuid) -> Result<(ForkCapture, [u8; 32])> {
        let mut bytes = Vec::new();
        self.root
            .open_regular(&Self::filename(id))?
            .take(MAX_CAPTURE_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_CAPTURE_BYTES {
            return Err(invalid());
        }
        let capture: ForkCapture = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        if !matches!((capture.version, &capture.store), (1, None) | (2, Some(_)))
            || capture.capture_id != id
            || capture.adapter != "claude"
            || capture.snapshot.len() as u64 > MAX_TRANSCRIPT_BYTES
        {
            return Err(invalid());
        }
        Ok((capture, Sha256::digest(&bytes).into()))
    }

    fn read(&self, id: uuid::Uuid) -> Result<ForkCapture> {
        self.read_record(id).map(|(capture, _)| capture)
    }

    fn entries(&self) -> Result<PinnedRoot> {
        Ok(self.root.child(Path::new("entries"), false)?)
    }

    fn publish(&self, capture: &ForkCapture) -> Result<()> {
        let bytes = serde_json::to_vec(capture).map_err(|_| invalid())?;
        if bytes.len() as u64 > MAX_CAPTURE_BYTES {
            return Err(RuntimeError::Other(
                "encoded fork capture exceeds its limit".into(),
            ));
        }
        self.root
            .write_regular_atomic(&Self::filename(capture.capture_id), &bytes)?;
        // A legacy lift keeps its original age, including for the mtime scan.
        if let Ok(seconds) = u64::try_from(capture.created_at) {
            if let Some(timestamp) =
                std::time::UNIX_EPOCH.checked_add(std::time::Duration::from_secs(seconds))
            {
                let file = self
                    .root
                    .open_regular(&Self::filename(capture.capture_id))?;
                file.set_modified(timestamp)?;
                file.sync_all()?;
            }
        }
        std::fs::File::open(self.entries()?.descriptor_path())?.sync_all()?;
        std::fs::File::open(self.root.descriptor_path())?.sync_all()?;
        std::fs::File::open(self.repos.descriptor_path())?.sync_all()?;
        Ok(())
    }

    fn ids(&self, age_hint: Option<i64>) -> Result<Vec<uuid::Uuid>> {
        let mut found = Vec::new();
        for entry in std::fs::read_dir(self.entries()?.descriptor_path())? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if let Some(now) = age_hint {
                if let Some(temp) = name
                    .strip_prefix(".unc-")
                    .and_then(|s| s.strip_suffix(".tmp"))
                    .and_then(|s| uuid::Uuid::parse_str(s).ok())
                {
                    let relative = Path::new("entries").join(format!(".unc-{temp}.tmp"));
                    let result = (|| -> Result<()> {
                        if now
                            .saturating_sub(self.root.open_regular(&relative)?.metadata()?.mtime())
                            >= MAX_AGE_SECS
                        {
                            self.root.remove_regular(&relative)?;
                        }
                        Ok(())
                    })();
                    if let Err(error) = result {
                        tracing::warn!(capture_id = %temp, %error, "fork capture staging cleanup blocked");
                    }
                    continue;
                }
            }
            let Some(id) = name
                .strip_suffix(".json")
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
            else {
                continue;
            };
            // Count all named records, including corrupt files or inaccessible
            // stores. No age or health failure frees a publication slot.
            if age_hint.is_none_or(|now| {
                self.root
                    .open_regular(&Self::filename(id))
                    .and_then(|f| f.metadata())
                    .map_or(true, |meta| {
                        now.saturating_sub(meta.mtime()) >= MAX_AGE_SECS
                    })
            }) {
                found.push(id);
            }
        }
        Ok(found)
    }

    fn require_capacity(&self) -> Result<()> {
        if self.ids(None)?.len() >= MAX_CAPTURES {
            return Err(RuntimeError::Other("fork capture capacity exceeded".into()));
        }
        Ok(())
    }

    fn validate_and_lift(
        &self,
        mut capture: ForkCapture,
        resolved: &repo::ResolvedRepo,
        source: &ForkSource,
        destination: &AgentId,
    ) -> Result<ForkCapture> {
        if !capture.matches_source(source, destination)
            || capture.expired(chrono::Utc::now().timestamp())
        {
            return Err(invalid());
        }
        capture.matches_store(resolved)?;
        verify_published(resolved, capture.capture_id, &capture.commit)?;
        if capture.version == 1 {
            capture.version = 2;
            capture.repo_url = repo::effective_git_endpoint(&capture.repo_url)?;
            capture.store = Some(resolved.marker().clone());
            self.publish(&capture)?;
        }
        Ok(capture)
    }

    fn remove(&self, capture: &ForkCapture, resolved: &repo::ResolvedRepo) -> Result<()> {
        capture.matches_store(resolved)?;
        let repository = git2::Repository::open_bare(resolved.bare().descriptor_path())?;
        let name = Self::reference(capture.capture_id);
        let commit = git2::Oid::from_str(&capture.commit).map_err(|_| invalid())?;
        let mut transaction = repository.transaction()?;
        transaction.lock_ref(&name)?;
        match repository.find_reference(&name) {
            Ok(reference) if reference.target() == Some(commit) => {
                repository.find_commit(commit)?;
                transaction.remove(&name)?;
                transaction.commit()?;
            }
            Err(error) if error.code() == git2::ErrorCode::NotFound && capture.version == 2 => {
                // A proven modern record may survive a successful ref deletion.
                drop(transaction);
            }
            Ok(_) => return Err(invalid()),
            Err(error) => return Err(error.into()),
        }
        sync_ref_namespace(resolved.bare(), &name, false)?;
        self.root
            .remove_regular(&Self::filename(capture.capture_id))?;
        std::fs::File::open(self.entries()?.descriptor_path())?.sync_all()?;
        Ok(())
    }
}

fn sync_ref_namespace(bare: &PinnedRoot, reference: &str, created: bool) -> Result<()> {
    if created {
        bare.open_regular(Path::new(reference))?.sync_all()?;
    } else {
        match bare.open_regular(Path::new("packed-refs")) {
            Ok(file) => file.sync_all()?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    for directory in ["refs/unc/fork-captures", "refs/unc", "refs"] {
        match bare.child(Path::new(directory), false) {
            Ok(parent) => std::fs::File::open(parent.descriptor_path())?.sync_all()?,
            Err(error) if !created && error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    std::fs::File::open(bare.descriptor_path())?.sync_all()?;
    Ok(())
}

pub(super) fn verify_published(
    resolved: &repo::ResolvedRepo,
    id: uuid::Uuid,
    expected_commit: &str,
) -> Result<()> {
    let repository = git2::Repository::open_bare(resolved.bare().descriptor_path())?;
    let commit = git2::Oid::from_str(expected_commit).map_err(|_| invalid())?;
    if repository.find_reference(&Store::reference(id))?.target() != Some(commit) {
        return Err(invalid());
    }
    repository.find_commit(commit)?;
    Ok(())
}

pub(super) fn source_commit(
    stores: &repo::RepoStore,
    resolved: &repo::ResolvedRepo,
    cwd: &Path,
    agent: &AgentId,
    branch: &str,
) -> Result<git2::Oid> {
    if cwd != resolved.layout().worktree_path(&agent.0)? {
        return Err(invalid());
    }
    let working = stores.open_workspace(resolved, cwd)?;
    let checkout = git2::Repository::open(working.descriptor_path())?;
    let head = checkout.head()?;
    let reference = format!("refs/heads/{branch}");
    if head.name()? != reference {
        return Err(invalid());
    }
    let repository = git2::Repository::open_bare(resolved.bare().descriptor_path())?;
    let commit = repository.refname_to_id(&reference)?;
    if head.target() != Some(commit) {
        return Err(invalid());
    }
    repository.find_commit(commit)?;
    Ok(commit)
}

pub(super) fn read_transcript(cwd: &Path, session: &str) -> Result<String> {
    let source_path = crate::adapter::claude_jsonl::jsonl_path_for(cwd, session);
    let mut snapshot = String::new();
    std::fs::File::open(&source_path)?
        .take(MAX_TRANSCRIPT_BYTES + 1)
        .read_to_string(&mut snapshot)?;
    if snapshot.len() as u64 > MAX_TRANSCRIPT_BYTES {
        return Err(RuntimeError::Other(
            "fork transcript exceeds capture limit".into(),
        ));
    }
    Ok(snapshot)
}

impl RuntimeEngine {
    pub(super) async fn prepare_fork_capture(
        &self,
        source: &ForkSource,
        destination: &AgentId,
        adapter: &str,
        git: Option<&GitConfig>,
        source_read: super::agent_removal::SessionUseGuard,
    ) -> Result<ForkCapture> {
        if adapter != "claude" {
            return Err(RuntimeError::Other(
                "fork capture reuse requires Claude".into(),
            ));
        }
        let id = source.capture_id.ok_or_else(invalid)?;
        let git = git.ok_or_else(invalid)?;
        if !matches!(&git.worktree, WorktreeKind::Branch { .. }) {
            return Err(invalid());
        }
        let binding = repo_binding_for_command(&git.repo_url, &git.verified_owner)?;
        let stores = self.repo_store()?.clone();
        let layout = stores.provisional(&binding)?;
        let source = source.clone();
        let destination = destination.clone();
        self.check_conversation_source(&source.agent_id, adapter, &source.session_id)
            .await?;
        let live = if source.reuse_capture {
            None
        } else {
            // Ordered with later input and before stopping a self-fork source.
            let agents = self.agents.read().await;
            let handle = agents.get(&source.agent_id).ok_or_else(invalid)?;
            let record = handle.status_rx.borrow();
            if record.adapter != adapter
                || !handle.repo_binding.as_ref().is_some_and(|source| {
                    source.endpoint_key() == binding.endpoint_key()
                        && source.owner() == binding.owner()
                })
            {
                return Err(invalid());
            }
            Some((
                handle.worktree_path.clone().ok_or_else(invalid)?,
                record.worktree_name.clone().ok_or_else(invalid)?,
                handle.repo_root.clone().ok_or_else(invalid)?,
            ))
        };

        if live.is_some() {
            // Never take a second store lock under the capture-directory flock.
            if let Err(error) = sweep(
                &stores,
                &self.repo_locks,
                chrono::Utc::now().timestamp(),
                Some(id),
            )
            .await
            {
                tracing::warn!(%error, "fork capture could not enumerate expiry candidates");
            }
        }
        let guard = self
            .repo_locks
            .try_acquire_bucket(layout.bucket())
            .await
            .ok_or_else(busy)?;
        blocking_phase(move || {
            let _guard = guard;
            let _source_read = source_read;
            let resolved = stores.lookup(&binding)?.ok_or_else(invalid)?;
            if resolved.layout() != &layout {
                return Err(invalid());
            }
            let store = Store::open(stores.root().clone())?;
            match store.read(id) {
                Ok(existing) => {
                    return store.validate_and_lift(existing, &resolved, &source, &destination);
                }
                Err(RuntimeError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            let (source_cwd, branch, source_bare) = live.ok_or_else(invalid)?;
            if source_bare != resolved.layout().bare_path() {
                return Err(invalid());
            }
            store.require_capacity()?;
            let commit = source_commit(&stores, &resolved, &source_cwd, &source.agent_id, &branch)?;
            let snapshot = read_transcript(&source_cwd, &source.session_id)?;
            let capture = ForkCapture {
                version: 2,
                capture_id: id,
                destination: destination.0,
                source_agent: source.agent_id.0,
                source_session: source.session_id,
                adapter: "claude".into(),
                repo_url: binding.endpoint().into(),
                created_at: chrono::Utc::now().timestamp(),
                snapshot,
                commit: commit.to_string(),
                store: Some(resolved.marker().clone()),
            };
            let repository = git2::Repository::open_bare(resolved.bare().descriptor_path())?;
            let reference = Store::reference(id);
            match repository.find_reference(&reference) {
                Err(error) if error.code() == git2::ErrorCode::NotFound => {}
                Ok(_) => return Err(invalid()),
                Err(error) => return Err(error.into()),
            }
            // Publish the exact record before creating its GC pin. A restart
            // after this write sees an unusable input, not an unexplained ref.
            store.publish(&capture)?;
            repository.reference(&reference, commit, false, "retain immutable fork input")?;
            sync_ref_namespace(resolved.bare(), &reference, true)?;
            Ok(capture)
        })
        .await
    }

    pub(super) async fn finish_fork_capture(&self, source: &ForkSource, destination: &AgentId) {
        let Some(id) = source.capture_id else { return };
        let result = async {
            let stores = self.repo_store()?.clone();
            let repos = stores.root().clone();
            let Some((bucket, digest)) = blocking_phase(move || {
                let store = Store::open(repos)?;
                match store.read_record(id) {
                    Ok((capture, digest)) => Ok(Some((capture.bucket()?, digest))),
                    Err(RuntimeError::Io(error))
                        if error.kind() == std::io::ErrorKind::NotFound =>
                    {
                        Ok(None)
                    }
                    Err(error) => Err(error),
                }
            })
            .await?
            else {
                return Ok(());
            };
            let guard = self.repo_locks.acquire_normalized(&bucket).await;
            let source = source.clone();
            let destination = destination.clone();
            blocking_phase(move || {
                let _guard = guard;
                let resolved = stores.lookup_bucket(&bucket)?.ok_or_else(invalid)?;
                let store = Store::open(stores.root().clone())?;
                let (capture, latest) = store.read_record(id)?;
                if latest != digest || !capture.matches_source(&source, &destination) {
                    return Err(invalid());
                }
                store.remove(&capture, &resolved)
            })
            .await
        }
        .await;
        if let Err(error) = result {
            tracing::warn!(capture_id = %id, %error, "fork capture cleanup deferred to age sweep");
        }
    }

    pub(crate) async fn sweep_fork_captures(&self) {
        let Ok(stores) = self.repo_store() else {
            return;
        };
        if let Err(error) = sweep(
            stores,
            &self.repo_locks,
            chrono::Utc::now().timestamp(),
            None,
        )
        .await
        {
            tracing::warn!(%error, "fork capture age sweep could not enumerate candidates");
        }
    }
}

async fn sweep(
    stores: &repo::RepoStore,
    locks: &RepoLockMap,
    now: i64,
    preserve: Option<uuid::Uuid>,
) -> Result<()> {
    let repos = stores.root().clone();
    let ids = blocking_phase(move || Store::open(repos)?.ids(Some(now))).await?;
    for id in ids {
        if preserve == Some(id) {
            continue;
        }
        let result = async {
            let repos = stores.root().clone();
            let Some((bucket, digest)) = blocking_phase(move || {
                let store = Store::open(repos)?;
                let (capture, digest) = store.read_record(id)?;
                if !capture.expired(now) {
                    return Ok(None);
                }
                Ok(Some((capture.bucket()?, digest)))
            })
            .await?
            else {
                return Ok(());
            };

            // A long push on one repository must not pin the sweep for all others.
            let guard = locks
                .try_acquire_bucket(&bucket)
                .await
                .ok_or_else(|| RuntimeError::Other(format!("Git store {bucket} is busy")))?;
            let stores = stores.clone();
            blocking_phase(move || {
                let _guard = guard;
                let resolved = stores.lookup_bucket(&bucket)?.ok_or_else(invalid)?;
                let store = Store::open(stores.root().clone())?;
                let (capture, latest) = store.read_record(id)?;
                if latest != digest || !capture.expired(now) {
                    return Err(invalid());
                }
                store.remove(&capture, &resolved)
            })
            .await
        }
        .await;
        if let Err(error) = result {
            tracing::warn!(capture_id = %id, %error, "expired fork capture retained: verify store ownership and exact retained ref");
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn fork_capture_store_drop_unlocks_with_an_inherited_descriptor() {
        let root = tempfile::tempdir().unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        let store = Store::open(pinned.clone()).unwrap();
        // A duplicate shares the flock just like a child descriptor before exec.
        let inherited = store.lock.try_clone().unwrap();
        drop(store);

        let _reopened = Store::open(pinned).expect("dropping the owner releases the flock");
        drop(inherited);
    }

    #[test]
    fn fork_capture_store_refuses_a_second_live_owner() {
        let root = tempfile::tempdir().unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        let first = Store::open(pinned.clone()).unwrap();
        assert!(matches!(
            Store::open(pinned),
            Err(RuntimeError::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock
        ));
        drop(first);
    }

    pub(crate) fn fixture_store(
        stores: &repo::RepoStore,
        binding: &repo::RepoBinding,
    ) -> (repo::ResolvedRepo, git2::Oid) {
        let layout = stores.provisional(binding).unwrap();
        let resolved = stores
            .initialize(&layout, binding, |staged| {
                let repository = git2::Repository::init_bare(staged.descriptor_path()).unwrap();
                repository.remote("origin", binding.endpoint()).unwrap();
                let tree = repository.treebuilder(None).unwrap().write().unwrap();
                let author = git2::Signature::now("test", "test@example.com").unwrap();
                repository
                    .commit(
                        Some("HEAD"),
                        &author,
                        &author,
                        "seed",
                        &repository.find_tree(tree).unwrap(),
                        &[],
                    )
                    .unwrap();
                Ok(())
            })
            .unwrap();
        let repository = git2::Repository::open_bare(resolved.bare().descriptor_path()).unwrap();
        let commit = repository.head().unwrap().target().unwrap();
        (resolved, commit)
    }

    fn fixture_capture(
        store: &Store,
        resolved: &repo::ResolvedRepo,
        commit: git2::Oid,
        expired: bool,
    ) -> ForkCapture {
        let capture = ForkCapture {
            version: 2,
            capture_id: uuid::Uuid::new_v4(),
            destination: "dest".into(),
            source_agent: "source".into(),
            source_session: "session".into(),
            adapter: "claude".into(),
            repo_url: resolved.marker().origin_url.clone(),
            created_at: chrono::Utc::now().timestamp() - if expired { MAX_AGE_SECS } else { 0 },
            snapshot: "{}\n".into(),
            commit: commit.to_string(),
            store: Some(resolved.marker().clone()),
        };
        store.publish(&capture).unwrap();
        git2::Repository::open_bare(resolved.bare().descriptor_path())
            .unwrap()
            .reference(&Store::reference(capture.capture_id), commit, false, "test")
            .unwrap();
        capture
    }

    pub(crate) fn seed_expired_capture(
        stores: &repo::RepoStore,
        resolved: &repo::ResolvedRepo,
        commit: git2::Oid,
    ) -> uuid::Uuid {
        let store = Store::open(stores.root().clone()).unwrap();
        fixture_capture(&store, resolved, commit, true).capture_id
    }

    #[tokio::test]
    async fn fork_capture_sweep_isolates_blocked_store_and_replays_absent_ref() {
        let root = tempfile::tempdir().unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        let stores = repo::RepoStore::open(pinned.clone()).unwrap();
        let first = repo::RepoBinding::local(Path::new("/test/first")).unwrap();
        let second = repo::RepoBinding::local(Path::new("/test/second")).unwrap();
        let (blocked, a_commit) = fixture_store(&stores, &first);
        let (healthy, b_commit) = fixture_store(&stores, &second);
        let store = Store::open(pinned.clone()).unwrap();
        let blocked_capture = fixture_capture(&store, &blocked, a_commit, true);
        let live_capture = fixture_capture(&store, &healthy, b_commit, false);
        let finished_ref = fixture_capture(&store, &healthy, b_commit, true);
        let healthy_repository =
            git2::Repository::open_bare(healthy.bare().descriptor_path()).unwrap();
        healthy_repository
            .find_reference(&Store::reference(finished_ref.capture_id))
            .unwrap()
            .delete()
            .unwrap();
        fs::File::open(
            store
                .root
                .descriptor_path()
                .join(Store::filename(blocked_capture.capture_id)),
        )
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH)
        .unwrap();
        fs::File::open(
            store
                .root
                .descriptor_path()
                .join(Store::filename(finished_ref.capture_id)),
        )
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH)
        .unwrap();
        drop(store);

        // A store without a record keeps its refs and does not prevent
        // independent cleanup in another store after restart.
        std::fs::remove_file(
            pinned
                .path()
                .join(".unc-repo-stores/owners")
                .join(format!("{}.json", blocked.bucket())),
        )
        .unwrap();
        let restarted = repo::RepoStore::open(pinned.clone()).unwrap();
        sweep(
            &restarted,
            &RepoLockMap::new(),
            chrono::Utc::now().timestamp(),
            None,
        )
        .await
        .unwrap();
        let store = Store::open(pinned).unwrap();
        assert!(store.read(blocked_capture.capture_id).is_ok());
        verify_published(
            &blocked,
            blocked_capture.capture_id,
            &blocked_capture.commit,
        )
        .unwrap();
        assert!(store.read(finished_ref.capture_id).is_err());
        verify_published(&healthy, live_capture.capture_id, &live_capture.commit).unwrap();
        assert!(live_capture.matches_store(&blocked).is_err());
    }

    #[test]
    fn fork_capture_ref_mutation_is_refused_and_records_count_towards_capacity() {
        let root = tempfile::tempdir().unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        let stores = repo::RepoStore::open(pinned.clone()).unwrap();
        let binding = repo::RepoBinding::local(Path::new("/test/one")).unwrap();
        let (resolved, commit) = fixture_store(&stores, &binding);
        let store = Store::open(pinned).unwrap();
        let changed = fixture_capture(&store, &resolved, commit, true);
        let repository = git2::Repository::open_bare(resolved.bare().descriptor_path()).unwrap();
        let parent = repository.find_commit(commit).unwrap();
        let author = git2::Signature::now("test", "test@example.com").unwrap();
        let changed_commit = repository
            .commit(
                None,
                &author,
                &author,
                "new",
                &parent.tree().unwrap(),
                &[&parent],
            )
            .unwrap();
        repository
            .reference(
                &Store::reference(changed.capture_id),
                changed_commit,
                true,
                "moved",
            )
            .unwrap();
        assert!(store.remove(&changed, &resolved).is_err());
        assert_eq!(
            repository
                .refname_to_id(&Store::reference(changed.capture_id))
                .unwrap(),
            changed_commit
        );
        assert!(store.read(changed.capture_id).is_ok());

        for _ in 1..MAX_CAPTURES {
            // Invalid records must not grant an additional slot either.
            store
                .root
                .write_regular_atomic(&Store::filename(uuid::Uuid::new_v4()), b"{}")
                .unwrap();
        }
        assert_eq!(store.ids(None).unwrap().len(), MAX_CAPTURES);
        assert!(store.require_capacity().is_err());
    }
}
