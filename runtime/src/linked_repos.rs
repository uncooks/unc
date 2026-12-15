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
use crate::types::VerifiedRepoOwner;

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

pub(crate) fn binding(url: &str, owner: &VerifiedRepoOwner) -> io::Result<RepoBinding> {
    if url.starts_with('/') && owner.forge_origin == "local" {
        return RepoBinding::local(Path::new(url));
    }
    RepoBinding::new(
        url,
        owner.provider,
        &owner.forge_origin,
        &owner.repository_id,
    )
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
            if has_pointer(&child.descriptor_path())? {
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
        check_unexplained(&pinned, &owned)?;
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
        if checkout_exists(&self.scratch, dir)? {
            let worktree = self.scratch.child(Path::new(dir), false)?;
            let bucket = self.stores.linked_checkout_bucket(&worktree)?;
            if entry
                .claim
                .as_ref()
                .is_some_and(|claim| claim.store.bucket != bucket)
            {
                return Err(invalid("linked checkout points to another physical store"));
            }
            return Ok(Some(bucket));
        }
        Ok(entry.claim.as_ref().map(|claim| claim.store.bucket.clone()))
    }

    pub(crate) fn reconcile_existing(
        &mut self,
        dir: &str,
        locked_bucket: Option<&str>,
        keep: Option<&RepoBinding>,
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
            if exists {
                let pinned = self.stores.verify_workspace(&store, &path)?;
                if keep.is_some_and(|binding| {
                    binding.endpoint_key() == store.marker().endpoint_key
                        && *binding.owner() == store.marker().owner
                }) {
                    return Ok(());
                }
                let checkout = Path::new(dir);
                let (dev, ino) = pinned.identity()?;
                // Preserve the Git witness until the rest of the checkout is gone.
                pinned.clear_children_except(std::ffi::OsStr::new(".git"))?;
                self.scratch
                    .remove_dir_all_if_identity(checkout, dev, ino)?;
            }
            self.stores.prune_absent_linked(&store, &path)?;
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

    pub(crate) fn verify_checkout(&self, store: &ResolvedRepo, path: &Path) -> io::Result<()> {
        self.stores.verify_workspace(store, path)?;
        Ok(())
    }
}

/// Verify a scratch or enclosing agent artifact tree before recursive unlink.
/// The caller owns the workspace cleanup claim. This check never prunes or
/// changes the private manifest; occupied mismatches block parent removal.
pub(crate) fn verify_linked_subtree(
    stores: &RepoStore,
    agents: &PinnedRoot,
    path: &Path,
) -> io::Result<()> {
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
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let reconciler = LinkedRepoReconciler::new(stores.clone(), scratch.path(), agent)?;
    if scratch.identity()? != reconciler.scratch.identity()? {
        return Err(invalid("linked subtree changed during verification"));
    }
    for dir in reconciler.claimed_dirs() {
        if checkout_exists(&scratch, &dir)? {
            let bucket = reconciler
                .existing_bucket(&dir)?
                .ok_or_else(|| invalid("occupied linked checkout has no verified store"))?;
            let store = stores
                .lookup_bucket(&bucket)?
                .ok_or_else(|| invalid("linked checkout has no verified physical Git store"))?;
            reconciler.verify_checkout(&store, &scratch.path().join(dir))?;
        }
    }
    Ok(())
}
