//! Linked scratch checkouts require both a private creation claim and a
//! reciprocal Git registration in the exact verified physical store.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::engine::is_safe_filename;
use crate::repo::{self, RepoBinding, RepoStore, ResolvedRepo, StoreOwnerMarker};
use crate::safe_remove::PinnedRoot;

const MAX_MANIFEST: u64 = 256 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LinkedStoreClaim {
    pub workspace_relative: PathBuf,
    pub store: StoreOwnerMarker,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ManifestEntry {
    pub dir: String,
    pub repo_url: String,
    /// Absent only for a v35 checkout backed by an offline-verified legacy store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim: Option<LinkedStoreClaim>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u8,
    repos: Vec<ManifestEntry>,
}

fn invalid(reason: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason.into())
}

fn manifest_path(agent: &str) -> PathBuf {
    Path::new("runtime").join(agent).join("linked-repos.json")
}

pub(crate) fn read_manifest(
    root: &PinnedRoot,
    agent: &str,
) -> io::Result<BTreeMap<String, ManifestEntry>> {
    if !is_safe_filename(agent) {
        return Err(invalid("unsafe linked workspace owner"));
    }
    let file = match root.open_regular(&manifest_path(agent)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(MAX_MANIFEST + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_MANIFEST {
        return Err(invalid("linked repository manifest exceeds its limit"));
    }
    let manifest: Manifest = serde_json::from_slice(&bytes)
        .map_err(|_| invalid("invalid linked repository manifest"))?;
    if manifest.version != 1 {
        return Err(invalid("unsupported linked repository manifest version"));
    }
    let mut entries = BTreeMap::new();
    for entry in manifest.repos {
        if !is_safe_filename(&entry.dir) {
            return Err(invalid("unsafe linked repository manifest directory"));
        }
        if let Some(claim) = &entry.claim {
            if claim.workspace_relative
                != Path::new("agents")
                    .join(agent)
                    .join("scratch")
                    .join(&entry.dir)
                || repo::effective_git_endpoint(&entry.repo_url)? != entry.repo_url
            {
                return Err(invalid("invalid linked repository creation claim"));
            }
        }
        if entries.insert(entry.dir.clone(), entry).is_some() {
            return Err(invalid("duplicate linked repository manifest directory"));
        }
    }
    Ok(entries)
}

fn write_manifest(
    root: &PinnedRoot,
    agent: &str,
    owned: &BTreeMap<String, ManifestEntry>,
) -> io::Result<()> {
    let path = manifest_path(agent);
    if owned.is_empty() {
        return match root.remove_regular(&path) {
            Ok(()) => {
                File::open(root.child(path.parent().unwrap(), false)?.descriptor_path())?.sync_all()
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        };
    }
    let manifest = Manifest {
        version: 1,
        repos: owned.values().cloned().collect(),
    };
    let bytes = serde_json::to_vec(&manifest).map_err(io::Error::other)?;
    if bytes.len() as u64 > MAX_MANIFEST {
        return Err(invalid("linked repository manifest exceeds its limit"));
    }
    root.write_regular_atomic(&path, &bytes)?;
    // Fsync the lineage as well, including on first creation of a runtime dir.
    for dir in [path.parent().unwrap(), Path::new("runtime")] {
        File::open(root.child(dir, false)?.descriptor_path())?.sync_all()?;
    }
    File::open(root.descriptor_path())?.sync_all()
}

fn checkout_exists(scratch: &PinnedRoot, dir: &str) -> io::Result<bool> {
    match fs::symlink_metadata(scratch.descriptor_path().join(dir)) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// A missing manifest is not permission to expose or remove linked worktrees.
/// A normal repository directory (.git directory) is not a linked checkout.
fn check_unexplained(
    stores: &RepoStore,
    scratch: &PinnedRoot,
    owned: &BTreeMap<String, ManifestEntry>,
) -> io::Result<()> {
    fn has_pointer(path: &Path) -> io::Result<bool> {
        match fs::symlink_metadata(path.join(".git")) {
            Ok(meta) => Ok(!meta.is_dir()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }
    if has_pointer(&scratch.descriptor_path())? {
        return Err(invalid("scratch workspace has an unexplained Git pointer"));
    }
    for entry in fs::read_dir(scratch.descriptor_path())? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && !entry
                .file_name()
                .to_str()
                .is_some_and(|name| owned.contains_key(name))
        {
            // Pin the exact child; do not follow a replacement symlink.
            let child = scratch.child(Path::new(&entry.file_name()), false)?;
            if has_pointer(&child.descriptor_path())?
                || (entry.file_name().to_str().is_some_and(is_safe_filename)
                    && stores.linked_unlink_proof(child.path())?.is_some())
            {
                return Err(invalid(format!(
                    "unexplained linked Git checkout at {:?}; restore verified offline manifest evidence",
                    entry.file_name()
                )));
            }
        }
    }
    Ok(())
}

pub(crate) struct LinkedRepoReconciler {
    stores: RepoStore,
    scratch: PinnedRoot,
    agent_id: String,
    owned: BTreeMap<String, ManifestEntry>,
}

impl LinkedRepoReconciler {
    pub(crate) fn new(stores: RepoStore, scratch: &Path, agent_id: &str) -> io::Result<Self> {
        let owned = read_manifest(stores.root(), agent_id)?;
        let pinned = stores
            .root()
            .child(&Path::new("agents").join(agent_id).join("scratch"), false)?;
        if pinned.path() != scratch {
            return Err(invalid(
                "linked worktree is not in the admitted scratch workspace",
            ));
        }
        check_unexplained(&stores, &pinned, &owned)?;
        Ok(Self {
            stores,
            scratch: pinned,
            agent_id: agent_id.into(),
            owned,
        })
    }

    pub(crate) fn stores(&self) -> &RepoStore {
        &self.stores
    }

    pub(crate) fn claimed_dirs(&self) -> Vec<String> {
        self.owned.keys().cloned().collect()
    }

    /// Select only the lock key. Authorization happens again after locking.
    pub(crate) fn existing_bucket(&self, dir: &str) -> io::Result<Option<String>> {
        let Some(entry) = self.owned.get(dir) else {
            return Ok(None);
        };
        let path = self.scratch.path().join(dir);
        let proof = self.stores.linked_unlink_proof(&path)?;
        let claimed = entry
            .claim
            .as_ref()
            .map(|claim| claim.store.bucket.as_str());
        if let Some(proof) = &proof {
            if claimed.is_some_and(|bucket| bucket != proof.store.bucket) {
                return Err(invalid(
                    "linked unlink proof points to another physical store",
                ));
            }
        }
        if checkout_exists(&self.scratch, dir)? {
            let worktree = self.scratch.child(Path::new(dir), false)?;
            // A present broken or unreadable pointer is not absent.
            let bucket = match fs::symlink_metadata(worktree.descriptor_path().join(".git")) {
                Err(error) if error.kind() == io::ErrorKind::NotFound && proof.is_some() => {
                    proof.as_ref().unwrap().store.bucket.clone()
                }
                Err(error) => return Err(error),
                Ok(_) => self.stores.linked_checkout_bucket(&worktree)?,
            };
            if claimed.is_some_and(|expected| expected != bucket)
                || proof
                    .as_ref()
                    .is_some_and(|proof| proof.store.bucket != bucket)
            {
                return Err(invalid("linked checkout points to another physical store"));
            }
            return Ok(Some(bucket));
        }
        Ok(proof
            .map(|proof| proof.store.bucket)
            .or_else(|| claimed.map(str::to_owned)))
    }

    pub(crate) fn reconcile_existing(
        &mut self,
        dir: &str,
        locked_bucket: Option<&str>,
        keep: Option<&RepoBinding>,
    ) -> io::Result<()> {
        self.reconcile_existing_inner(dir, locked_bucket, keep, || Ok(()))
    }

    fn reconcile_existing_inner(
        &mut self,
        dir: &str,
        locked_bucket: Option<&str>,
        keep: Option<&RepoBinding>,
        after_pointer_unlink: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        if self.existing_bucket(dir)?.as_deref() != locked_bucket {
            return Err(invalid(
                "linked checkout changed while waiting for its store",
            ));
        }
        let entry = self
            .owned
            .get(dir)
            .ok_or_else(|| invalid("missing linked claim"))?;
        let path = self.scratch.path().join(dir);
        let exists = checkout_exists(&self.scratch, dir)?;
        if let Some(bucket) = locked_bucket {
            let store = self
                .stores
                .lookup_bucket(bucket)?
                .ok_or_else(|| invalid("linked checkout has no verified physical Git store"))?;
            if entry
                .claim
                .as_ref()
                .is_some_and(|claim| claim.store != *store.marker())
            {
                return Err(invalid(
                    "linked creation claim names a different verified store",
                ));
            }
            let mut proof = self.stores.linked_unlink_proof(&path)?;
            let workspace = match proof.as_ref() {
                Some(proof) => self.stores.resume_linked_unlink(&store, &path, proof)?,
                None if exists => Some(self.stores.verify_workspace(&store, &path)?),
                None => None,
            };
            if let Some(pinned) = workspace {
                if proof.is_none()
                    && keep.is_some_and(|binding| {
                        binding.endpoint_key() == store.marker().endpoint_key
                            && *binding.owner() == store.marker().owner
                    })
                {
                    return Ok(());
                }
                let checkout = Path::new(dir);
                let identity = pinned.identity()?;
                // All fallible content cleanup leaves the reciprocal pointer
                // intact. The durable witness covers the final pointer/rmdir gap.
                self.scratch.clear_dir_except_if_identity(
                    checkout,
                    std::ffi::OsStr::new(".git"),
                    identity,
                )?;
                if proof.is_none() {
                    proof = Some(self.stores.record_linked_unlink(&store, &path, &pinned)?);
                }
                let exact = self
                    .stores
                    .resume_linked_unlink(&store, &path, proof.as_ref().unwrap())?
                    .ok_or_else(|| invalid("linked checkout disappeared during unlink"))?;
                match exact.remove_regular(Path::new(".git")) {
                    Ok(()) => exact.sync_directory()?,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
                after_pointer_unlink()?;
                self.scratch
                    .remove_empty_child_if_identity(checkout, identity)?;
            }
            self.scratch.sync_directory()?;
            self.stores.prune_absent_linked(&store, &path)?;
            if let Some(proof) = &proof {
                self.stores.finish_linked_unlink(proof)?;
            }
        } else if exists {
            return Err(invalid("occupied linked checkout has no verified store"));
        }
        self.owned.remove(dir);
        write_manifest(self.stores.root(), &self.agent_id, &self.owned)
    }

    /// Record the exact destination and physical store durably before invoking Git.
    /// An existing checkout must be independently corroborated; an unrelated
    /// plain directory is never taken over.
    pub(crate) fn claim(
        &mut self,
        dir: &str,
        binding: &RepoBinding,
        store: &ResolvedRepo,
    ) -> io::Result<Option<(PathBuf, bool)>> {
        if !is_safe_filename(dir) {
            return Err(invalid("unsafe linked repository directory"));
        }
        let path = self.scratch.path().join(dir);
        let existing = checkout_exists(&self.scratch, dir)?;
        if existing {
            if !self.owned.contains_key(dir) {
                return Ok(None);
            }
            self.stores.verify_workspace(store, &path)?;
        }
        let relative = path
            .strip_prefix(self.stores.root().path())
            .map_err(|_| invalid("linked claim destination is outside the volume"))?;
        self.owned.insert(
            dir.into(),
            ManifestEntry {
                dir: dir.into(),
                repo_url: binding.endpoint().into(),
                claim: Some(LinkedStoreClaim {
                    workspace_relative: relative.to_owned(),
                    store: store.marker().clone(),
                }),
            },
        );
        write_manifest(self.stores.root(), &self.agent_id, &self.owned)?;
        Ok(Some((path, existing)))
    }

    pub(crate) fn checkout_destination(&self, dir: &str) -> PathBuf {
        self.scratch.descriptor_path().join(dir)
    }

    pub(crate) fn verify_checkout(
        &self,
        store: &ResolvedRepo,
        path: &Path,
    ) -> io::Result<PinnedRoot> {
        self.stores.verify_workspace(store, path)
    }
}

fn subtree_reconciler(
    stores: &RepoStore,
    agents: &PinnedRoot,
    path: &Path,
) -> io::Result<Option<LinkedRepoReconciler>> {
    let relative = if path.is_absolute() {
        path.strip_prefix(agents.path())
            .map_err(|_| invalid("linked subtree is outside the agents root"))?
    } else {
        path
    };
    let parts: Vec<_> = relative
        .components()
        .map(|component| component.as_os_str())
        .collect();
    let agent = match parts.as_slice() {
        [agent] => *agent,
        [agent, scratch] if *scratch == "scratch" => *agent,
        _ => return Err(invalid("linked subtree must be an agent parent or scratch")),
    };
    let agent = agent
        .to_str()
        .filter(|agent| is_safe_filename(agent))
        .ok_or_else(|| invalid("unsafe linked subtree owner"))?;
    let scratch_path = Path::new(agent).join("scratch");
    let scratch = match agents.child(&scratch_path, false) {
        Ok(scratch) => scratch,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let reconciler = LinkedRepoReconciler::new(stores.clone(), scratch.path(), agent)?;
    if scratch.identity()? != reconciler.scratch.identity()? {
        return Err(invalid("linked subtree changed during verification"));
    }
    Ok(Some(reconciler))
}

impl LinkedRepoReconciler {
    /// Reread the manifest and rescan the admitted scratch directory just
    /// before launch. A replacement scratch is not this spawn's workspace.
    pub(crate) fn reopen_for_launch(self) -> io::Result<Self> {
        let fresh = Self::new(self.stores.clone(), self.scratch.path(), &self.agent_id)?;
        if fresh.scratch.identity()? != self.scratch.identity()? {
            return Err(invalid("linked launch workspace changed during setup"));
        }
        Ok(fresh)
    }

    /// The caller holds this claim's physical store lock, if any.
    fn verify_claim(
        &self,
        dir: &str,
        locked_bucket: Option<&str>,
        allow_unlink_replay: bool,
    ) -> io::Result<()> {
        let scratch_relative = Path::new("agents").join(&self.agent_id).join("scratch");
        if self.stores.root().directory_identity(&scratch_relative)?
            != Some(self.scratch.identity()?)
            || self.existing_bucket(dir)?.as_deref() != locked_bucket
        {
            return Err(invalid(
                "linked checkout changed while waiting for verification",
            ));
        }
        let entry = self
            .owned
            .get(dir)
            .ok_or_else(|| invalid("missing linked claim"))?;
        let path = self.scratch.path().join(dir);
        let exists = checkout_exists(&self.scratch, dir)?;
        let proof = self.stores.linked_unlink_proof(&path)?;
        let Some(bucket) = locked_bucket else {
            if exists || proof.is_some() {
                return Err(invalid("linked checkout has no verified store"));
            }
            return Ok(());
        };
        let store = self
            .stores
            .lookup_bucket(bucket)?
            .ok_or_else(|| invalid("linked checkout has no verified physical Git store"))?;
        if entry
            .claim
            .as_ref()
            .is_some_and(|claim| claim.store != *store.marker())
        {
            return Err(invalid(
                "linked claim conflicts with the verified physical Git store",
            ));
        }
        if let Some(proof) = proof {
            if !allow_unlink_replay {
                return Err(invalid("linked checkout has an unfinished unlink"));
            }
            self.stores.resume_linked_unlink(&store, &path, &proof)?;
        } else if exists {
            self.verify_checkout(&store, &path)?;
        }
        Ok(())
    }

    pub(crate) fn verify_launch_claim(&self, dir: &str, bucket: Option<&str>) -> io::Result<()> {
        self.verify_claim(dir, bucket, false)
    }
}

fn verify_claims(
    reconciler: &LinkedRepoReconciler,
    locks: &repo::RepoLockMap,
    held_bucket: Option<&str>,
) -> io::Result<()> {
    for dir in reconciler.owned.keys() {
        let bucket = reconciler.existing_bucket(dir)?;
        let _guard = lock_for_cleanup(locks, bucket.as_deref(), held_bucket)?;
        reconciler.verify_claim(dir, bucket.as_deref(), true)?;
    }
    Ok(())
}

fn lock_for_cleanup(
    locks: &repo::RepoLockMap,
    bucket: Option<&str>,
    held_bucket: Option<&str>,
) -> io::Result<Option<tokio::sync::OwnedMutexGuard<()>>> {
    match bucket {
        Some(bucket) if Some(bucket) != held_bucket => locks
            .try_acquire_bucket_now(bucket)
            .map(Some)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "linked Git store busy; retry cleanup",
                )
            }),
        _ => Ok(None),
    }
}

/// Nonwaiting, read-only preflight before deleting unrelated session data.
pub(crate) fn verify_linked_subtree(
    stores: &RepoStore,
    agents: &PinnedRoot,
    path: &Path,
    locks: &repo::RepoLockMap,
) -> io::Result<()> {
    if let Some(reconciler) = subtree_reconciler(stores, agents, path)? {
        verify_claims(&reconciler, locks, None)?;
    }
    Ok(())
}

/// Deletion under the caller's workspace claim. Detach linked checkouts before
/// the generic walk can encounter their Git metadata. Blocking cleanup and
/// Drop never wait on a busy bucket or acquire a lock recursively.
pub(crate) fn unlink_agent_subtree(
    stores: &RepoStore,
    agents: &PinnedRoot,
    locks: &repo::RepoLockMap,
    relative: &Path,
    expected: Option<(u64, u64)>,
    held_bucket: Option<&str>,
) -> io::Result<()> {
    let Some(identity) = agents.directory_identity(relative)? else {
        return Ok(());
    };
    if expected.is_some_and(|expected| expected != identity) {
        return Err(invalid("agent cleanup target identity changed"));
    }
    let parent = relative.components().count() == 1;
    let scratch_relative = if parent {
        relative.join("scratch")
    } else {
        relative.to_owned()
    };
    let scratch_identity = agents.directory_identity(&scratch_relative)?;
    if let Some(mut reconciler) = subtree_reconciler(stores, agents, relative)? {
        if scratch_identity != Some(reconciler.scratch.identity()?) {
            return Err(invalid("linked cleanup scratch identity changed"));
        }
        verify_claims(&reconciler, locks, held_bucket)?;
        for dir in reconciler.claimed_dirs() {
            if agents.directory_identity(relative)? != Some(identity)
                || agents.directory_identity(&scratch_relative)? != scratch_identity
            {
                return Err(invalid("linked cleanup subtree identity changed"));
            }
            let bucket = reconciler.existing_bucket(&dir)?;
            let _guard = lock_for_cleanup(locks, bucket.as_deref(), held_bucket)?;
            reconciler.reconcile_existing(&dir, bucket.as_deref(), None)?;
        }
        // Do not hand an unexplained checkout to generic recursive removal.
        check_unexplained(stores, &reconciler.scratch, &reconciler.owned)?;
    }
    if agents.directory_identity(relative)? != Some(identity)
        || agents.directory_identity(&scratch_relative)? != scratch_identity
    {
        return Err(invalid("linked cleanup subtree identity changed"));
    }
    if !parent {
        return agents.remove_dir_all_if_identity(relative, identity.0, identity.1);
    }
    if let Some((dev, ino)) = scratch_identity {
        agents.remove_dir_all_if_identity(&scratch_relative, dev, ino)?;
    }
    // A replacement scratch created between phases must not be emptied by
    // the parent walk. The final rmdir then refuses the nonempty parent.
    agents.clear_dir_except_if_identity(relative, std::ffi::OsStr::new("scratch"), identity)?;
    agents.remove_empty_child_if_identity(relative, identity)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree;

    #[test]
    fn linked_claim_survives_restart_before_and_after_registration() {
        let volume = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(volume.path(), false).unwrap();
        let stores = RepoStore::open(root.clone()).unwrap();
        let agents = root.child(Path::new("agents/agent/scratch"), true).unwrap();
        let path = agents.path();
        let binding = RepoBinding::local(Path::new("/test/linked-repo")).unwrap();
        let layout = stores.provisional(&binding).unwrap();
        let resolved = stores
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
        let mut reconciler = LinkedRepoReconciler::new(stores, path, "agent").unwrap();
        let (checkout, exists) = reconciler
            .claim("linked", &binding, &resolved)
            .unwrap()
            .unwrap();
        assert!(!exists);
        assert!(!checkout.exists());
        drop(reconciler);

        let stores = RepoStore::open(root.clone()).unwrap();
        let mut reconciler = LinkedRepoReconciler::new(stores.clone(), path, "agent").unwrap();
        assert_eq!(
            reconciler.existing_bucket("linked").unwrap().as_deref(),
            Some(resolved.bucket())
        );
        reconciler
            .reconcile_existing("linked", Some(resolved.bucket()), None)
            .unwrap();
        assert!(read_manifest(&root, "agent").unwrap().is_empty());

        reconciler
            .claim("linked", &binding, &resolved)
            .unwrap()
            .unwrap();
        worktree::add_detached_to_absent_path(
            &resolved.bare().descriptor_path(),
            &reconciler.checkout_destination("linked"),
            "HEAD",
        )
        .unwrap();
        drop(reconciler);

        let stores = RepoStore::open(root.clone()).unwrap();
        let mut reconciler = LinkedRepoReconciler::new(stores.clone(), path, "agent").unwrap();
        let agents = root.child(Path::new("agents"), false).unwrap();
        verify_linked_subtree(
            &stores,
            &agents,
            Path::new("agent"),
            &repo::RepoLockMap::new(),
        )
        .unwrap();

        // Both path-only parent cleanup and revocation refuse a replacement
        // pointer even though the directory and private claim still exist.
        let pointer = checkout.join(".git");
        let original = fs::read(&pointer).unwrap();
        let original_manifest = fs::read(root.path().join(manifest_path("agent"))).unwrap();
        fs::write(
            &pointer,
            format!(
                "gitdir: {}/wrong.git/worktrees/linked\n",
                root.path().display()
            ),
        )
        .unwrap();
        assert!(verify_linked_subtree(
            &stores,
            &agents,
            Path::new("agent"),
            &repo::RepoLockMap::new()
        )
        .is_err());
        assert!(reconciler
            .reconcile_existing("linked", Some(resolved.bucket()), None)
            .is_err());
        assert_eq!(
            fs::read(root.path().join(manifest_path("agent"))).unwrap(),
            original_manifest
        );
        assert!(checkout.exists());
        fs::write(&pointer, original).unwrap();
        let err = reconciler
            .reconcile_existing_inner("linked", Some(resolved.bucket()), None, || {
                Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "simulated crash",
                ))
            })
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::Interrupted);
        assert!(checkout.exists());
        assert!(!pointer.exists());
        assert!(stores.linked_unlink_proof(&checkout).unwrap().is_some());
        drop(reconciler);

        let stores = RepoStore::open(root.clone()).unwrap();
        let parent = Path::new("agent");
        unlink_agent_subtree(
            &stores,
            &agents,
            &repo::RepoLockMap::new(),
            parent,
            None,
            None,
        )
        .unwrap();
        assert!(!checkout.exists());
        assert!(read_manifest(&root, "agent").unwrap().is_empty());
        assert_eq!(
            fs::read_dir(resolved.layout().bare_path().join("worktrees"))
                .unwrap()
                .count(),
            0
        );
        verify_linked_subtree(
            &stores,
            &agents,
            Path::new("agent"),
            &repo::RepoLockMap::new(),
        )
        .unwrap();
    }
}
