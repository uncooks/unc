//! Immutable Claude fork inputs retained independently of a failed incarnation.
use super::*;
use crate::safe_remove::PinnedRoot;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

const MAX_TRANSCRIPT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_CAPTURE_BYTES: u64 = 2 * MAX_TRANSCRIPT_BYTES + 8192;
const MAX_CAPTURES: usize = 128;
const MAX_AGE_SECS: i64 = 24 * 60 * 60;

#[derive(Serialize, Deserialize)]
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
}

fn invalid() -> RuntimeError {
    RuntimeError::Other("fork capture missing, expired or mismatched".into())
}

struct Store {
    root: PinnedRoot,
    repos: PinnedRoot,
    _lock: std::fs::File,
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
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(root.descriptor_path().join(".lock"))?;
        lock.lock_exclusive()?;
        root.child(Path::new("entries"), true)?;
        Ok(Self {
            root,
            repos,
            _lock: lock,
        })
    }
    fn filename(id: uuid::Uuid) -> std::path::PathBuf {
        format!("entries/{id}.json").into()
    }
    fn reference(id: uuid::Uuid) -> String {
        format!("refs/unc/fork-captures/{id}")
    }
    fn read(&self, id: uuid::Uuid) -> Result<ForkCapture> {
        let mut bytes = Vec::new();
        self.root
            .open_regular(&Self::filename(id))?
            .take(MAX_CAPTURE_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_CAPTURE_BYTES {
            return Err(invalid());
        }
        let capture: ForkCapture = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        if capture.version != 1 || capture.capture_id != id {
            return Err(invalid());
        }
        Ok(capture)
    }
    fn repository(&self, capture: &ForkCapture) -> Result<git2::Repository> {
        let name = repo::repo_dir_name(&capture.repo_url).ok_or_else(invalid)?;
        let root = self.repos.child(Path::new(&format!("{name}.git")), false)?;
        git2::Repository::open_bare(root.descriptor_path()).map_err(RuntimeError::from)
    }
    fn remove(&self, capture: &ForkCapture) -> Result<()> {
        let repository = self.repository(capture)?;
        match repository.find_reference(&Self::reference(capture.capture_id)) {
            Ok(mut reference) => reference.delete()?,
            Err(error) if error.code() == git2::ErrorCode::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        self.root
            .remove_regular(&Self::filename(capture.capture_id))?;
        Ok(())
    }
    fn sweep(&self) -> Result<usize> {
        self.sweep_at(chrono::Utc::now().timestamp())
    }
    fn sweep_at(&self, now: i64) -> Result<usize> {
        let mut count = 0;
        for entry in std::fs::read_dir(
            self.root
                .child(Path::new("entries"), false)?
                .descriptor_path(),
        )? {
            let entry = entry?;
            let name = entry.file_name();
            if let Some(temp) = name
                .to_str()
                .and_then(|s| s.strip_prefix(".unc-"))
                .and_then(|s| s.strip_suffix(".tmp"))
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
            {
                let relative = Path::new("entries").join(format!(".unc-{temp}.tmp"));
                let file = self.root.open_regular(&relative)?;
                let modified = file
                    .metadata()?
                    .modified()?
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_err(|_| invalid())?
                    .as_secs();
                if now.saturating_sub(i64::try_from(modified).map_err(|_| invalid())?)
                    >= MAX_AGE_SECS
                {
                    self.root.remove_regular(&relative)?;
                }
                continue;
            }
            let Some(id) = name
                .to_str()
                .and_then(|s| s.strip_suffix(".json"))
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
            else {
                continue;
            };
            let file = self.root.open_regular(&Self::filename(id))?;
            let modified = file
                .metadata()?
                .modified()?
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|_| invalid())?
                .as_secs();
            // Fresh captures need no transcript read during the minute sweep.
            if now.saturating_sub(i64::try_from(modified).map_err(|_| invalid())?) >= MAX_AGE_SECS {
                self.remove(&self.read(id)?)?;
            } else {
                count += 1;
            }
        }
        Ok(count)
    }
    fn validate(
        &self,
        capture: &ForkCapture,
        source: &ForkSource,
        destination: &AgentId,
        repo_url: &str,
    ) -> Result<()> {
        if source.capture_id != Some(capture.capture_id)
            || capture.destination != destination.0
            || capture.source_agent != source.agent_id.0
            || capture.source_session != source.session_id
            || capture.adapter != "claude"
            || capture.repo_url != repo_url
            || chrono::Utc::now()
                .timestamp()
                .saturating_sub(capture.created_at)
                >= MAX_AGE_SECS
        {
            return Err(invalid());
        }
        let repository = self.repository(capture)?;
        let commit = git2::Oid::from_str(&capture.commit).map_err(|_| invalid())?;
        if repository.refname_to_id(&Self::reference(capture.capture_id))? != commit {
            return Err(invalid());
        }
        repository.find_commit(commit)?;
        Ok(())
    }
}

