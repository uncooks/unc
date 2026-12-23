//! Checkouts of linked repositories in an agent's scratch folder.
//!
//! The manifest lists the checkouts the runtime created. Anything else in
//! scratch belongs to the agent and stays until the whole folder is removed.

use std::collections::{BTreeMap, BTreeSet};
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

fn read_manifest(root: &PinnedRoot, agent: &str) -> io::Result<BTreeMap<String, ManifestEntry>> {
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
        entries.insert(entry.dir.clone(), entry);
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

pub(crate) struct LinkedRepoReconciler {
    stores: RepoStore,
    scratch: PinnedRoot,
    agent_id: String,
    owned: BTreeMap<String, ManifestEntry>,
}

impl LinkedRepoReconciler {
    pub(crate) fn new(stores: RepoStore, scratch: &Path, agent_id: &str) -> io::Result<Self> {
        let owned = read_manifest(stores.root(), agent_id).or_else(|error| {
            if error.kind() != io::ErrorKind::InvalidData {
                return Err(error);
            }
            tracing::warn!(agent = agent_id, %error, "ignoring unusable linked repository manifest");
            Ok(BTreeMap::new())
        })?;
        let pinned = stores
            .root()
            .child(&Path::new("agents").join(agent_id).join("scratch"), false)?;
        if pinned.path() != scratch {
            return Err(invalid(
                "linked worktree is not in the admitted scratch workspace",
            ));
        }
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

    /// The store a listed directory is a checkout of. `None` when nothing is
    /// there or the agent put something else in its place.
    pub(crate) fn existing_bucket(&self, dir: &str) -> io::Result<Option<String>> {
        match self.scratch.directory_identity(Path::new(dir)) {
            Ok(Some(_)) => self
                .stores
                .checkout_bucket(&self.scratch.child(Path::new(dir), false)?),
            Ok(None) => Ok(None),
            Err(error) => {
                tracing::warn!(agent = self.agent_id, dir, %error, "linked checkout was replaced");
                Ok(None)
            }
        }
    }

    /// Remove a listed checkout unless it is still wanted from the same
    /// repository. The caller holds the lock of `locked_bucket`.
    pub(crate) fn reconcile_existing(
        &mut self,
        dir: &str,
        locked_bucket: Option<&str>,
        keep: Option<&RepoBinding>,
    ) -> io::Result<()> {
        let bucket = self.existing_bucket(dir)?;
        if bucket.as_deref() != locked_bucket {
            return Err(invalid(
                "linked checkout changed while waiting for its store",
            ));
        }
        if let Some(bucket) = &bucket {
            let wanted = match keep {
                Some(binding) => self.stores.provisional(binding)?.bucket() == bucket,
                None => false,
            };
            if wanted {
                return Ok(());
            }
            // An entry that names another repository is no evidence that the
            // runtime made this checkout. It stays with the agent.
            let listed = match (self.owned.get(dir), self.stores.lookup_bucket(bucket)?) {
                (Some(entry), Some(store)) => {
                    store.matches_endpoint(&entry.repo_url).unwrap_or(false)
                }
                _ => false,
            };
            if listed {
                // `.git` goes last: it is what identifies the checkout if this
                // removal is interrupted.
                let checkout = Path::new(dir);
                self.scratch
                    .clear_dir_except(checkout, std::ffi::OsStr::new(".git"))?;
                self.scratch.remove_dir_all(checkout)?;
                prune(&self.stores, bucket);
            }
        }
        self.owned.remove(dir);
        write_manifest(self.stores.root(), &self.agent_id, &self.owned)
    }

    /// List a checkout before Git creates it, and say whether it already
    /// exists. `None` when the agent has something else at that path.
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
        let existing = match fs::symlink_metadata(self.checkout_destination(dir)) {
            Ok(_) => true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error),
        };
        if existing
            && (!self.owned.contains_key(dir)
                || self.existing_bucket(dir)?.as_deref() != Some(store.bucket()))
        {
            return Ok(None);
        }
        self.owned.insert(
            dir.into(),
            ManifestEntry {
                dir: dir.into(),
                repo_url: binding.endpoint().into(),
                claim: Some(LinkedStoreClaim {
                    workspace_relative: Path::new("agents")
                        .join(&self.agent_id)
                        .join("scratch")
                        .join(dir),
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
}

/// Forget the registrations of deleted checkouts. A failure leaves only stale
/// metadata, which the next prune of the same store clears.
fn prune(stores: &RepoStore, bucket: &str) {
    match stores.bare(bucket) {
        Ok(Some(bare)) => crate::worktree::prune_worktrees(&bare.descriptor_path()),
        Ok(None) => {}
        Err(error) => tracing::warn!(bucket, %error, "Git store unavailable for worktree prune"),
    }
}

/// The stores that have a checkout directly in this scratch folder, whoever
/// created it.
fn checkout_buckets(stores: &RepoStore, scratch: &PinnedRoot) -> io::Result<BTreeSet<String>> {
    let mut buckets = BTreeSet::new();
    for entry in fs::read_dir(scratch.descriptor_path())? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            // An unreadable folder is still deleted with the rest.
            buckets.extend(
                scratch
                    .child(Path::new(&entry.file_name()), false)
                    .and_then(|checkout| stores.checkout_bucket(&checkout))
                    .unwrap_or_default(),
            );
        }
    }
    Ok(buckets)
}

/// Delete an agent folder or its scratch folder under the caller's workspace
/// claim, then unregister the checkouts it held. Never waits for a busy store.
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
    let scratch = if relative.components().count() == 1 {
        relative.join("scratch")
    } else {
        relative.to_owned()
    };
    let buckets = agents
        .child(&scratch, false)
        .and_then(|scratch| checkout_buckets(stores, &scratch))
        .unwrap_or_else(|error| {
            if error.kind() != io::ErrorKind::NotFound {
                tracing::warn!(path = %relative.display(), %error, "scratch checkouts not listed");
            }
            BTreeSet::new()
        });
    agents.remove_dir_all_if_identity(relative, identity.0, identity.1)?;
    for bucket in buckets {
        if held_bucket == Some(bucket.as_str()) {
            prune(stores, &bucket);
        } else if let Some(_guard) = locks.try_acquire_bucket_now(&bucket) {
            prune(stores, &bucket);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree;

    struct Fixture {
        _volume: tempfile::TempDir,
        root: PinnedRoot,
        agents: PinnedRoot,
        scratch: PathBuf,
        stores: RepoStore,
        binding: RepoBinding,
        resolved: ResolvedRepo,
    }

    fn fixture() -> Fixture {
        let volume = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(volume.path(), false).unwrap();
        let stores = RepoStore::open(root.clone()).unwrap();
        let scratch = root
            .child(Path::new("agents/agent/scratch"), true)
            .unwrap()
            .path()
            .to_owned();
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
        Fixture {
            agents: root.child(Path::new("agents"), false).unwrap(),
            _volume: volume,
            root,
            scratch,
            stores,
            binding,
            resolved,
        }
    }

    impl Fixture {
        fn reconciler(&self) -> LinkedRepoReconciler {
            let stores = RepoStore::open(self.root.clone()).unwrap();
            LinkedRepoReconciler::new(stores, &self.scratch, "agent").unwrap()
        }

        fn add(&self, path: &Path) {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            worktree::add_detached_to_absent_path(
                &self.resolved.bare().descriptor_path(),
                path,
                "HEAD",
            )
            .unwrap();
        }

        fn registrations(&self) -> usize {
            fs::read_dir(self.resolved.layout().bare_path().join("worktrees"))
                .map_or(0, |entries| entries.count())
        }
    }

    #[test]
    fn a_listed_checkout_is_kept_replaced_or_left_to_the_agent() {
        let f = fixture();
        let bucket = f.resolved.bucket();
        // Listed before Git ran, then interrupted.
        let mut linked = f.reconciler();
        let (path, exists) = linked
            .claim("linked", &f.binding, &f.resolved)
            .unwrap()
            .unwrap();
        assert!(!exists);
        let mut linked = f.reconciler();
        assert_eq!(linked.claimed_dirs(), ["linked"]);
        linked.reconcile_existing("linked", None, None).unwrap();
        assert!(f.reconciler().claimed_dirs().is_empty());

        linked.claim("linked", &f.binding, &f.resolved).unwrap();
        f.add(&path);
        let mut linked = f.reconciler();
        linked
            .reconcile_existing("linked", Some(bucket), Some(&f.binding))
            .unwrap();
        assert!(path.exists());
        assert!(
            linked
                .claim("linked", &f.binding, &f.resolved)
                .unwrap()
                .unwrap()
                .1
        );
        // No longer linked: the checkout and its registration go.
        linked
            .reconcile_existing("linked", Some(bucket), None)
            .unwrap();
        assert!(!path.exists());
        assert_eq!(f.registrations(), 0);

        // The agent put its own work at a listed path.
        linked.claim("linked", &f.binding, &f.resolved).unwrap();
        fs::create_dir(&path).unwrap();
        fs::write(path.join("notes"), "keep").unwrap();
        let mut linked = f.reconciler();
        linked.reconcile_existing("linked", None, None).unwrap();
        assert!(linked.claimed_dirs().is_empty());
        assert!(linked
            .claim("linked", &f.binding, &f.resolved)
            .unwrap()
            .is_none());
        assert_eq!(fs::read(path.join("notes")).unwrap(), b"keep");
    }

    #[test]
    fn removing_an_agent_removes_every_checkout_in_its_scratch_and_no_other() {
        for relative in ["agent", "agent/scratch"] {
            for held in [false, true] {
                let f = fixture();
                let bucket = f.resolved.bucket();
                let sibling = f.root.path().join("worktrees").join(bucket).join("18");
                f.add(&sibling);
                fs::write(sibling.join("notes"), "keep").unwrap();
                let mut linked = f.reconciler();
                let (path, _) = linked
                    .claim("linked", &f.binding, &f.resolved)
                    .unwrap()
                    .unwrap();
                f.add(&path);
                // A checkout, a clone and a broken pointer the agent made.
                f.add(&f.scratch.join("handmade"));
                git2::Repository::init(f.scratch.join("clone")).unwrap();
                fs::create_dir(f.scratch.join("broken")).unwrap();
                fs::write(f.scratch.join("broken/.git"), "gitdir: /nowhere").unwrap();
                assert_eq!(f.registrations(), 3);

                unlink_agent_subtree(
                    &f.stores,
                    &f.agents,
                    &repo::RepoLockMap::new(),
                    Path::new(relative),
                    None,
                    held.then_some(bucket),
                )
                .unwrap();
                assert!(!f.root.path().join("agents").join(relative).exists());
                assert_eq!(f.registrations(), 1);
                assert_eq!(fs::read(sibling.join("notes")).unwrap(), b"keep");
                let checkout = git2::Repository::open(&sibling).unwrap();
                assert!(checkout.head_detached().unwrap());
            }
        }
    }
}