impl RuntimeEngine {
    pub(super) async fn prepare_fork_capture(
        &self,
        source: &ForkSource,
        destination: &AgentId,
        adapter: &str,
        git: Option<&GitConfig>,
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
        let repo_url = git.repo_url.clone();
        let repos = self
            .cleanup_roots
            .as_ref()
            .ok_or_else(invalid)?
            .repos
            .clone();
        let source = source.clone();
        let destination = destination.clone();
        if source.reuse_capture {
            return blocking_phase(move || {
                let store = Store::open(repos)?;
                let capture = store.read(id).map_err(|_| invalid())?;
                store.validate(&capture, &source, &destination, &repo_url)?;
                Ok(capture)
            })
            .await;
        }
        // Capture source authority on the ordered command path, before clone/fetch.
        let (source_cwd, branch) = {
            let agents = self.agents.read().await;
            let handle = agents.get(&source.agent_id).ok_or_else(invalid)?;
            let record = handle.status_rx.borrow();
            if record.adapter != adapter {
                return Err(invalid());
            }
            (
                handle.worktree_path.clone().ok_or_else(invalid)?,
                record.worktree_name.clone().ok_or_else(invalid)?,
            )
        };
        let guard = self.repo_locks.acquire(&repo_url).await;
        blocking_phase(move || {
            let _guard = guard;
            let store = Store::open(repos)?;
            match store.read(id) {
                Ok(existing) => {
                    store.validate(&existing, &source, &destination, &repo_url)?;
                    return Ok(existing);
                }
                Err(RuntimeError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(invalid()),
            }
            if store.sweep()? >= MAX_CAPTURES {
                return Err(RuntimeError::Other("fork capture capacity exceeded".into()));
            }
            let source_path =
                crate::adapter::claude_jsonl::jsonl_path_for(&source_cwd, &source.session_id);
            let mut snapshot = String::new();
            std::fs::File::open(&source_path)?
                .take(MAX_TRANSCRIPT_BYTES + 1)
                .read_to_string(&mut snapshot)?;
            if snapshot.len() as u64 > MAX_TRANSCRIPT_BYTES {
                return Err(RuntimeError::Other(
                    "fork transcript exceeds capture limit".into(),
                ));
            }
            let name = repo::repo_dir_name(&repo_url).ok_or_else(invalid)?;
            let bare = store
                .repos
                .child(Path::new(&format!("{name}.git")), false)?;
            let repository = git2::Repository::open_bare(bare.descriptor_path())?;
            let source_repository = git2::Repository::open(&source_cwd)?;
            if source_repository.commondir().canonicalize()? != repository.path().canonicalize()? {
                return Err(invalid());
            }
            let commit = repository.refname_to_id(&format!("refs/heads/{branch}"))?;
            repository.find_commit(commit)?;
            let capture = ForkCapture {
                version: 1,
                capture_id: id,
                destination: destination.0,
                source_agent: source.agent_id.0,
                source_session: source.session_id,
                adapter: "claude".into(),
                repo_url,
                created_at: chrono::Utc::now().timestamp(),
                snapshot,
                commit: commit.to_string(),
            };
            let bytes = serde_json::to_vec(&capture).map_err(|_| invalid())?;
            store
                .root
                .write_regular_atomic(&Store::filename(id), &bytes)?;
            let reference = Store::reference(id);
            match repository.find_reference(&reference) {
                Ok(reference) if reference.target() != Some(commit) => return Err(invalid()),
                Ok(_) => {}
                Err(error) if error.code() == git2::ErrorCode::NotFound => {
                    repository.reference(
                        &reference,
                        commit,
                        false,
                        "retain immutable fork input",
                    )?;
                    bare.open_regular(Path::new(&reference))?.sync_all()?;
                    for directory in ["refs/unc/fork-captures", "refs/unc", "refs"] {
                        let parent = bare.child(Path::new(directory), false)?;
                        std::fs::File::open(parent.descriptor_path())?.sync_all()?;
                    }
                    std::fs::File::open(bare.descriptor_path())?.sync_all()?;
                }
                Err(error) => return Err(error.into()),
            }
            // Persist the directory entry before publishing ForkContextCaptured.
            let entries = store.root.child(Path::new("entries"), false)?;
            std::fs::File::open(entries.descriptor_path())?.sync_all()?;
            std::fs::File::open(store.root.descriptor_path())?.sync_all()?;
            std::fs::File::open(store.repos.descriptor_path())?.sync_all()?;
            Ok(capture)
        })
        .await
    }

    pub(super) async fn finish_fork_capture(&self, source: &ForkSource, destination: &AgentId) {
        let Some(id) = source.capture_id else { return };
        let Some(roots) = self.cleanup_roots.as_ref() else {
            return;
        };
        let repos = roots.repos.clone();
        let destination = destination.0.clone();
        let result = blocking_phase(move || {
            let store = Store::open(repos)?;
            let capture = store.read(id)?;
            if capture.destination != destination {
                return Err(invalid());
            }
            store.remove(&capture)
        })
        .await;
        if let Err(error) = result {
            tracing::warn!(%error, "fork capture cleanup deferred to age sweep");
        }
    }

    pub(crate) async fn sweep_fork_captures(&self) {
        let Some(roots) = self.cleanup_roots.as_ref() else {
            return;
        };
        let repos = roots.repos.clone();
        if let Err(error) = blocking_phase(move || {
            Store::open(repos)?.sweep()?;
            Ok(())
        })
        .await
        {
            tracing::warn!(%error, "fork capture age sweep failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (tempfile::TempDir, PinnedRoot, ForkCapture, ForkSource) {
        let root = tempfile::tempdir().unwrap();
        let repos = PinnedRoot::admit(root.path(), false).unwrap();
        let url = "https://github.com/o/r";
        let repository = git2::Repository::init_bare(
            root.path()
                .join(format!("{}.git", repo::repo_dir_name(url).unwrap())),
        )
        .unwrap();
        let tree_id = repository.treebuilder(None).unwrap().write().unwrap();
        let signature = git2::Signature::now("test", "test@example.com").unwrap();
        let commit = repository
            .commit(
                Some("HEAD"),
                &signature,
                &signature,
                "seed",
                &repository.find_tree(tree_id).unwrap(),
                &[],
            )
            .unwrap();
        let id = uuid::Uuid::new_v4();
        let capture = ForkCapture {
            version: 1,
            capture_id: id,
            destination: "dest".into(),
            source_agent: "source".into(),
            source_session: "session".into(),
            adapter: "claude".into(),
            repo_url: url.into(),
            created_at: chrono::Utc::now().timestamp(),
            snapshot: "{\"marker\":\"captured\"}\n".into(),
            commit: commit.to_string(),
        };
        let source = ForkSource {
            session_id: "session".into(),
            agent_id: AgentId::new("source"),
            attempt_id: uuid::Uuid::new_v4().to_string(),
            capture_id: Some(id),
            reuse_capture: true,
        };
        let store = Store::open(repos.clone()).unwrap();
        store
            .root
            .write_regular_atomic(&Store::filename(id), &serde_json::to_vec(&capture).unwrap())
            .unwrap();
        repository
            .reference(&Store::reference(id), commit, false, "test")
            .unwrap();
        (root, repos, capture, source)
    }
    #[test]
    fn fork_capture_binding_and_age_sweep_keep_reference_lifetime() {
        let (_root, repos, capture, source) = fixture();
        let store = Store::open(repos).unwrap();
        let loaded = store.read(capture.capture_id).unwrap();
        assert_eq!(loaded.snapshot, capture.snapshot);
        store
            .validate(&loaded, &source, &AgentId::new("dest"), &capture.repo_url)
            .unwrap();
        assert!(store
            .validate(&loaded, &source, &AgentId::new("other"), &capture.repo_url)
            .is_err());
        assert!(store
            .validate(
                &loaded,
                &source,
                &AgentId::new("dest"),
                "https://github.com/o/other"
            )
            .is_err());
        let mut mismatch = source.clone();
        mismatch.session_id = "other".into();
        assert!(store
            .validate(&loaded, &mismatch, &AgentId::new("dest"), &capture.repo_url)
            .is_err());
        assert_eq!(store.sweep().unwrap(), 1);
        let mut expired = loaded;
        expired.created_at -= MAX_AGE_SECS;
        store
            .root
            .write_regular_atomic(
                &Store::filename(expired.capture_id),
                &serde_json::to_vec(&expired).unwrap(),
            )
            .unwrap();
        assert!(store
            .validate(&expired, &source, &AgentId::new("dest"), &capture.repo_url)
            .is_err());
        assert_eq!(
            store
                .sweep_at(chrono::Utc::now().timestamp() + MAX_AGE_SECS + 1)
                .unwrap(),
            0
        );
        assert!(store.read(capture.capture_id).is_err());
        assert!(store
            .repository(&capture)
            .unwrap()
            .find_reference(&Store::reference(capture.capture_id))
            .is_err());
    }
    #[test]
    fn fork_capture_rejects_missing_reference_and_symlink_artifacts() {
        let (_root, repos, capture, source) = fixture();
        let store = Store::open(repos).unwrap();
        store
            .repository(&capture)
            .unwrap()
            .find_reference(&Store::reference(capture.capture_id))
            .unwrap()
            .delete()
            .unwrap();
        assert!(store
            .validate(&capture, &source, &AgentId::new("dest"), &capture.repo_url)
            .is_err());
        store
            .root
            .remove_regular(&Store::filename(capture.capture_id))
            .unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::os::unix::fs::symlink(
            outside.path(),
            store.root.path().join(Store::filename(capture.capture_id)),
        )
        .unwrap();
        assert!(store.read(capture.capture_id).is_err());
    }
}
