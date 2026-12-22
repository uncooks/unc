use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::safe_remove::{PassPinnedRoots, PinnedRoot};
use crate::timing::{DeadlineCommand, LOCAL_GIT_TIMEOUT};

use super::endpoint::{effective_git_endpoint, endpoint_key, invalid, RepoBinding, RepoOwner};
use crate::types::WorktreeCliError;

const PRIVATE: &str = ".unc-repo-stores";
const KEY_PREFIX: &str = "unc-store-v2-";
const MAX_METADATA: u64 = 256 * 1024;
/// Git keeps a tracking section per branch in the shared config, so it grows
/// with every task the store serves. Sized for well over 100,000 branches.
const MAX_GIT_CONFIG: u64 = 32 * 1024 * 1024;
type Inode = (u64, u64);

#[derive(Clone, Copy, PartialEq, Eq)]
enum RegistrationScope {
    Individual,
    Inventory,
}

struct StoreLock(File);

impl StoreLock {
    fn identity(&self) -> io::Result<Inode> {
        let metadata = self.0.metadata()?;
        if !metadata.is_file() || metadata.nlink() != 1 {
            return Err(invalid("Git store lock is not a private regular file"));
        }
        Ok((metadata.dev(), metadata.ino()))
    }
}

impl Drop for StoreLock {
    fn drop(&mut self) {
        // Release the open-file-description lock even if a concurrent fork
        // inherited the descriptor and has not reached close-on-exec yet.
        let _ = FileExt::unlock(&self.0);
    }
}

fn key_leaf(endpoint_key: &str) -> String {
    format!("{KEY_PREFIX}{}", sha256_hex(endpoint_key.as_bytes()))
}

fn is_key_leaf(bucket: &str) -> bool {
    bucket.strip_prefix(KEY_PREFIX).is_some_and(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn validate_bucket(name: &str) -> io::Result<()> {
    if name.len() > 251 || !crate::engine::is_safe_filename(name) {
        return Err(invalid("invalid Git store bucket"));
    }
    Ok(())
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RepoLayout {
    root: PathBuf,
    bucket: String,
}

impl RepoLayout {
    pub fn bucket(&self) -> &str {
        &self.bucket
    }

    pub fn bare_relative(&self) -> PathBuf {
        PathBuf::from(format!("{}.git", self.bucket))
    }

    pub fn bare_path(&self) -> PathBuf {
        self.root.join(self.bare_relative())
    }

    pub fn worktree_relative(&self, agent: &str) -> io::Result<PathBuf> {
        if !crate::engine::is_safe_filename(agent) {
            return Err(invalid("invalid workspace owner"));
        }
        Ok(Path::new(&self.bucket).join(agent))
    }

    pub fn worktree_path(&self, agent: &str) -> io::Result<PathBuf> {
        Ok(self
            .root
            .join("worktrees")
            .join(self.worktree_relative(agent)?))
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StoreOwnerMarker {
    pub version: u8,
    pub bucket: String,
    pub legacy: bool,
    pub endpoint_key: String,
    /// Exact tokenless origin spelling observed on disk.
    pub origin_url: String,
    pub owner: RepoOwner,
    pub volume_identity: Inode,
    pub bare_identity: Inode,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct QuarantineMarker {
    /// Only an isolated replacement may be released by restoring the exact original.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    displaced: Option<StoreOwnerMarker>,
    version: u8,
    bucket: String,
    endpoint_keys: BTreeSet<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LegacyPreflightResult {
    pub marker: StoreOwnerMarker,
    pub worktree_paths: Vec<PathBuf>,
}

/// Exact durable pre-unlink authority. Only the cleanup owner may persist this
/// after verifying reciprocal registration and the execution tuple. A v35
/// cleanup record or a dangling registration alone cannot create this proof.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PartialUnlinkProof {
    pub version: u8,
    pub agent_id: String,
    pub execution_generation: u64,
    pub spawn_incarnation_id: uuid::Uuid,
    /// Path relative to the admitted volume (begins with worktrees or agents).
    pub workspace_relative: PathBuf,
    pub workspace_identity: Inode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    registration_identity: Option<Inode>,
    pub store: StoreOwnerMarker,
}

/// A manifest-backed linked deletion uses its exact scratch, checkout and
/// reciprocal registration as authority, even when enclosing cleanup has no
/// execution tuple. It occupies the same private journal as worktree proofs.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct LinkedUnlinkProof {
    version: u8,
    workspace_relative: PathBuf,
    scratch_identity: Inode,
    workspace_identity: Inode,
    registration_name: PathBuf,
    registration_identity: Inode,
    pub(crate) store: StoreOwnerMarker,
}

#[derive(Clone, Debug)]
pub struct ResolvedRepo {
    layout: RepoLayout,
    bare: PinnedRoot,
    marker: StoreOwnerMarker,
}

impl ResolvedRepo {
    pub fn bucket(&self) -> &str {
        self.layout.bucket()
    }

    pub fn layout(&self) -> &RepoLayout {
        &self.layout
    }

    /// The caller must retain this handle through all Git operations.
    /// In-process Git can use `descriptor_path`; child Git needs `pass_pinned_roots`.
    pub fn bare(&self) -> &PinnedRoot {
        &self.bare
    }

    pub fn marker(&self) -> &StoreOwnerMarker {
        &self.marker
    }

    pub(crate) fn matches_endpoint(&self, repo_url: &str) -> io::Result<bool> {
        Ok(endpoint_key(&effective_git_endpoint(repo_url)?)? == self.marker.endpoint_key)
    }
}

/// A read-only prune proof and its held volume lease. The caller also holds
/// the runtime's bucket mutex and keeps this proof alive through update-ref.
pub(super) struct PruneStore {
    pub(super) resolved: ResolvedRepo,
    _volume_lock: StoreLock,
}

#[derive(Clone, Default)]
struct Index {
    by_endpoint: BTreeMap<String, BTreeSet<String>>,
    quarantined: BTreeSet<String>,
    unproven: BTreeSet<String>,
}

impl Index {
    fn reserve(&mut self, endpoint: String, bucket: &str) {
        self.by_endpoint
            .entry(endpoint)
            .or_default()
            .insert(bucket.to_owned());
    }

    fn select<'a>(&'a self, key: &str) -> io::Result<Option<&'a str>> {
        let Some(buckets) = self.by_endpoint.get(key) else {
            // An uninspectable bucket may represent any spelling of this remote.
            if !self.unproven.is_empty() {
                return Err(invalid("Git store volume contains an unclassified bucket"));
            }
            return Ok(None);
        };
        if buckets.len() != 1 {
            return Err(invalid(
                "multiple physical Git stores reserve this endpoint",
            ));
        }
        let bucket = buckets.first().unwrap();
        if self.quarantined.contains(bucket) {
            return Err(invalid("Git store endpoint is quarantined"));
        }
        Ok(Some(bucket))
    }
}

/// Volume-local admission index. Opening performs filesystem verification and
/// must run off the async lane before handling commands. The provisional ACK
/// path uses only the cached index. A selection is never authorization to run
/// Git: callers must obtain and retain a verified pinned store under the
/// physical store lock before operations.
#[derive(Clone)]
pub struct RepoStore {
    root: PinnedRoot,
    private: PinnedRoot,
    index: Arc<RwLock<Index>>,
}

impl RepoStore {
    pub fn open(root: PinnedRoot) -> io::Result<Self> {
        let store = Self::open_metadata(root)?;
        {
            let _lock = store.lock("volume.lock")?;
            // Publication wins over a transfer claim for the same stage.
            store.refresh()?;
        }
        store.recover_transfers()?;
        Ok(store)
    }

    fn open_metadata(root: PinnedRoot) -> io::Result<Self> {
        let private = root.child(Path::new(PRIVATE), true)?;
        fs::set_permissions(private.descriptor_path(), fs::Permissions::from_mode(0o700))?;
        for dir in [
            "owners",
            "quarantine",
            "partial",
            "staging",
            "allocations",
            "transfers",
        ] {
            private.child(Path::new(dir), true)?;
        }
        Ok(Self {
            root,
            private,
            index: Arc::default(),
        })
    }

    pub fn root(&self) -> &PinnedRoot {
        &self.root
    }

    /// Attest the whole physical retention scope without initializing store
    /// metadata, taking an allocation wait, repairing a stage, or writing a
    /// quarantine record. An inconclusive result must inhibit Git-dependent GC.
    /// Run off the async lane: although lock acquisition is nonwaiting, local
    /// metadata verification still does filesystem and Git I/O.
    pub fn verified_retention_scope_at(root: PinnedRoot) -> io::Result<Vec<StoreOwnerMarker>> {
        let private = match optional_dir(&root, Path::new(PRIVATE))? {
            Some(private) => private,
            None => {
                for entry in fs::read_dir(root.descriptor_path())? {
                    if entry?.file_name().as_encoded_bytes().ends_with(b".git") {
                        return Err(invalid("Git artifacts have no indexed allocation scope"));
                    }
                }
                if let Some(worktrees) = optional_dir(&root, Path::new("worktrees"))? {
                    if fs::read_dir(worktrees.descriptor_path())?
                        .next()
                        .transpose()?
                        .is_some()
                    {
                        return Err(invalid("worktrees have no indexed allocation scope"));
                    }
                }
                // A fresh writer publishes its private root before any Git
                // allocation. Check again rather than certify a torn scan.
                if optional_dir(&root, Path::new(PRIVATE))?.is_some() {
                    return Err(io::Error::new(
                        io::ErrorKind::WouldBlock,
                        "Git store index is being initialized",
                    ));
                }
                return Ok(vec![]);
            }
        };
        let store = Self {
            root,
            private,
            index: Arc::default(),
        };
        store.verified_retention_scope()
    }

    pub fn verified_retention_scope(&self) -> io::Result<Vec<StoreOwnerMarker>> {
        let lock = self.private.open_regular(Path::new("volume.lock"))?;
        FileExt::try_lock_shared(&lock)?;
        let _lock = StoreLock(lock);
        let index = self.scan(false)?;
        if !index.quarantined.is_empty() || !index.unproven.is_empty() {
            return Err(invalid("Git store retention scope is not fully proven"));
        }
        let mut owners = vec![];
        for (endpoint, buckets) in index.by_endpoint {
            if buckets.len() != 1 {
                return Err(invalid("competing Git store retention reservations"));
            }
            let bucket = buckets.first().unwrap();
            let marker = self
                .owner_marker(bucket)?
                .ok_or_else(|| invalid("Git store retention owner is unproven"))?;
            if marker.endpoint_key != endpoint || self.quarantine_marker(bucket)?.is_some() {
                return Err(invalid("Git store retention owner changed"));
            }
            let layout = self.layout(bucket);
            let bare = self.root.child(&layout.bare_relative(), false)?;
            self.check_marker(&layout, &bare, &marker)?;
            self.validate_registrations(&layout, &bare, &marker)?;
            owners.push(marker);
        }
        Ok(owners)
    }

    fn lock_file(&self, relative: &str, create: bool) -> io::Result<File> {
        // Only a private path composed from fixed strings or a validated bucket.
        let relative = Path::new(relative);
        let parent = match relative
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
        {
            Some(path) => self.private.child(path, false)?,
            None => self.private.clone(),
        };
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(create)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(parent.descriptor_path().join(relative.file_name().unwrap()))?;
        if !file.metadata()?.is_file() || file.metadata()?.nlink() != 1 {
            return Err(invalid("Git store lock is not a private regular file"));
        }
        Ok(file)
    }

    fn lock(&self, relative: &str) -> io::Result<StoreLock> {
        let file = self.lock_file(relative, true)?;
        FileExt::lock_exclusive(&file)?;
        Ok(StoreLock(file))
    }

    fn recover_transfers(&self) -> io::Result<()> {
        let transfers = self.private.child(Path::new("transfers"), false)?;
        for entry in fs::read_dir(transfers.descriptor_path())? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(bucket) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".json"))
                .filter(|bucket| is_key_leaf(bucket))
            else {
                tracing::warn!("Leaving unrecognized Git transfer metadata untouched");
                continue;
            };
            let result = (|| {
                let file = self.lock_file(&allocation_lock(bucket), false)?;
                match FileExt::try_lock_exclusive(&file) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(()),
                    Err(error) => return Err(error),
                }
                self.reclaim_transfer(bucket, &StoreLock(file))
            })();
            if let Err(error) = result {
                tracing::warn!(bucket, %error, "Leaving unproven Git transfer untouched");
            }
        }
        Ok(())
    }

    /// Caller holds this bucket's exclusive allocation flock, not the volume
    /// lock. Only this metadata can authorize deleting a private stage.
    fn reclaim_transfer(&self, bucket: &str, lock: &StoreLock) -> io::Result<()> {
        let Some(intent) = read_json::<TransferIntent>(&self.private, &transfer_path(bucket))?
        else {
            return Ok(());
        };
        let volume_id = self.root.identity()?;
        if intent.version != 1
            || intent.bucket != bucket
            || bucket != key_leaf(&intent.endpoint_key)
            || intent.volume_identity != volume_id
            || intent.stage_identity.0 != volume_id.0
            || lock.identity()? != intent.allocation_identity
            || PinnedRoot::open_absolute_no_follow(self.root.path())?.identity()? != volume_id
        {
            return Err(invalid("Git transfer ownership proof changed"));
        }
        // A publisher may have acquired the bucket after startup's volume
        // scan. Only publication recovery may act on its completed stage.
        if read_json::<PendingPublish>(&self.private, &pending_path(bucket))?.is_some() {
            return Err(invalid("Git transfer awaits durable publication recovery"));
        }
        let stage = intent.stage_path();
        if let Some(identity) = self.private.directory_identity(&stage)? {
            if identity != intent.stage_identity
                || self
                    .root
                    .directory_identity(&self.layout(bucket).bare_relative())?
                    == Some(identity)
            {
                return Err(invalid("Git transfer stage inode changed"));
            }
            self.private
                .remove_private_dir_if_identity(&stage, identity)?;
        }
        // Make an absent stage durable before dropping its deletion authority.
        self.private
            .child(Path::new("staging"), false)?
            .sync_directory()?;
        self.retire_transfer(bucket)
    }

    fn retire_transfer(&self, bucket: &str) -> io::Result<()> {
        let parent = self.private.child(Path::new("transfers"), false)?;
        parent.remove_regular(Path::new(&format!("{bucket}.json")))?;
        parent.sync_directory()
    }

    fn layout(&self, bucket: &str) -> RepoLayout {
        RepoLayout {
            root: self.root.path().to_owned(),
            bucket: bucket.into(),
        }
    }

    fn refresh(&self) -> io::Result<Index> {
        let index = self.scan(true)?;
        *self
            .index
            .write()
            .map_err(|_| invalid("Git store index is unavailable"))? = index.clone();
        Ok(index)
    }

    /// Fast, side-effect-free reservation hint. Does not read Git metadata or
    /// wait for clone or process locks. A changed selection aborts the spawn
    /// rather than moving its promised cwd.
    pub fn provisional(&self, binding: &RepoBinding) -> io::Result<RepoLayout> {
        let index = self
            .index
            .try_read()
            .map_err(|_| invalid("Git store index is busy"))?;
        self.select_layout(&index, binding)
    }

    fn select_layout(&self, index: &Index, binding: &RepoBinding) -> io::Result<RepoLayout> {
        let key = binding.endpoint_key();
        if let Some(bucket) = index.select(key)? {
            return Ok(self.layout(bucket));
        }
        let bucket = key_leaf(key);
        if index.quarantined.contains(&bucket) {
            return Err(invalid("Git store destination is quarantined"));
        }
        Ok(self.layout(&bucket))
    }

    pub fn lookup(&self, binding: &RepoBinding) -> io::Result<Option<ResolvedRepo>> {
        let layout = self.provisional(binding)?;
        self.lookup_layout(&layout, binding)
    }

    pub(crate) fn lookup_inventory(
        &self,
        binding: &RepoBinding,
    ) -> io::Result<Option<ResolvedRepo>> {
        let resolved = self.lookup(binding)?;
        if let Some(repo) = &resolved {
            // An incomplete inventory must refuse listing without quarantining
            // an otherwise verified store for individual operations.
            self.validate_registrations(&repo.layout, &repo.bare, &repo.marker)?;
        }
        Ok(resolved)
    }

    /// Resolve a checked-out physical bucket, not an endpoint query. Useful
    /// for proven path-only inventory/cleanup; never authorize from this
    /// alone without the separate workspace/owner witness.
    pub fn lookup_bucket(&self, bucket: &str) -> io::Result<Option<ResolvedRepo>> {
        validate_bucket(bucket)?;
        if self.quarantine_marker(bucket)?.is_some() {
            return Err(invalid("Git store bucket is quarantined"));
        }
        let marker = self.owner_marker(bucket)?;
        let Some(marker) = marker else {
            if self
                .root
                .directory_identity(&self.layout(bucket).bare_relative())?
                .is_some()
            {
                return Err(invalid("Git store has no verified ownership proof"));
            }
            return Ok(None);
        };
        let binding = marker_binding(&marker)?;
        let layout = self.provisional(&binding)?;
        if layout.bucket != bucket {
            return Err(invalid("Git store bucket differs from the indexed owner"));
        }
        self.lookup_layout(&layout, &binding)
    }

    pub(super) fn prove_prune_store(
        &self,
        bucket: &str,
        budget: &super::PruneBudget,
    ) -> io::Result<PruneStore> {
        budget.check()?;
        validate_bucket(bucket)?;
        let lock = self.private.open_regular(Path::new("volume.lock"))?;
        FileExt::try_lock_shared(&lock)?;
        let volume_lock = StoreLock(lock);
        let marker = self
            .owner_marker(bucket)?
            .ok_or_else(|| invalid("Git store has no verified ownership proof"))?;
        if self.quarantine_marker(bucket)?.is_some()
            || self
                .index
                .try_read()
                .map_err(|_| invalid("Git store index is busy"))?
                .select(&marker.endpoint_key)?
                != Some(bucket)
        {
            return Err(invalid("Git store bucket differs from the indexed owner"));
        }
        let layout = self.layout(bucket);
        let bare = self.root.child(&layout.bare_relative(), false)?;
        self.check_marker_identity(&layout, &bare, &marker)?;
        budget.entering_proof();
        if sole_origin_with_bound(&bare, || budget.read_time())? != marker.origin_url {
            return Err(invalid("Git store origin changed"));
        }
        self.validate_registrations_with(
            &layout,
            &bare,
            &marker,
            RegistrationScope::Inventory,
            || budget.check(),
        )?;
        budget.check()?;
        Ok(PruneStore {
            resolved: ResolvedRepo {
                layout,
                bare,
                marker,
            },
            _volume_lock: volume_lock,
        })
    }

    pub(super) fn check_prune_store(&self, store: &PruneStore) -> io::Result<()> {
        let ResolvedRepo {
            layout,
            bare,
            marker,
        } = &store.resolved;
        if self.quarantine_marker(layout.bucket())?.is_some()
            || self.owner_marker(layout.bucket())?.as_ref() != Some(marker)
        {
            return Err(invalid("Git store owner changed during prune"));
        }
        self.check_marker_identity(layout, bare, marker)
    }

    fn lookup_layout(
        &self,
        layout: &RepoLayout,
        binding: &RepoBinding,
    ) -> io::Result<Option<ResolvedRepo>> {
        if self.quarantine_marker(layout.bucket())?.is_some() {
            return Err(invalid("Git store bucket is quarantined"));
        }
        let Some(marker) = self.owner_marker(layout.bucket())? else {
            if self
                .root
                .directory_identity(&layout.bare_relative())?
                .is_some()
                || self
                    .root
                    .directory_identity(&Path::new("worktrees").join(layout.bucket()))?
                    .is_some()
            {
                return Err(invalid("Git store has no verified ownership proof"));
            }
            return Ok(None);
        };
        if marker.endpoint_key != binding.endpoint_key() || marker.owner != *binding.owner() {
            return Err(invalid(
                "Git store owner differs from the exact repository authority",
            ));
        }
        let bare = self.root.child(&layout.bare_relative(), false)?;
        let validate = || {
            self.check_marker(layout, &bare, &marker)?;
            self.validate_registrations_with(
                layout,
                &bare,
                &marker,
                RegistrationScope::Individual,
                || Ok(()),
            )
            .map(|_| ())
        };
        if let Err(error) = validate() {
            // Only a confirmed conflicting structural witness is durable;
            // transient I/O errors deny access without rewriting authority.
            if error.kind() == io::ErrorKind::InvalidData {
                self.quarantine_conflict(&marker, &bare, binding.endpoint_key())?;
            }
            return Err(error);
        }
        Ok(Some(ResolvedRepo {
            layout: layout.clone(),
            bare,
            marker,
        }))
    }

    /// Staged publication. `initialize` must only clone into the provided
    /// empty directory in-process, with this binding's exact route and
    /// credential. The per-bucket allocation flock is the exclusive writer
    /// lease; unrelated buckets can still resolve while network I/O runs.
    pub fn initialize(
        &self,
        expected: &RepoLayout,
        binding: &RepoBinding,
        initialize: impl FnOnce(&PinnedRoot) -> Result<(), WorktreeCliError>,
    ) -> Result<ResolvedRepo, WorktreeCliError> {
        self.initialize_inner(expected, binding, initialize)
    }

    fn initialize_inner(
        &self,
        expected: &RepoLayout,
        binding: &RepoBinding,
        initialize: impl FnOnce(&PinnedRoot) -> Result<(), WorktreeCliError>,
    ) -> Result<ResolvedRepo, WorktreeCliError> {
        fn fs_error(e: io::Error) -> WorktreeCliError {
            WorktreeCliError::CommandFailed(format!("Git store admission: {e}"))
        }
        validate_bucket(expected.bucket()).map_err(fs_error)?;
        let bucket = expected.bucket();
        let bucket_lock = self.lock(&allocation_lock(bucket)).map_err(fs_error)?;
        let existing = {
            let _lock = self.lock("volume.lock").map_err(fs_error)?;
            let index = self.refresh().map_err(fs_error)?;
            if self.select_layout(&index, binding).map_err(fs_error)? != *expected {
                return Err(fs_error(invalid(
                    "Git store path changed since reservation",
                )));
            }
            self.lookup_layout(expected, binding).map_err(fs_error)?
        };
        if is_key_leaf(bucket) {
            self.reclaim_transfer(bucket, &bucket_lock)
                .map_err(fs_error)?;
        }
        if let Some(store) = existing {
            return Ok(store);
        }
        if bucket != key_leaf(binding.endpoint_key()) {
            return Err(fs_error(invalid(
                "legacy Git store cannot be created or replaced",
            )));
        }
        let nonce = uuid::Uuid::new_v4();
        let staging = self
            .private
            .child(Path::new("staging"), false)
            .map_err(fs_error)?;
        let stage_name = format!("{bucket}-{nonce}");
        fs::create_dir(staging.descriptor_path().join(&stage_name)).map_err(fs_error)?;
        let staged = staging
            .child(Path::new(&stage_name), false)
            .map_err(fs_error)?;
        let stage_inode = staged.identity().map_err(fs_error)?;
        let volume_id = self.root.identity().map_err(fs_error)?;
        if stage_inode.0 != volume_id.0 {
            return Err(fs_error(invalid(
                "Git transfer stage is outside its volume device",
            )));
        }
        let transfer = TransferIntent {
            version: 1,
            bucket: bucket.into(),
            endpoint_key: binding.endpoint_key().into(),
            nonce,
            volume_identity: volume_id,
            stage_identity: stage_inode,
            allocation_identity: bucket_lock.identity().map_err(fs_error)?,
        };
        let stage_relative = transfer.stage_path();
        // A crash before this durable intent leaves at most an empty stage.
        // Do not invoke the transfer until both names and the proof are synced.
        bucket_lock.0.sync_all().map_err(fs_error)?;
        staging.sync_directory().map_err(fs_error)?;
        write_json(&self.private, &transfer_path(bucket), &transfer).map_err(fs_error)?;
        self.private
            .child(Path::new("transfers"), false)
            .and_then(|parent| parent.sync_directory())
            .map_err(fs_error)?;
        self.private
            .child(Path::new("allocations"), false)
            .and_then(|parent| parent.sync_directory())
            .map_err(fs_error)?;
        self.private.sync_directory().map_err(fs_error)?;
        self.root.sync_directory().map_err(fs_error)?;
        if let Err(error) = initialize(&staged) {
            self.reclaim_transfer(bucket, &bucket_lock)
                .map_err(fs_error)?;
            return Err(error);
        }
        let origin_url = sole_origin(&staged).map_err(fs_error)?;
        if origin_url != binding.endpoint() {
            return Err(fs_error(invalid(
                "new Git store origin differs from the exact verified endpoint",
            )));
        }
        let marker = StoreOwnerMarker {
            version: 1,
            bucket: expected.bucket().into(),
            legacy: false,
            endpoint_key: binding.endpoint_key().into(),
            origin_url,
            owner: binding.owner().clone(),
            volume_identity: volume_id,
            bare_identity: stage_inode,
        };
        let _lock = self.lock("volume.lock").map_err(fs_error)?;
        let index = self.refresh().map_err(fs_error)?;
        if self.select_layout(&index, binding).map_err(fs_error)? != *expected
            || self
                .lookup_layout(expected, binding)
                .map_err(fs_error)?
                .is_some()
        {
            return Err(fs_error(invalid(
                "Git store became occupied before publication",
            )));
        }
        File::open(staged.descriptor_path())
            .and_then(|f| f.sync_all())
            .map_err(fs_error)?;
        // Persist an exact, recoverable rename intent before either namespace
        // changes. Startup can finish only this inode, never initialize a
        // substitute for a partially published directory.
        let pending_path = pending_path(bucket);
        write_json(
            &self.private,
            &pending_path,
            &PendingPublish {
                staged: stage_relative,
                marker: marker.clone(),
            },
        )
        .map_err(fs_error)?;
        staging.sync_directory().map_err(fs_error)?;
        self.finish_publish(&pending_path, &marker.bucket)
            .map_err(fs_error)?;
        self.retire_transfer(bucket).map_err(fs_error)?;
        self.refresh().map_err(fs_error)?;
        self.lookup_layout(expected, binding)
            .map_err(fs_error)?
            .ok_or_else(|| fs_error(invalid("published Git store is missing")))
    }

    fn finish_publish(&self, pending_path: &Path, bucket: &str) -> io::Result<()> {
        let pending: PendingPublish = read_json(&self.private, pending_path)?
            .ok_or_else(|| invalid("missing Git store publication proof"))?;
        let marker = pending.marker;
        let binding = marker_binding(&marker)?;
        let layout = self.layout(bucket);
        if marker.bucket != bucket
            || marker.legacy
            || marker.volume_identity != self.root.identity()?
            || bucket != key_leaf(binding.endpoint_key())
            || pending.staged.parent() != Some(Path::new("staging"))
            || !pending
                .staged
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(bucket))
        {
            return Err(invalid("invalid Git store publication proof"));
        }
        if self.quarantine_marker(bucket)?.is_some() {
            return Err(invalid("cannot publish a quarantined Git store"));
        }
        let destination = self.root.directory_identity(&layout.bare_relative())?;
        let staged = self.private.directory_identity(&pending.staged)?;
        match (destination, staged) {
            (Some(current), None) if current == marker.bare_identity => {}
            (None, Some(current)) if current == marker.bare_identity => {
                let staged = self.private.child(&pending.staged, false)?;
                if sole_origin(&staged)? != marker.origin_url {
                    return Err(invalid("staged Git store origin changed"));
                }
                // POSIX locking excludes other publishers. On Linux the rename
                // itself additionally refuses replacement at the destination.
                let source = self.private.descriptor_path().join(&pending.staged);
                let destination = self.root.descriptor_path().join(layout.bare_relative());
                #[cfg(target_os = "linux")]
                rustix::fs::renameat_with(
                    rustix::fs::CWD,
                    source,
                    rustix::fs::CWD,
                    destination,
                    rustix::fs::RenameFlags::NOREPLACE,
                )?;
                #[cfg(not(target_os = "linux"))]
                fs::rename(source, destination)?;
            }
            _ => return Err(invalid("Git store publication inode changed")),
        }
        File::open(self.root.descriptor_path())?.sync_all()?;
        File::open(self.private.descriptor_path().join("staging"))?.sync_all()?;
        let bare = self.root.child(&layout.bare_relative(), false)?;
        self.check_marker(&layout, &bare, &marker)?;
        if self.owner_marker(bucket)?.is_some_and(|old| old != marker) {
            return Err(invalid(
                "unrelated Git store owner marker would be replaced",
            ));
        }
        write_json(&self.private, &owner_path(bucket), &marker)?;
        self.private
            .child(Path::new("owners"), false)?
            .sync_directory()?;
        self.private.remove_regular(pending_path)?;
        File::open(self.private.descriptor_path().join("staging"))?.sync_all()
    }

    fn scan(&self, repair: bool) -> io::Result<Index> {
        let mut index = Index::default();
        let pending = metadata_buckets(&self.private, "staging", true)?;
        if !repair && !pending.is_empty() {
            return Err(invalid("Git store publication is incomplete"));
        }
        for bucket in pending {
            // Refuse the entire volume if an interrupted publication cannot be
            // resolved; it may reserve an otherwise unknown alias.
            self.finish_publish(&pending_path(&bucket), &bucket)?;
        }
        for bucket in metadata_buckets(&self.private, "quarantine", false)? {
            let marker = self
                .quarantine_marker(&bucket)?
                .ok_or_else(|| invalid("missing quarantine marker"))?;
            index.quarantined.insert(bucket.clone());
            if marker.endpoint_keys.is_empty() {
                index.unproven.insert(bucket.clone());
            }
            for endpoint in marker.endpoint_keys {
                index.reserve(endpoint, &bucket);
            }
        }
        let mut marked = BTreeSet::new();
        for bucket in metadata_buckets(&self.private, "owners", false)? {
            let marker = self
                .owner_marker(&bucket)?
                .ok_or_else(|| invalid("missing Git store owner marker"))?;
            marked.insert(bucket.clone());
            index.reserve(marker.endpoint_key, &bucket);
        }
        let mut inspected = BTreeSet::new();
        for entry in fs::read_dir(self.root.descriptor_path())? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                if name.as_encoded_bytes().ends_with(b".git") {
                    return Err(invalid("Git store bucket name is not UTF-8"));
                }
                continue;
            };
            let Some(bucket) = name.strip_suffix(".git") else {
                continue;
            };
            validate_bucket(bucket)?;
            inspected.insert(bucket.to_owned());
            let layout = self.layout(bucket);
            let bare = match self.root.child(&layout.bare_relative(), false) {
                Ok(bare) => bare,
                Err(_) if index.quarantined.contains(bucket) => continue,
                Err(_) if !marked.contains(bucket) => {
                    index.unproven.insert(bucket.into());
                    index.quarantined.insert(bucket.into());
                    continue;
                }
                Err(error) => return Err(error),
            };
            let origin_url = match sole_origin(&bare) {
                Ok(url) => url,
                Err(_) if index.quarantined.contains(bucket) => continue,
                Err(error)
                    if error.kind() == io::ErrorKind::InvalidData && marked.contains(bucket) =>
                {
                    let marker = self.owner_marker(bucket)?.unwrap();
                    let keys = BTreeSet::from([marker.endpoint_key]);
                    if repair {
                        self.write_quarantine(bucket, keys.clone())?;
                    }
                    index.quarantined.insert(bucket.into());
                    index.unproven.insert(bucket.into());
                    continue;
                }
                Err(_) if !marked.contains(bucket) => {
                    index.unproven.insert(bucket.into());
                    index.quarantined.insert(bucket.into());
                    continue;
                }
                Err(error) => return Err(error),
            };
            let key = stored_endpoint_key(&origin_url)?;
            index.reserve(key.clone(), bucket);
            if let Some(marker) = self.owner_marker(bucket)? {
                if marker.endpoint_key != key || self.check_marker(&layout, &bare, &marker).is_err()
                {
                    if repair {
                        self.quarantine_conflict(&marker, &bare, &key)?;
                    }
                    index.quarantined.insert(bucket.into());
                }
            } else if bucket.starts_with(KEY_PREFIX) {
                if repair {
                    self.write_quarantine(bucket, BTreeSet::from([key]))?;
                }
                index.quarantined.insert(bucket.into());
            }
        }
        for missing in marked.difference(&inspected) {
            index.quarantined.insert(missing.clone());
        }
        if let Some(worktrees) = optional_dir(&self.root, Path::new("worktrees"))? {
            for entry in fs::read_dir(worktrees.descriptor_path())? {
                let entry = entry?;
                let bucket = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| invalid("worktree bucket name is not UTF-8"))?;
                validate_bucket(&bucket)?;
                if !entry.file_type()?.is_dir() {
                    return Err(invalid("unconfined worktree bucket"));
                }
                if !inspected.contains(&bucket) && !marked.contains(&bucket) {
                    index.unproven.insert(bucket);
                }
            }
        }
        if repair {
            for bucket in index.quarantined.clone() {
                let Some(q) = self.quarantine_marker(&bucket)? else {
                    continue;
                };
                let Some(marker) = q.displaced else { continue };
                if marker.bucket == bucket
                    && q.endpoint_keys == BTreeSet::from([marker.endpoint_key.clone()])
                    && index.by_endpoint.get(&marker.endpoint_key)
                        == Some(&BTreeSet::from([bucket.clone()]))
                    && self.restored(&marker)?
                {
                    index.quarantined.remove(&bucket);
                }
            }
        }
        Ok(index)
    }

    fn restored(&self, marker: &StoreOwnerMarker) -> io::Result<bool> {
        let _lock = self.lock("quarantine.lock")?;
        let bucket = &marker.bucket;
        let layout = self.layout(bucket);
        if self
            .quarantine_marker(bucket)?
            .and_then(|q| q.displaced)
            .as_ref()
            != Some(marker)
            || self.owner_marker(bucket)?.as_ref() != Some(marker)
        {
            return Ok(false);
        }
        let Ok(bare) = self.root.child(&layout.bare_relative(), false) else {
            return Ok(false);
        };
        if self.check_marker(&layout, &bare, marker).is_err()
            || self.validate_registrations(&layout, &bare, marker).is_err()
        {
            return Ok(false);
        }
        self.private.remove_regular(&quarantine_path(bucket))?;
        self.private
            .child(Path::new("quarantine"), false)?
            .sync_directory()?;
        Ok(true)
    }

    fn owner_marker(&self, bucket: &str) -> io::Result<Option<StoreOwnerMarker>> {
        let marker: Option<StoreOwnerMarker> = read_json(&self.private, &owner_path(bucket))?;
        if let Some(marker) = &marker {
            let binding = marker_binding(marker)?;
            if marker.version != 1
                || marker.bucket != bucket
                || marker.endpoint_key != binding.endpoint_key()
                || (!marker.legacy && bucket != key_leaf(&marker.endpoint_key))
            {
                return Err(invalid("invalid Git store owner marker"));
            }
        }
        Ok(marker)
    }

    fn quarantine_marker(&self, bucket: &str) -> io::Result<Option<QuarantineMarker>> {
        let marker: Option<QuarantineMarker> = read_json(&self.private, &quarantine_path(bucket))?;
        if marker
            .as_ref()
            .is_some_and(|m| m.version != 1 || m.bucket != bucket)
        {
            return Err(invalid("invalid Git store quarantine marker"));
        }
        Ok(marker)
    }

    fn quarantine_conflict(
        &self,
        marker: &StoreOwnerMarker,
        bare: &PinnedRoot,
        key: &str,
    ) -> io::Result<()> {
        let displaced = (marker.bare_identity != bare.identity()?
            && marker.volume_identity == self.root.identity()?
            && marker.endpoint_key == key
            && sole_origin(bare).is_ok_and(|url| url == marker.origin_url))
        .then(|| marker.clone());
        self.record_quarantine(
            &marker.bucket,
            BTreeSet::from([key.into(), marker.endpoint_key.clone()]),
            displaced,
        )
    }

    fn write_quarantine(&self, bucket: &str, keys: BTreeSet<String>) -> io::Result<()> {
        self.record_quarantine(bucket, keys, None)
    }

    fn record_quarantine(
        &self,
        bucket: &str,
        mut keys: BTreeSet<String>,
        mut displaced: Option<StoreOwnerMarker>,
    ) -> io::Result<()> {
        let _lock = self.lock("quarantine.lock")?;
        if let Some(existing) = self.quarantine_marker(bucket)? {
            if existing.displaced != displaced {
                displaced = None;
            }
            keys.extend(existing.endpoint_keys);
        }
        write_json(
            &self.private,
            &quarantine_path(bucket),
            &QuarantineMarker {
                displaced,
                version: 1,
                bucket: bucket.into(),
                endpoint_keys: keys,
            },
        )
    }

    pub fn quarantine_offline(
        root: PinnedRoot,
        bucket: &str,
        repo_urls: &[String],
    ) -> io::Result<()> {
        validate_bucket(bucket)?;
        let keys = repo_urls
            .iter()
            .map(|s| effective_git_endpoint(s).and_then(|s| endpoint_key(&s)))
            .collect::<io::Result<_>>()?;
        // A broken volume may not pass the normal scan. Offline quarantine
        // must still record the operator's negative evidence without access.
        let store = Self::open_metadata(root)?;
        let _lock = store.lock("volume.lock")?;
        store.write_quarantine(bucket, keys)
    }

    /// Offline only: the operator must already have independently verified
    /// historical continuity. This operation checks and pins the corresponding
    /// physical v35 store; it does not infer that history from current origin.
    pub fn record_legacy_offline(
        &self,
        bucket: &str,
        binding: &RepoBinding,
        frozen_repo_url: &str,
    ) -> io::Result<LegacyPreflightResult> {
        let _lock = self.lock("volume.lock")?;
        let (candidate, worktree_paths) =
            self.legacy_candidate(bucket, binding, Some(frozen_repo_url))?;
        let marker = candidate.marker;
        write_json(&self.private, &owner_path(bucket), &marker)?;
        self.refresh()?;
        Ok(LegacyPreflightResult {
            marker,
            worktree_paths,
        })
    }

    /// Without a frozen URL the stored origin must itself be a canonical v35
    /// spelling of the verified endpoint.
    fn legacy_candidate(
        &self,
        bucket: &str,
        binding: &RepoBinding,
        frozen_repo_url: Option<&str>,
    ) -> io::Result<(ResolvedRepo, Vec<PathBuf>)> {
        validate_bucket(bucket)?;
        if bucket.starts_with(KEY_PREFIX) {
            return Err(invalid("a keyed Git store cannot be adopted as legacy"));
        }
        let index = self.refresh()?;
        if index.select(binding.endpoint_key())? != Some(bucket) {
            return Err(invalid(
                "legacy bucket does not uniquely own the verified endpoint",
            ));
        }
        let layout = self.layout(bucket);
        let bare = self.root.child(&layout.bare_relative(), false)?;
        let origin_url = sole_origin(&bare)?;
        let frozen_differs = match frozen_repo_url {
            Some(url) => effective_git_endpoint(url)? != binding.endpoint(),
            None => false,
        };
        if stored_endpoint_key(&origin_url)? != binding.endpoint_key()
            || origin_url != legacy_origin_spelling(frozen_repo_url.unwrap_or(&origin_url))?
            || frozen_differs
        {
            return Err(invalid(
                "legacy origin differs from the exact frozen spelling or verified endpoint",
            ));
        }
        let marker = StoreOwnerMarker {
            version: 1,
            bucket: bucket.into(),
            legacy: true,
            endpoint_key: binding.endpoint_key().into(),
            origin_url,
            owner: binding.owner().clone(),
            volume_identity: self.root.identity()?,
            bare_identity: bare.identity()?,
        };
        if self.owner_marker(bucket)?.is_some_and(|old| old != marker) {
            return Err(invalid(
                "cannot change the recorded owner of a legacy Git store",
            ));
        }
        // Work without a parked checkout attests no sibling, so it needs only
        // the registration proof an ordinary lookup of a marked store needs.
        let scope = if frozen_repo_url.is_some() {
            RegistrationScope::Inventory
        } else {
            RegistrationScope::Individual
        };
        let worktree_paths =
            self.validate_registrations_with(&layout, &bare, &marker, scope, || Ok(()))?;
        Ok((
            ResolvedRepo {
                layout,
                bare,
                marker,
            },
            worktree_paths,
        ))
    }

    /// Whether an existing store has no owner marker, so work without a parked
    /// checkout has to claim it. An absent or marked store needs no claim.
    pub(crate) fn needs_claim(&self, layout: &RepoLayout) -> io::Result<bool> {
        let bucket = layout.bucket();
        Ok(!bucket.starts_with(KEY_PREFIX)
            && self.owner_marker(bucket)?.is_none()
            && self
                .root
                .directory_identity(&layout.bare_relative())?
                .is_some())
    }

    /// Claim an existing unmarked store for work that has no parked checkout to
    /// attest it, keeping its paths, checkouts and branches. The caller holds
    /// the physical bucket guard; the clone runs outside the volume lock.
    pub(crate) fn adopt_unmarked(
        &self,
        layout: &RepoLayout,
        binding: &RepoBinding,
        transport: &super::RepoTransport,
        preparation: &super::Preparation,
    ) -> Result<(), WorktreeCliError> {
        let refused = |error: io::Error| {
            WorktreeCliError::CommandFailed(format!("Git store admission: {error}"))
        };
        let bucket = layout.bucket();
        if !self.needs_claim(layout).map_err(refused)? {
            return Ok(());
        }
        let resolve = || -> io::Result<_> {
            let lock = self.lock("volume.lock")?;
            let (repo, _) = self.legacy_candidate(bucket, binding, None)?;
            if super::normalize_repo_name(&repo.marker.origin_url) != bucket {
                return Err(invalid("unexpected legacy checkout bucket"));
            }
            Ok((repo, lock))
        };
        let candidate = resolve().map_err(refused)?.0;
        let fresh = tempfile::tempdir().map_err(refused)?;
        let destination = PinnedRoot::admit(fresh.path(), false).map_err(refused)?;
        transport.clone_into(
            &destination,
            crate::git_transport::SPAWN_NETWORK_RETRY,
            Some(preparation),
        )?;
        let (checked, _lock) = resolve().map_err(refused)?;
        if candidate.marker != checked.marker {
            return Err(refused(invalid(
                "legacy Git store changed during verification",
            )));
        }
        verify_published_ancestry(&checked.bare, &destination, preparation)
            .map_err(|error| refused(io::Error::other(error)))?;
        if !preparation.control.active() {
            return Err(refused(invalid("legacy verification cancelled")));
        }
        write_json(&self.private, &owner_path(bucket), checked.marker()).map_err(refused)?;
        self.refresh().map_err(refused)?;
        Ok(())
    }

    /// The caller holds the physical bucket guard. Network verification
    /// runs outside the short volume metadata transaction.
    pub(crate) fn adopt_parked(
        &self,
        layout: &RepoLayout,
        binding: &RepoBinding,
        park: &crate::types::LegacyPark,
        transport: &super::RepoTransport,
        preparation: &super::Preparation,
        mut verify: impl FnMut(&ResolvedRepo, bool) -> io::Result<()>,
    ) -> crate::types::Result<()> {
        let bucket = layout.bucket();
        let frozen = &park.frozen_repo_url;
        if effective_git_endpoint(frozen)? != binding.endpoint() {
            return Err(invalid("legacy repository endpoint changed").into());
        }
        let marked = self.owner_marker(bucket)?.is_some();
        if marked
            && park
                .local_branch
                .as_ref()
                .is_none_or(|b| b.head_sha.is_some())
        {
            if park.local_branch.is_some() {
                let found = self
                    .lookup(binding)?
                    .ok_or_else(|| invalid("missing parked Git store"))?;
                verify(&found, true)?;
            }
            return Ok(());
        }
        if super::normalize_repo_name(frozen) != bucket {
            return Err(invalid("unexpected legacy checkout bucket").into());
        }
        // The bucket lease covers both checks. Only adoption needs a
        // volume-wide inventory and the lock through marker publication.
        let resolve = || -> io::Result<_> {
            if marked {
                let found = self
                    .lookup(binding)?
                    .filter(|repo| repo.layout.bucket() == bucket)
                    .ok_or_else(|| invalid("missing parked Git store"))?;
                Ok((found, Vec::new(), None))
            } else {
                let lock = self.lock("volume.lock")?;
                let (repo, paths) = self.legacy_candidate(bucket, binding, Some(frozen))?;
                Ok((repo, paths, Some(lock)))
            }
        };
        let candidate = resolve()?.0;
        verify(&candidate, marked)?;
        let tip = park
            .local_branch
            .as_ref()
            .map(|b| assigned_tip(&park.worktree_path, &b.branch))
            .transpose()?;
        let fresh = tempfile::tempdir()?;
        let destination = PinnedRoot::admit(fresh.path(), false)?;
        transport.clone_into(
            &destination,
            crate::git_transport::SPAWN_NETWORK_RETRY,
            Some(preparation),
        )?;
        let (checked, paths, _lock) = resolve()?;
        if candidate.marker != checked.marker {
            return Err(invalid("legacy Git store changed during verification").into());
        }
        verify(&checked, marked)?;
        verify_legacy_history(
            &checked.bare,
            &destination,
            &paths,
            park,
            preparation,
            marked,
        )
        .map_err(|_| invalid("unverified legacy Git history or branch"))?;
        verify(&checked, marked)?;
        if tip
            != park
                .local_branch
                .as_ref()
                .map(|b| assigned_tip(&park.worktree_path, &b.branch))
                .transpose()?
        {
            return Err(invalid("legacy branch moved during verification").into());
        }
        if !preparation.control.active() {
            return Err(invalid("legacy verification cancelled").into());
        }
        if marked {
            return Ok(());
        }
        write_json(&self.private, &owner_path(bucket), checked.marker())?;
        self.refresh()?;
        Ok(())
    }

    fn check_marker(
        &self,
        layout: &RepoLayout,
        bare: &PinnedRoot,
        marker: &StoreOwnerMarker,
    ) -> io::Result<()> {
        self.check_marker_identity(layout, bare, marker)?;
        if sole_origin(bare)? != marker.origin_url {
            return Err(invalid("Git store origin changed"));
        }
        Ok(())
    }

    fn check_marker_identity(
        &self,
        layout: &RepoLayout,
        bare: &PinnedRoot,
        marker: &StoreOwnerMarker,
    ) -> io::Result<()> {
        if marker.bucket != layout.bucket
            || PinnedRoot::open_absolute_no_follow(self.root.path())?.identity()?
                != marker.volume_identity
            || marker.volume_identity != self.root.identity()?
            || marker.bare_identity != bare.identity()?
            || self.root.directory_identity(&layout.bare_relative())? != Some(marker.bare_identity)
        {
            return Err(invalid(
                "Git store origin or pinned directory identity changed",
            ));
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PendingPublish {
    staged: PathBuf,
    marker: StoreOwnerMarker,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TransferIntent {
    version: u8,
    bucket: String,
    endpoint_key: String,
    nonce: uuid::Uuid,
    volume_identity: Inode,
    stage_identity: Inode,
    allocation_identity: Inode,
}

impl TransferIntent {
    fn stage_path(&self) -> PathBuf {
        Path::new("staging").join(format!("{}-{}", self.bucket, self.nonce))
    }
}

fn allocation_lock(bucket: &str) -> String {
    format!("allocations/{bucket}.lock")
}

fn transfer_path(bucket: &str) -> PathBuf {
    Path::new("transfers").join(format!("{bucket}.json"))
}

fn pending_path(bucket: &str) -> PathBuf {
    Path::new("staging").join(format!("{bucket}.json"))
}

fn owner_path(bucket: &str) -> PathBuf {
    Path::new("owners").join(format!("{bucket}.json"))
}

fn quarantine_path(bucket: &str) -> PathBuf {
    Path::new("quarantine").join(format!("{bucket}.json"))
}

fn metadata_buckets(private: &PinnedRoot, dirname: &str, stages: bool) -> io::Result<Vec<String>> {
    let dir = private.child(Path::new(dirname), false)?;
    let mut buckets = vec![];
    for entry in fs::read_dir(dir.descriptor_path())? {
        let entry = entry?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| invalid("Git store metadata name is not UTF-8"))?;
        let Some(bucket) = name.strip_suffix(".json") else {
            if stages && entry.file_type()?.is_dir()
                || name.starts_with(".unc-") && name.ends_with(".tmp")
            {
                continue;
            }
            return Err(invalid("unknown Git store metadata entry"));
        };
        validate_bucket(bucket)?;
        buckets.push(bucket.to_owned());
    }
    Ok(buckets)
}

fn marker_binding(marker: &StoreOwnerMarker) -> io::Result<RepoBinding> {
    if marker.origin_url.starts_with('/') && marker.owner.forge_origin == "local" {
        return RepoBinding::local(Path::new(&marker.origin_url));
    }
    RepoBinding::new(
        &marker.origin_url,
        marker.owner.provider,
        &marker.owner.forge_origin,
        &marker.owner.repository_id,
    )
}

fn stored_endpoint_key(origin: &str) -> io::Result<String> {
    // The local path branch supports controlled Git fixtures. The runtime
    // requires an HTTPS origin for network repositories: HTTP is an input
    // selection, never an on-disk credential or transport scheme.
    if !origin.starts_with('/') {
        let url = url::Url::parse(origin).map_err(|_| invalid("invalid stored Git origin"))?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err(invalid("stored Git origin is not tokenless HTTPS"));
        }
    }
    endpoint_key(&effective_git_endpoint(origin)?)
}

fn read_json<T: serde::de::DeserializeOwned>(
    root: &PinnedRoot,
    rel: &Path,
) -> io::Result<Option<T>> {
    let Some(bytes) = read_regular(root, rel)? else {
        return Ok(None);
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| invalid("malformed Git store metadata"))
}

fn write_json(root: &PinnedRoot, rel: &Path, data: &impl Serialize) -> io::Result<()> {
    let bytes = serde_json::to_vec(data).map_err(io::Error::other)?;
    if bytes.len() as u64 > MAX_METADATA {
        return Err(invalid("Git store metadata exceeds its size bound"));
    }
    root.write_regular_atomic(rel, &bytes)
}

fn read_regular(root: &PinnedRoot, rel: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = match root.open_regular(rel) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut bytes = vec![];
    file.take(MAX_METADATA + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_METADATA {
        return Err(invalid("Git store metadata exceeds its size bound"));
    }
    Ok(Some(bytes))
}

fn optional_dir(root: &PinnedRoot, rel: &Path) -> io::Result<Option<PinnedRoot>> {
    match root.child(rel, false) {
        Ok(dir) => Ok(Some(dir)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn sole_origin(root: &PinnedRoot) -> io::Result<String> {
    sole_origin_with_bound(root, || Ok(LOCAL_GIT_TIMEOUT))
}

fn sole_origin_with_bound(
    root: &PinnedRoot,
    read_time: impl Fn() -> io::Result<std::time::Duration>,
) -> io::Result<String> {
    if read_regular(root, Path::new("HEAD"))?.is_none() {
        return Err(invalid("Git store has no HEAD"));
    }
    root.child(Path::new("objects"), false)?;
    root.child(Path::new("refs"), false)?;
    let config = Path::new("config");
    match root.open_regular(config) {
        Ok(file) if file.metadata()?.len() > MAX_GIT_CONFIG => {
            return Err(invalid("Git store config exceeds its size bound"));
        }
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Err(invalid("Git store has no local config"));
        }
        Err(e) => return Err(e),
    }
    let out = crate::sandbox::git_worktree_command(&root.descriptor_path())
        .args(["config", "--no-includes", "--null", "--file"])
        .arg(root.descriptor_path().join(config))
        .arg("--list")
        .pass_pinned_roots()
        .deadline_output(read_time()?)?;
    if !out.status.success() {
        return Err(invalid("cannot parse Git store local config"));
    }
    let config =
        std::str::from_utf8(&out.stdout).map_err(|_| invalid("non UTF-8 Git store config"))?;
    let mut origin = None;
    for entry in config.split_terminator('\0') {
        let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
        let key = key.to_ascii_lowercase();
        match key.as_str() {
            "remote.origin.url" if origin.is_none() => origin = Some(value),
            "remote.origin.url" | "remote.origin.pushurl" | "core.worktree" | "include.path" => {
                return Err(invalid(
                    "Git store has more than one or an indirect local origin",
                ));
            }
            _ if key.starts_with("includeif.") || key.starts_with("url.") => {
                return Err(invalid("Git store has an indirect local origin"));
            }
            _ => {}
        }
    }
    let origin = origin.ok_or_else(|| invalid("Git store has no local origin"))?;
    stored_endpoint_key(origin)?;
    Ok(origin.into())
}

impl RepoStore {
    /// Prove this checkout belongs to the exact resolved store and return its
    /// held descriptor. An absent pointer is never accepted on this path.
    pub fn verify_workspace(&self, store: &ResolvedRepo, path: &Path) -> io::Result<PinnedRoot> {
        self.verify_registration(store, path)
            .map(|(workspace, _)| workspace)
    }

    fn require_unlocked(registration: &PinnedRoot) -> io::Result<()> {
        match fs::symlink_metadata(registration.descriptor_path().join("locked")) {
            Ok(_) => Err(invalid("Git worktree registration is locked")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    pub(crate) fn verify_removable_workspace(
        &self,
        store: &ResolvedRepo,
        path: &Path,
    ) -> io::Result<PinnedRoot> {
        let (workspace, registration) = self.verify_registration(store, path)?;
        Self::require_unlocked(&registration)?;
        Ok(workspace)
    }

    fn verify_registration(
        &self,
        store: &ResolvedRepo,
        path: &Path,
    ) -> io::Result<(PinnedRoot, PinnedRoot)> {
        self.check_marker(&store.layout, &store.bare, &store.marker)?;
        if self.quarantine_marker(store.bucket())?.is_some() {
            return Err(invalid("Git store bucket is quarantined"));
        }
        let relative = self.workspace_relative(&store.layout, path)?;
        let workspace = self.root.child(&relative, false)?;
        let registration = self
            .read_checkout_pointer(&workspace)?
            .ok_or_else(|| invalid("workspace Git pointer is missing"))?;
        let expected = store.layout.bare_path().join("worktrees");
        let name = registration
            .strip_prefix(&expected)
            .map_err(|_| invalid("workspace points at a different Git store"))?;
        if name.components().count() != 1 {
            return Err(invalid("workspace Git registration is not confined"));
        }
        let registration = store
            .bare
            .child(&Path::new("worktrees").join(name), false)?;
        let target = self.registration_workspace(&store.layout, &registration)?;
        if target != relative {
            return Err(invalid("workspace registration is not reciprocal"));
        }
        self.verify_linked_claim(&relative, &store.marker)?;
        Ok((workspace, registration))
    }

    /// Remove only the reciprocal registration for this absent workspace.
    /// Global Git prune can discard an unrelated, partially unlinked checkout.
    /// The caller holds the same physical store lock used for checkout creation.
    pub fn prune_absent_workspace(&self, store: &ResolvedRepo, path: &Path) -> io::Result<()> {
        self.check_marker(&store.layout, &store.bare, &store.marker)?;
        if self.quarantine_marker(store.bucket())?.is_some() {
            return Err(invalid("Git store bucket is quarantined"));
        }
        let rel = self.workspace_relative(&store.layout, path)?;
        if self.root.directory_identity(&rel)?.is_some() {
            return Err(invalid(
                "workspace reappeared before Git registration cleanup",
            ));
        }
        let regs = optional_dir(&store.bare, Path::new("worktrees"))?;
        let matched = match &regs {
            Some(regs) => self.removal_registration(store, regs, &rel)?,
            None => None,
        };
        let mut proof = self.partial_unlink_proof(path)?;
        if let Some(proof) = proof.as_mut() {
            if proof.store != *store.marker() {
                return Err(invalid("partial unlink store changed"));
            }
            if let Some((_, identity)) = &matched {
                if proof
                    .registration_identity
                    .is_some_and(|id| id != *identity)
                {
                    return Err(invalid("registration changed before prune"));
                }
                // Bind a pre-upgrade witness before moving its registration.
                if proof.registration_identity.is_none() {
                    proof.registration_identity = Some(*identity);
                    write_json(&self.private, &partial_path(&rel), proof)?;
                    self.sync_partial_directory()?;
                }
            }
        }
        Self::stage_prune(
            store,
            &rel,
            regs,
            matched,
            proof.and_then(|p| p.registration_identity),
            "unc-worktree-pruned",
        )
    }

    fn removal_registration(
        &self,
        store: &ResolvedRepo,
        regs: &PinnedRoot,
        rel: &Path,
    ) -> io::Result<Option<(PathBuf, Inode)>> {
        let mut matched = None;
        for entry in fs::read_dir(regs.descriptor_path())? {
            let name = PathBuf::from(entry?.file_name());
            let registration = regs.child(&name, false)?;
            let target = self.registration_target(&store.layout, &registration)?;
            if self.is_foreign(&store.layout, &target)?
                || self.workspace_relative(&store.layout, &target)? != rel
            {
                continue;
            }
            if matched.is_some() {
                return Err(invalid("duplicate checkout registration"));
            }
            Self::require_unlocked(&registration)?;
            matched = Some((name, registration.identity()?));
        }
        Ok(matched)
    }

    /// Take exact pre-unlink evidence while the original checkout and Git
    /// link are both still pinned. The caller must hold its execution claim
    /// and resolved physical store lock and must retain the witness until
    /// the authorized cleanup no longer needs it.
    pub fn record_pre_unlink(
        &self,
        store: &ResolvedRepo,
        workspace: &Path,
        agent_id: &str,
        execution_generation: u64,
        spawn_incarnation_id: uuid::Uuid,
    ) -> io::Result<PartialUnlinkProof> {
        let relative = self.workspace_relative(&store.layout, workspace)?;
        if path_owner(&relative) != Some(agent_id) {
            return Err(invalid("pre-unlink owner does not name this workspace"));
        }
        let (pinned, registration) = self.verify_registration(store, workspace)?;
        Self::require_unlocked(&registration)?;
        let proof = PartialUnlinkProof {
            registration_identity: Some(registration.identity()?),
            version: 1,
            agent_id: agent_id.into(),
            execution_generation,
            spawn_incarnation_id,
            workspace_relative: relative,
            workspace_identity: pinned.identity()?,
            store: store.marker.clone(),
        };
        let path = partial_path(&proof.workspace_relative);
        let old: Option<PartialUnlinkProof> = read_json(&self.private, &path)?;
        if old.as_ref().is_some_and(|p| p != &proof) {
            return Err(invalid(
                "different pre-unlink proof already owns the workspace",
            ));
        }
        write_json(&self.private, &path, &proof)?;
        self.sync_partial_directory()?;
        self.private.sync_directory()?;
        Ok(proof)
    }

    /// Return the durable witness by workspace key. This is not authorization:
    /// the caller must compare the original execution tuple before replay.
    pub fn partial_unlink_proof(&self, path: &Path) -> io::Result<Option<PartialUnlinkProof>> {
        let rel = path
            .strip_prefix(self.root.path())
            .map_err(|_| invalid("workspace is outside the admitted volume"))?;
        let parts = path_parts(rel)?;
        if !matches!(parts.as_slice(), ["worktrees", _, _]) {
            return Err(invalid("invalid partial unlink workspace"));
        }
        let proof: Option<PartialUnlinkProof> = read_json(&self.private, &partial_path(rel))?;
        if proof
            .as_ref()
            .is_some_and(|p| p.version != 1 || p.workspace_relative != rel)
        {
            return Err(invalid("invalid durable pre-unlink proof"));
        }
        Ok(proof)
    }

    /// Check that an orphan contains no checkout metadata and is not in an
    /// owned or quarantined store. Never infer this from a missing pointer alone.
    pub fn verify_unbacked_orphan(&self, path: &Path) -> io::Result<Option<PinnedRoot>> {
        let rel = path
            .strip_prefix(self.root.path())
            .map_err(|_| invalid("workspace is outside the admitted volume"))?;
        let parts = path_parts(rel)?;
        let ["worktrees", bucket, _] = parts.as_slice() else {
            return Err(invalid("invalid orphan workspace"));
        };
        let layout = self.layout(bucket);
        if bucket.starts_with(KEY_PREFIX)
            || self.quarantine_marker(bucket)?.is_some()
            || self.owner_marker(bucket)?.is_some()
            || self
                .root
                .directory_identity(&layout.bare_relative())?
                .is_some()
            || self.partial_unlink_proof(path)?.is_some()
        {
            return Err(invalid("orphan path has a conflicting Git store witness"));
        }
        let Some(workspace) = optional_dir(&self.root, rel)? else {
            return Ok(None);
        };
        match fs::symlink_metadata(workspace.descriptor_path().join(".git")) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Some(workspace)),
            Err(e) => Err(e),
            Ok(_) => Err(invalid("orphan has unverified Git metadata")),
        }
    }

    /// Reopen a partially removed workspace without treating its absent
    /// pointer as fresh authorization. The caller verifies the exact
    /// outstanding cleanup tuple before presenting its persisted proof.
    pub fn resume_partial_unlink(
        &self,
        store: &ResolvedRepo,
        proof: &PartialUnlinkProof,
    ) -> io::Result<Option<PinnedRoot>> {
        if store.marker != proof.store || self.quarantine_marker(store.bucket())?.is_some() {
            return Err(invalid("pre-unlink proof differs from the verified store"));
        }
        self.check_marker(&store.layout, &store.bare, &store.marker)?;
        let expected = self.root.path().join(&proof.workspace_relative);
        let relative = self.workspace_relative(&store.layout, &expected)?;
        if relative != proof.workspace_relative || path_owner(&relative) != Some(&proof.agent_id) {
            return Err(invalid("pre-unlink proof has invalid workspace ownership"));
        }
        let stored: Option<PartialUnlinkProof> =
            read_json(&self.private, &partial_path(&relative))?;
        if stored.as_ref() != Some(proof) {
            return Err(invalid("missing exact durable pre-unlink proof"));
        }
        let Some(workspace) = optional_dir(&self.root, &relative)? else {
            return Ok(None);
        };
        if workspace.identity()? != proof.workspace_identity {
            return Err(invalid("partial unlink workspace inode changed"));
        }
        if self.read_checkout_pointer(&workspace)?.is_some() {
            self.verify_removable_workspace(store, &expected)?;
        }
        // The checkout pointer may already be gone. The reciprocal
        // registration still owns the lock until the tree is absent.
        let regs = store.bare.child(Path::new("worktrees"), false)?;
        let (_, identity) = self
            .removal_registration(store, &regs, &relative)?
            .ok_or_else(|| invalid("missing partial unlink registration"))?;
        if proof.registration_identity.is_some_and(|id| id != identity) {
            return Err(invalid("partial unlink registration changed"));
        }
        Ok(Some(workspace))
    }

    pub fn finish_partial_unlink(&self, proof: &PartialUnlinkProof) -> io::Result<()> {
        let path = partial_path(&proof.workspace_relative);
        let stored: Option<PartialUnlinkProof> = read_json(&self.private, &path)?;
        match stored {
            Some(current)
                if &current == proof
                    || (proof.registration_identity.is_none() && {
                        let mut original = current.clone();
                        original.registration_identity = None;
                        &original == proof
                    }) =>
            {
                if self
                    .root
                    .directory_identity(&proof.workspace_relative)?
                    .is_some()
                {
                    return Err(invalid("cannot retire proof while workspace still exists"));
                }
                self.private.remove_regular(&path)
            }
            None => Ok(()),
            Some(_) => Err(invalid("pre-unlink proof changed before retirement")),
        }?;
        self.sync_partial_directory()
    }

    pub(crate) fn sync_partial_directory(&self) -> io::Result<()> {
        if let Some(dir) = optional_dir(&self.private, Path::new("partial"))? {
            dir.sync_directory()?;
        }
        Ok(())
    }

    fn validate_registrations(
        &self,
        layout: &RepoLayout,
        bare: &PinnedRoot,
        marker: &StoreOwnerMarker,
    ) -> io::Result<Vec<PathBuf>> {
        self.validate_registrations_with(layout, bare, marker, RegistrationScope::Inventory, || {
            Ok(())
        })
    }

    fn validate_registrations_with(
        &self,
        layout: &RepoLayout,
        bare: &PinnedRoot,
        marker: &StoreOwnerMarker,
        scope: RegistrationScope,
        check: impl Fn() -> io::Result<()>,
    ) -> io::Result<Vec<PathBuf>> {
        check()?;
        let mut witnessed = BTreeSet::new();
        let mut present = Vec::new();
        if let Some(regs) = optional_dir(bare, Path::new("worktrees"))? {
            for entry in fs::read_dir(regs.descriptor_path())? {
                check()?;
                let entry = entry?;
                let name = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| invalid("non UTF-8 Git registration"))?;
                if !crate::engine::is_safe_filename(&name) {
                    return Err(invalid("invalid Git registration name"));
                }
                let registration = regs.child(Path::new(&name), false)?;
                let target = self.registration_target(layout, &registration)?;
                // An agent can register checkouts of its own, such as a
                // subagent's. An inventory still refuses them: its callers
                // act on every checkout of the store.
                if scope == RegistrationScope::Individual && self.is_foreign(layout, &target)? {
                    continue;
                }
                let relative = self.workspace_relative(layout, &target)?;
                if !witnessed.insert(relative.clone()) {
                    return Err(invalid("duplicate Git registration for workspace"));
                }
                let workspace = optional_dir(&self.root, &relative)?;
                self.check_linked_claim(&relative, marker, workspace.is_some())?;
                let Some(workspace) = workspace else {
                    // A confined, positively absent stale target is not new
                    // cleanup authority but does not strand healthy siblings.
                    continue;
                };
                if matches!(
                    path_parts(&relative)?.as_slice(),
                    ["agents", _, "scratch", _]
                ) && self.linked_unlink_proof(workspace.path())?.is_some()
                    && !self.matches_partial(&relative, &workspace, marker)?
                {
                    return Err(invalid("workspace conflicts with its linked unlink proof"));
                }
                match self.read_checkout_pointer(&workspace)? {
                    Some(pointer) if pointer == registration.path() => {}
                    None if self.matches_partial(&relative, &workspace, marker)? => {}
                    _ => {
                        return Err(invalid(
                            "workspace has a missing or contradictory Git pointer",
                        ))
                    }
                }
                present.push(workspace.path().to_owned());
            }
        }
        let bucket_path = Path::new("worktrees").join(layout.bucket());
        if let Some(bucket) = optional_dir(&self.root, &bucket_path)? {
            for entry in fs::read_dir(bucket.descriptor_path())? {
                check()?;
                let entry = entry?;
                let name = entry.file_name();
                if entry.file_type()?.is_dir() {
                    if witnessed.contains(&bucket_path.join(&name)) {
                        continue;
                    }
                    // A crash before Git registration can leave an empty leaf.
                    // It proves no ownership: exclude it from verified paths
                    // and still require reciprocal proof for any use or unlink.
                    if scope == RegistrationScope::Individual
                        && name.to_str().is_some_and(crate::engine::is_safe_filename)
                    {
                        let leaf = Path::new(&name);
                        let pinned = bucket.child(leaf, false)?;
                        if fs::read_dir(pinned.descriptor_path())?
                            .next()
                            .transpose()?
                            .is_none()
                            && bucket.directory_identity(leaf)? == Some(pinned.identity()?)
                        {
                            continue;
                        }
                    }
                }
                return Err(invalid(
                    "Git store bucket contains an unexplained workspace",
                ));
            }
        }
        self.verify_capture_claims(bare, marker, check)?;
        present.sort();
        Ok(present)
    }

    fn verify_capture_claims(
        &self,
        bare: &PinnedRoot,
        marker: &StoreOwnerMarker,
        check: impl Fn() -> io::Result<()>,
    ) -> io::Result<()> {
        // The private capture record and its stay-alive ref are two witnesses:
        // a record created just before a failed ref write isn't authority over
        // this store. Conversely, a committed capture ref cannot silently
        // inherit an origin belonging to a different immutable owner.
        let repo = git2::Repository::open_bare(bare.descriptor_path()).map_err(io::Error::other)?;
        let references = repo
            .references_glob("refs/unc/fork-captures/*")
            .map_err(io::Error::other)?;
        for reference in references {
            check()?;
            let reference = reference.map_err(io::Error::other)?;
            let id = reference
                .name()
                .ok()
                .and_then(|name| name.strip_prefix("refs/unc/fork-captures/"))
                .and_then(|id| uuid::Uuid::parse_str(id).ok())
                .ok_or_else(|| invalid("invalid retained fork capture ref"))?;
            let path = Path::new("fork-captures")
                .join("entries")
                .join(format!("{id}.json"));
            let file = match self.root.open_regular(&path) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Err(invalid("retained fork ref has no private capture claim"))
                }
                Err(error) => return Err(error),
            };
            // Valid capture records contain a bounded transcript. Deserialize
            // only the two fields needed here; serde skips the transcript.
            if file.metadata()?.len() > 2 * 32 * 1024 * 1024 + 8192 {
                return Err(invalid("fork capture claim exceeds its size bound"));
            }
            let capture: CaptureClaim = serde_json::from_reader(io::BufReader::new(file))
                .map_err(|_| invalid("malformed retained fork capture claim"))?;
            let expected = git2::Oid::from_str(&capture.commit)
                .map_err(|_| invalid("malformed retained fork capture commit"))?;
            let owner_matches = match (capture.version, capture.store.as_ref()) {
                (1, None) => marker.legacy,
                (2, Some(owner)) => owner == marker,
                _ => false,
            };
            if !owner_matches
                || capture.capture_id != id
                || reference.target() != Some(expected)
                || endpoint_key(&effective_git_endpoint(&capture.repo_url)?)? != marker.endpoint_key
            {
                return Err(invalid(
                    "retained fork capture conflicts with the Git store",
                ));
            }
        }
        Ok(())
    }

    fn matches_partial(
        &self,
        rel: &Path,
        workspace: &PinnedRoot,
        marker: &StoreOwnerMarker,
    ) -> io::Result<bool> {
        if matches!(path_parts(rel)?.as_slice(), ["agents", _, "scratch", _]) {
            let Some(proof) = self.linked_unlink_proof(workspace.path())? else {
                return Ok(false);
            };
            return Ok(proof.store == *marker
                && proof.workspace_identity == workspace.identity()?
                && self.linked_registration_matches(&proof, workspace.path())?);
        }
        let Some(proof): Option<PartialUnlinkProof> = read_json(&self.private, &partial_path(rel))?
        else {
            return Ok(false);
        };
        Ok(proof.version == 1
            && proof.store == *marker
            && proof.workspace_relative == rel
            && path_owner(rel) == Some(&proof.agent_id)
            && proof.workspace_identity == workspace.identity()?)
    }

    fn registration_workspace(
        &self,
        layout: &RepoLayout,
        registration: &PinnedRoot,
    ) -> io::Result<PathBuf> {
        self.workspace_relative(layout, &self.registration_target(layout, registration)?)
    }

    /// Whether a registered checkout is outside every path the runtime
    /// allocates, or at another layout's path with nothing there. It then
    /// proves nothing about this store's workspaces and is never one of them.
    fn is_foreign(&self, layout: &RepoLayout, target: &Path) -> io::Result<bool> {
        if self.workspace_relative(layout, target).is_ok() {
            return Ok(false);
        }
        let Ok(relative) = target.strip_prefix(self.root.path()) else {
            return Ok(true);
        };
        if !["worktrees", "agents"]
            .iter()
            .any(|dir| relative.starts_with(dir))
        {
            return Ok(true);
        }
        match fs::symlink_metadata(target) {
            Ok(_) => Ok(false),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(true),
            Err(e) => Err(e),
        }
    }

    fn registration_target(
        &self,
        layout: &RepoLayout,
        registration: &PinnedRoot,
    ) -> io::Result<PathBuf> {
        let gitdir = read_path_file(registration, "gitdir", "")?
            .ok_or_else(|| invalid("Git registration has no target"))?;
        let common = read_path_file(registration, "commondir", "")?
            .ok_or_else(|| invalid("Git registration has no common directory"))?;
        if common != layout.bare_path()
            || gitdir.file_name().and_then(|n| n.to_str()) != Some(".git")
        {
            return Err(invalid(
                "Git registration has a mismatched common directory or target",
            ));
        }
        gitdir
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| invalid("invalid Git registration target"))
    }

    fn workspace_relative(&self, layout: &RepoLayout, workspace: &Path) -> io::Result<PathBuf> {
        let relative = workspace
            .strip_prefix(self.root.path())
            .map_err(|_| invalid("workspace is outside the admitted volume"))?;
        let parts = path_parts(relative)?;
        match parts.as_slice() {
            ["worktrees", bucket, _] if *bucket == layout.bucket() => {}
            ["agents", _, "scratch", _] => {}
            _ => {
                return Err(invalid(
                    "workspace path does not match the Git store layout",
                ))
            }
        }
        Ok(relative.to_path_buf())
    }

    fn read_checkout_pointer(&self, workspace: &PinnedRoot) -> io::Result<Option<PathBuf>> {
        read_path_file(workspace, ".git", "gitdir: ")
    }

    pub(crate) fn linked_checkout_bucket(&self, workspace: &PinnedRoot) -> io::Result<String> {
        let registration = self
            .read_checkout_pointer(workspace)?
            .ok_or_else(|| invalid("linked checkout lacks its Git pointer"))?;
        let relative = registration
            .strip_prefix(self.root.path())
            .map_err(|_| invalid("linked checkout points outside the volume"))?;
        let parts = path_parts(relative)?;
        let [bare, "worktrees", _] = parts.as_slice() else {
            return Err(invalid("linked checkout has an unconfined Git pointer"));
        };
        let bucket = bare
            .strip_suffix(".git")
            .ok_or_else(|| invalid("linked checkout has an invalid Git store name"))?;
        validate_bucket(bucket)?;
        Ok(bucket.into())
    }

    pub(crate) fn linked_unlink_proof(&self, path: &Path) -> io::Result<Option<LinkedUnlinkProof>> {
        let rel = path
            .strip_prefix(self.root.path())
            .map_err(|_| invalid("linked unlink path is outside the volume"))?;
        if !matches!(path_parts(rel)?.as_slice(), ["agents", _, "scratch", _]) {
            return Err(invalid("invalid linked unlink path"));
        }
        let proof: Option<LinkedUnlinkProof> = read_json(&self.private, &partial_path(rel))?;
        if proof.as_ref().is_some_and(|p| {
            p.version != 1
                || p.workspace_relative != rel
                || path_parts(&p.registration_name).is_err()
                || p.registration_name.components().count() != 1
        }) {
            return Err(invalid("invalid durable linked unlink proof"));
        }
        Ok(proof)
    }

    pub(crate) fn record_linked_unlink(
        &self,
        store: &ResolvedRepo,
        path: &Path,
        witness: &PinnedRoot,
    ) -> io::Result<LinkedUnlinkProof> {
        let relative = self.workspace_relative(&store.layout, path)?;
        if !matches!(
            path_parts(&relative)?.as_slice(),
            ["agents", _, "scratch", _]
        ) {
            return Err(invalid("invalid linked unlink path"));
        }
        let workspace = self.verify_workspace(store, path)?;
        if workspace.identity()? != witness.identity()? {
            return Err(invalid("linked checkout changed before unlink"));
        }
        let pointer = self
            .read_checkout_pointer(&workspace)?
            .ok_or_else(|| invalid("linked workspace Git pointer is missing"))?;
        let name = pointer
            .strip_prefix(store.layout.bare_path().join("worktrees"))
            .map_err(|_| invalid("linked checkout points to another store"))?;
        let registration = store
            .bare
            .child(&Path::new("worktrees").join(name), false)?;
        let scratch = self.root.child(relative.parent().unwrap(), false)?;
        let proof = LinkedUnlinkProof {
            version: 1,
            workspace_relative: relative,
            scratch_identity: scratch.identity()?,
            workspace_identity: workspace.identity()?,
            registration_name: name.to_owned(),
            registration_identity: registration.identity()?,
            store: store.marker.clone(),
        };
        if self
            .linked_unlink_proof(path)?
            .is_some_and(|old| old != proof)
        {
            return Err(invalid(
                "different unlink proof already owns this linked checkout",
            ));
        }
        write_json(
            &self.private,
            &partial_path(&proof.workspace_relative),
            &proof,
        )?;
        self.private
            .child(Path::new("partial"), false)?
            .sync_directory()?;
        self.private.sync_directory()?;
        self.root.sync_directory()?;
        Ok(proof)
    }

    fn linked_registration_matches(
        &self,
        proof: &LinkedUnlinkProof,
        path: &Path,
    ) -> io::Result<bool> {
        let layout = self.layout(&proof.store.bucket);
        let relative = self.workspace_relative(&layout, path)?;
        if relative != proof.workspace_relative
            || self.root.directory_identity(relative.parent().unwrap())?
                != Some(proof.scratch_identity)
        {
            return Ok(false);
        }
        let bare = self.root.child(&layout.bare_relative(), false)?;
        let registration = bare.child(
            &Path::new("worktrees").join(&proof.registration_name),
            false,
        )?;
        Ok(bare.identity()? == proof.store.bare_identity
            && registration.identity()? == proof.registration_identity
            && self.registration_workspace(&layout, &registration)? == relative)
    }

    pub(crate) fn resume_linked_unlink(
        &self,
        store: &ResolvedRepo,
        path: &Path,
        proof: &LinkedUnlinkProof,
    ) -> io::Result<Option<PinnedRoot>> {
        self.check_marker(&store.layout, &store.bare, &store.marker)?;
        if *store.marker() != proof.store
            || self.quarantine_marker(store.bucket())?.is_some()
            || self.linked_unlink_proof(path)?.as_ref() != Some(proof)
        {
            return Err(invalid(
                "linked unlink proof differs from the verified store",
            ));
        }
        self.verify_linked_claim(&proof.workspace_relative, &proof.store)?;
        if self
            .root
            .directory_identity(proof.workspace_relative.parent().unwrap())?
            != Some(proof.scratch_identity)
        {
            return Err(invalid("linked unlink scratch identity changed"));
        }
        let Some(workspace) = optional_dir(&self.root, &proof.workspace_relative)? else {
            return Ok(None);
        };
        if workspace.identity()? != proof.workspace_identity
            || !self.linked_registration_matches(proof, path)?
        {
            return Err(invalid("partial linked unlink identity changed"));
        }
        if let Some(pointer) = self.read_checkout_pointer(&workspace)? {
            if pointer
                != store
                    .layout
                    .bare_path()
                    .join("worktrees")
                    .join(&proof.registration_name)
            {
                return Err(invalid(
                    "partial linked unlink points to another registration",
                ));
            }
            self.verify_workspace(store, path)?;
        }
        Ok(Some(workspace))
    }

    pub(crate) fn finish_linked_unlink(&self, proof: &LinkedUnlinkProof) -> io::Result<()> {
        let workspace = self.root.path().join(&proof.workspace_relative);
        if self.linked_unlink_proof(&workspace)?.as_ref() != Some(proof)
            || self
                .root
                .directory_identity(&proof.workspace_relative)?
                .is_some()
        {
            return Err(invalid("cannot retire live or changed linked unlink proof"));
        }
        let path = partial_path(&proof.workspace_relative);
        self.private.remove_regular(&path)?;
        self.private
            .child(Path::new("partial"), false)?
            .sync_directory()
    }

    /// Retire only the reciprocal registration for this exact linked
    /// destination after its absence is proven. The caller holds its
    /// workspace claim and the store lock, and keeps the private claim until
    /// this is durable.
    pub(crate) fn prune_absent_linked(&self, store: &ResolvedRepo, path: &Path) -> io::Result<()> {
        self.check_marker(&store.layout, &store.bare, &store.marker)?;
        if self.quarantine_marker(store.bucket())?.is_some() {
            return Err(invalid("Git store bucket is quarantined"));
        }
        let relative = self.workspace_relative(&store.layout, path)?;
        if !matches!(
            path_parts(&relative)?.as_slice(),
            ["agents", _, "scratch", _]
        ) || optional_dir(&self.root, &relative)?.is_some()
        {
            return Err(invalid(
                "linked prune requires a positively absent checkout",
            ));
        }
        self.check_linked_claim(&relative, &store.marker, true)?;
        let regs = optional_dir(&store.bare, Path::new("worktrees"))?;
        let mut matched = None;
        if let Some(regs) = &regs {
            for entry in fs::read_dir(regs.descriptor_path())? {
                let name = PathBuf::from(entry?.file_name());
                let registration = regs.child(&name, false)?;
                let target = self.registration_target(&store.layout, &registration)?;
                if !self.is_foreign(&store.layout, &target)?
                    && self.workspace_relative(&store.layout, &target)? == relative
                {
                    if matched.is_some() {
                        return Err(invalid("duplicate linked checkout registration"));
                    }
                    matched = Some((name, registration.identity()?));
                }
            }
        }
        let proof = self.linked_unlink_proof(path)?;
        if let Some(proof) = &proof {
            if proof.store != *store.marker()
                || matched.as_ref().is_some_and(|(name, identity)| {
                    name != &proof.registration_name || *identity != proof.registration_identity
                })
            {
                return Err(invalid("linked registration changed before prune"));
            }
        }
        Self::stage_prune(
            store,
            &relative,
            regs,
            matched,
            proof.map(|p| p.registration_identity),
            "unc-linked-pruned",
        )
    }

    fn stage_prune(
        store: &ResolvedRepo,
        relative: &Path,
        regs: Option<PinnedRoot>,
        matched: Option<(PathBuf, Inode)>,
        expected: Option<Inode>,
        namespace: &str,
    ) -> io::Result<()> {
        // Move the entire admin directory out of Git's active namespace
        // before clearing it. The exact proof can also finish a staged prune.
        let staged_name = match expected {
            Some(_) => sha256_hex(relative.as_os_str().as_encoded_bytes()),
            None if matched.is_some() => uuid::Uuid::new_v4().to_string(),
            None => return Ok(()),
        };
        let staged_name = Path::new(&staged_name);
        let staging = store.bare.child(Path::new(namespace), true)?;
        store.bare.sync_directory()?;
        if let Some((name, identity)) = matched {
            let regs = regs.as_ref().unwrap();
            if regs.directory_identity(&name)? != Some(identity)
                || staging.directory_identity(staged_name)?.is_some()
            {
                return Err(invalid("registration changed before staging"));
            }
            let source = regs.descriptor_path().join(name);
            let destination = staging.descriptor_path().join(staged_name);
            #[cfg(target_os = "linux")]
            rustix::fs::renameat_with(
                rustix::fs::CWD,
                source,
                rustix::fs::CWD,
                destination,
                rustix::fs::RenameFlags::NOREPLACE,
            )?;
            #[cfg(not(target_os = "linux"))]
            fs::rename(source, destination)?;
            regs.sync_directory()?;
            staging.sync_directory()?;
            staging.remove_dir_all_if_identity(staged_name, identity.0, identity.1)?;
        } else if let Some(identity) = staging.directory_identity(staged_name)? {
            if expected != Some(identity) {
                return Err(invalid("staged registration identity changed"));
            }
            if let Some(regs) = &regs {
                regs.sync_directory()?;
            }
            staging.sync_directory()?;
            staging.remove_dir_all_if_identity(staged_name, identity.0, identity.1)?;
        }
        if let Some(regs) = regs {
            regs.sync_directory()?;
        }
        staging.sync_directory()?;
        Ok(())
    }

    fn verify_linked_claim(&self, relative: &Path, marker: &StoreOwnerMarker) -> io::Result<()> {
        self.check_linked_claim(relative, marker, true)
    }

    fn check_linked_claim(
        &self,
        relative: &Path,
        marker: &StoreOwnerMarker,
        required: bool,
    ) -> io::Result<()> {
        let parts = path_parts(relative)?;
        let ["agents", agent, "scratch", dirname] = parts.as_slice() else {
            return Ok(());
        };
        let manifest = crate::linked_repos::read_manifest(&self.root, agent)?;
        let Some(claim) = manifest.get(*dirname) else {
            return if required {
                Err(invalid(
                    "linked Git registration lacks an exact private claim",
                ))
            } else {
                Ok(())
            };
        };
        if endpoint_key(&effective_git_endpoint(&claim.repo_url)?)? != marker.endpoint_key
            || match &claim.claim {
                Some(claim) => claim.store != *marker || claim.workspace_relative != relative,
                None => !marker.legacy,
            }
        {
            return Err(invalid(
                "linked Git registration conflicts with the private claim",
            ));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct CaptureClaim {
    version: u8,
    capture_id: uuid::Uuid,
    repo_url: String,
    commit: String,
    #[serde(default)]
    store: Option<StoreOwnerMarker>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(hex, "{byte:02x}").expect("writing to a String cannot fail");
    }
    hex
}

fn partial_path(relative: &Path) -> PathBuf {
    Path::new("partial").join(format!(
        "{}.json",
        sha256_hex(relative.as_os_str().as_encoded_bytes())
    ))
}

fn path_parts(path: &Path) -> io::Result<Vec<&str>> {
    path.components()
        .map(|component| match component {
            Component::Normal(name) => name
                .to_str()
                .filter(|name| crate::engine::is_safe_filename(name))
                .ok_or_else(|| invalid("unconfined workspace path component")),
            _ => Err(invalid("unconfined workspace path")),
        })
        .collect()
}

fn path_owner(path: &Path) -> Option<&str> {
    let parts = path_parts(path).ok()?;
    match parts.as_slice() {
        ["worktrees", _, owner] | ["agents", owner, "scratch", _] => Some(owner),
        _ => None,
    }
}

fn read_path_file(root: &PinnedRoot, file: &str, prefix: &str) -> io::Result<Option<PathBuf>> {
    let Some(bytes) = read_regular(root, Path::new(file))? else {
        return Ok(None);
    };
    let value = std::str::from_utf8(&bytes).map_err(|_| invalid("non UTF-8 Git pointer"))?;
    let value = value.strip_suffix('\n').unwrap_or(value);
    let value = value
        .strip_prefix(prefix)
        .ok_or_else(|| invalid("malformed Git pointer"))?;
    if value.is_empty() || value.chars().any(char::is_control) || value.contains('\\') {
        return Err(invalid("malformed Git pointer"));
    }
    let path = Path::new(value);
    let mut normal = false;
    for component in path.components() {
        match component {
            Component::Normal(_) => normal = true,
            Component::ParentDir if normal || path.is_absolute() => {
                return Err(invalid("unconfined Git pointer path"));
            }
            _ => {}
        }
    }
    let combined = if path.is_absolute() {
        path.to_owned()
    } else {
        root.path().join(path)
    };
    // Only compare normalized names. Every actual directory/file read uses
    // descriptor-relative, no-follow access to the expected confined path.
    let mut clean = PathBuf::new();
    for component in combined.components() {
        match component {
            Component::RootDir | Component::Normal(_) => clean.push(component),
            Component::CurDir => {}
            Component::ParentDir if clean.pop() => {}
            _ => return Err(invalid("invalid Git pointer path")),
        }
    }
    Ok(Some(clean))
}

/// Require a direct assigned branch, not detached HEAD or a symbolic alias.
pub(crate) fn assigned_tip(path: &Path, branch: &str) -> io::Result<git2::Oid> {
    let bad = || invalid("parked checkout is not on its assigned branch");
    let checkout = git2::Repository::open(path).map_err(|_| bad())?;
    let name = format!("refs/heads/{branch}");
    if checkout
        .find_reference("HEAD")
        .map_err(|_| bad())?
        .symbolic_target()
        .map_err(|_| bad())?
        != Some(name.as_str())
    {
        return Err(bad());
    }
    let tip = checkout
        .find_reference(&name)
        .map_err(|_| bad())?
        .target()
        .ok_or_else(bad)?;
    checkout.find_commit(tip).map_err(|_| bad())?;
    Ok(tip)
}

/// Published history authorizes commits. Local observations corroborate only
/// their own attached tip and the objects leading back to published history.
fn verify_legacy_history(
    bare: &PinnedRoot,
    fresh: &PinnedRoot,
    paths: &[PathBuf],
    park: &crate::types::LegacyPark,
    preparation: &super::Preparation,
    marked: bool,
) -> Result<(), git2::Error> {
    use git2::{ObjectType, Oid, Repository};
    let unknown = || git2::Error::from_str("unproven published history");
    let repo = Repository::open_bare(bare.descriptor_path())?;
    let upstream = Repository::open_bare(fresh.descriptor_path())?;
    let published = upstream.odb()?;
    let local = repo.odb()?;
    let mut receipts = BTreeSet::new();
    let mut pending = Vec::new();
    for head in &park.published_heads {
        let id = Oid::from_str(head)?;
        if local.exists(id) {
            pending.push(id);
        }
    }
    while let Some(id) = pending.pop() {
        if !preparation.control.active() {
            return Err(unknown());
        }
        if published.exists(id) || !receipts.insert(id) {
            continue;
        }
        let object = local.read(id)?;
        if object.kind() != ObjectType::Commit
            || Oid::hash_object(ObjectType::Commit, object.data())? != id
        {
            return Err(unknown());
        }
        pending.extend(repo.find_commit(id)?.parent_ids());
    }
    let public = |id| receipts.contains(&id) || published.exists(id);
    if marked {
        let branch = park.local_branch.as_ref().ok_or_else(unknown)?;
        let id = assigned_tip(&park.worktree_path, &branch.branch).map_err(|_| unknown())?;
        return public(id).then_some(()).ok_or_else(unknown);
    }
    let mut tips = BTreeMap::new();
    let mut checkouts = BTreeMap::new();
    let own = park
        .local_branch
        .as_ref()
        .map(|b| (&park.worktree_path, &b.branch, b.head_sha.as_deref()));
    for (path, branch, sha) in own.into_iter().chain(
        park.siblings
            .iter()
            .map(|s| (&s.worktree_path, &s.branch, Some(s.head_sha.as_str()))),
    ) {
        let id = assigned_tip(path, branch).map_err(|_| unknown())?;
        if !paths.contains(path)
            || !local.exists(id)
            || match sha {
                Some(expected) => Oid::from_str(expected)? != id,
                None => !public(id),
            }
            || tips.insert(format!("refs/heads/{branch}"), id).is_some()
            || checkouts.insert(path, (branch, id)).is_some()
        {
            return Err(unknown());
        }
        pending.push(id);
    }
    let mut ancestry = BTreeSet::new();
    while let Some(id) = pending.pop() {
        if !preparation.control.active() {
            return Err(unknown());
        }
        if public(id) || !ancestry.insert(id) {
            continue;
        }
        let object = local.read(id)?;
        if object.kind() != ObjectType::Commit
            || Oid::hash_object(ObjectType::Commit, object.data())? != id
        {
            return Err(unknown());
        }
        let commit = repo.find_commit(id)?;
        if commit.parent_count() == 0 {
            return Err(unknown());
        }
        pending.extend(commit.parent_ids());
    }
    let mut verified = true;
    local.foreach(|id| {
        verified = preparation.control.active()
            && (public(*id)
                || ancestry.contains(id)
                || local
                    .read_header(*id)
                    .is_ok_and(|(_, kind)| kind != ObjectType::Commit));
        verified
    })?;
    if !verified {
        return Err(unknown());
    }
    for reference in repo.references()? {
        let reference = reference?;
        let id = reference.resolve()?.target().ok_or_else(unknown)?;
        if !local.exists(id)
            || (!public(id)
                && (reference.target() != Some(id) || tips.get(reference.name()?) != Some(&id)))
        {
            return Err(unknown());
        }
    }
    for path in paths {
        // Git resolves these namespaces against each worktree's own
        // administrative directory. No assigned branch can attest them.
        if !preparation.control.active() {
            return Err(unknown());
        }
        let refs = crate::sandbox::git_worktree_command(path)
            .arg("-C")
            .arg(path)
            .args([
                "for-each-ref",
                "--format=%(objectname)",
                "refs/bisect",
                "refs/worktree",
                "refs/rewritten",
            ])
            .deadline_output(LOCAL_GIT_TIMEOUT)
            .map_err(|_| unknown())?;
        if !refs.status.success() || !refs.stderr.is_empty() {
            return Err(unknown());
        }
        for line in std::str::from_utf8(&refs.stdout)
            .map_err(|_| unknown())?
            .lines()
        {
            let id = Oid::from_str(line)?;
            if !local.exists(id) || !public(id) {
                return Err(unknown());
            }
        }
        let checkout = Repository::open(path)?;
        let tip = checkout.head()?.peel_to_commit()?.id();
        if !public(tip) {
            let (branch, expected) = checkouts.get(path).ok_or_else(unknown)?;
            if *expected != tip || assigned_tip(path, branch).map_err(|_| unknown())? != tip {
                return Err(unknown());
            }
        }
    }
    Ok(())
}

/// Every commit in the store must be published or descend only from published
/// history. An unpublished root commit belongs to another repository, except
/// the parentless untracked-files commit that `git stash -u` records.
fn verify_published_ancestry(
    bare: &PinnedRoot,
    fresh: &PinnedRoot,
    preparation: &super::Preparation,
) -> Result<(), git2::Error> {
    use git2::{ObjectType, Oid, Repository};
    let unrelated = || git2::Error::from_str("legacy Git store holds unrelated history");
    let cancelled = || git2::Error::from_str("legacy verification cancelled");
    let repo = Repository::open_bare(bare.descriptor_path())?;
    let upstream = Repository::open_bare(fresh.descriptor_path())?;
    let published = upstream.odb()?;
    let local = repo.odb()?;
    let mut unpublished = Vec::new();
    let mut active = true;
    let walked = local.foreach(|id| {
        active = preparation.control.active();
        // An unreadable object stays in the list and fails the read below.
        if active
            && !published.exists(*id)
            && local
                .read_header(*id)
                .map_or(true, |(_, kind)| kind == ObjectType::Commit)
        {
            unpublished.push(*id);
        }
        active
    });
    if !active {
        return Err(cancelled());
    }
    walked?;
    let mut roots = Vec::new();
    let mut stashed = BTreeSet::new();
    for id in unpublished {
        if !preparation.control.active() {
            return Err(cancelled());
        }
        let object = local.read(id)?;
        if object.kind() != ObjectType::Commit
            || Oid::hash_object(ObjectType::Commit, object.data())? != id
        {
            return Err(unrelated());
        }
        let parents: Vec<Oid> = repo.find_commit(id)?.parent_ids().collect();
        if parents.is_empty() {
            roots.push(id);
            continue;
        }
        if !parents.iter().all(|parent| local.exists(*parent)) {
            return Err(unrelated());
        }
        if let [base, index, untracked] = parents[..] {
            if repo.find_commit(index)?.parent_ids().eq([base]) {
                stashed.insert(untracked);
            }
        }
    }
    if roots.iter().all(|root| stashed.contains(root)) {
        Ok(())
    } else {
        Err(unrelated())
    }
}

fn legacy_origin_spelling(url: &str) -> io::Result<String> {
    if url.starts_with('/') {
        return Ok(url.into());
    }
    let (_, tail) = url
        .split_once("://")
        .ok_or_else(|| invalid("invalid frozen v35 repository URL"))?;
    let (authority, _) = tail
        .split_once('/')
        .ok_or_else(|| invalid("invalid frozen v35 repository path"))?;
    if authority.contains('@') {
        return Err(invalid("frozen preflight URL must not carry credentials"));
    }
    // This spelling is evidence of the v35 transport, not a transport
    // normalizer. A literal @ in the path can make it disagree with the
    // verified parsed endpoint; such a legacy bucket needs offline recovery.
    let old_tail = tail.split_once('@').map(|(_, rest)| rest).unwrap_or(tail);
    let old = format!("https://{old_tail}");
    if effective_git_endpoint(&old)? != effective_git_endpoint(url)? {
        return Err(invalid(
            "v35 transport spelling differs from the verified endpoint",
        ));
    }
    Ok(old)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::GitProviderKind;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    fn git(directory: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(directory)
            .args([
                "-c",
                "user.email=fixture@example.test",
                "-c",
                "user.name=Fixture",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().into()
    }

    fn gitlab(url: &str, id: &str) -> RepoBinding {
        RepoBinding::new(
            url,
            GitProviderKind::Gitlab,
            "https://forge.example.test",
            id,
        )
        .unwrap()
    }

    fn open(root: &TempDir) -> RepoStore {
        RepoStore::open(PinnedRoot::admit(root.path(), false).unwrap()).unwrap()
    }

    fn init_empty(bare: &PinnedRoot, binding: &RepoBinding) -> Result<(), WorktreeCliError> {
        git(bare.path(), &["init", "--bare", "-b", "main"]);
        git(
            bare.path(),
            &["remote", "add", "origin", binding.endpoint()],
        );
        Ok(())
    }

    fn bare_legacy(root: &TempDir, bucket: &str, stored_origin: &str) -> PathBuf {
        let origin = tempfile::tempdir().unwrap();
        git(origin.path(), &["init", "-b", "main"]);
        fs::write(origin.path().join("tracked"), "tracked").unwrap();
        git(origin.path(), &["add", "tracked"]);
        git(origin.path(), &["commit", "-m", "origin commit"]);
        let bare = root.path().join(format!("{bucket}.git"));
        git(
            root.path(),
            &[
                "clone",
                "--bare",
                origin.path().to_str().unwrap(),
                bare.to_str().unwrap(),
            ],
        );
        git(&bare, &["remote", "set-url", "origin", stored_origin]);
        bare
    }

    fn add_checkout(
        root: &TempDir,
        bare: &Path,
        bucket: &str,
        agent: &str,
        branch: &str,
    ) -> PathBuf {
        let cwd = root.path().join("worktrees").join(bucket).join(agent);
        fs::create_dir_all(cwd.parent().unwrap()).unwrap();
        git(
            bare,
            &[
                "worktree",
                "add",
                "-b",
                branch,
                cwd.to_str().unwrap(),
                "main",
            ],
        );
        cwd
    }

    #[test]
    fn lookup_rejects_unexplained_entries_and_incomplete_registrations() {
        for conflict in [
            "file",
            "symlink",
            "populated",
            "malformed",
            "missing pointer",
        ] {
            let root = tempfile::tempdir().unwrap();
            let binding = gitlab("https://forge.example.test/org/repo", "11");
            let store = open(&root);
            let layout = store.provisional(&binding).unwrap();
            store
                .initialize(&layout, &binding, |stage| init_empty(stage, &binding))
                .unwrap();
            let path = layout.worktree_path("17").unwrap();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            match conflict {
                "file" => fs::write(&path, "keep").unwrap(),
                "symlink" => {
                    let target = root.path().join("empty");
                    fs::create_dir(&target).unwrap();
                    std::os::unix::fs::symlink(target, &path).unwrap();
                }
                "populated" => {
                    fs::create_dir(&path).unwrap();
                    fs::write(path.join("keep"), "keep").unwrap();
                }
                _ => {
                    fs::create_dir(&path).unwrap();
                    let reg = layout.bare_path().join("worktrees/17");
                    fs::create_dir_all(&reg).unwrap();
                    fs::write(reg.join("gitdir"), path.join(".git").to_str().unwrap()).unwrap();
                    if conflict == "missing pointer" {
                        fs::write(reg.join("commondir"), "../..").unwrap();
                    }
                }
            }
            assert!(open(&root).lookup(&binding).is_err(), "{conflict}");
            assert!(path.symlink_metadata().is_ok());
        }
    }

    #[test]
    fn retention_scope_is_read_only_and_refuses_unproven_or_busy_volumes() {
        let root = tempfile::tempdir().unwrap();
        let pin = || PinnedRoot::admit(root.path(), false).unwrap();
        assert!(RepoStore::verified_retention_scope_at(pin())
            .unwrap()
            .is_empty());
        assert!(!root.path().join(PRIVATE).exists());
        let url = "https://forge.example.test/org/repo";
        let bucket = "forge.example.test-org-repo";
        bare_legacy(&root, bucket, url);
        assert!(RepoStore::verified_retention_scope_at(pin()).is_err());
        assert!(!root.path().join(PRIVATE).exists());

        let store = open(&root);
        assert!(store.verified_retention_scope().is_err());
        let binding = gitlab(url, "11");
        store.record_legacy_offline(bucket, &binding, url).unwrap();
        assert_eq!(
            store.verified_retention_scope().unwrap()[0].owner,
            *binding.owner()
        );
        let lock = store.lock("volume.lock").unwrap();
        assert_eq!(
            store.verified_retention_scope().unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        drop(lock);
        RepoStore::quarantine_offline(pin(), bucket, &[url.into()]).unwrap();
        assert!(store.verified_retention_scope().is_err());
    }

    #[test]
    fn unclassified_bucket_blocks_blind_allocation_but_not_known_stores() {
        let root = tempfile::tempdir().unwrap();
        let url = "https://forge.example.test/org/repo";
        let binding = gitlab(url, "11");
        let bucket = "forge.example.test-org-repo";
        bare_legacy(&root, bucket, url);
        open(&root)
            .record_legacy_offline(bucket, &binding, url)
            .unwrap();
        let broken = root.path().join("broken.git");
        fs::create_dir(&broken).unwrap();
        fs::write(broken.join("notes"), "keep").unwrap();
        let reopened = open(&root);
        assert!(reopened.lookup(&binding).unwrap().is_some());
        assert!(reopened.lookup_bucket("broken").is_err());
        assert!(reopened
            .provisional(&gitlab("https://forge.example.test/other/repo", "12"))
            .is_err());
        assert_eq!(fs::read(broken.join("notes")).unwrap(), b"keep");
    }

    #[test]
    fn branch_tracking_config_beyond_the_metadata_bound_keeps_a_store_usable() {
        let root = tempfile::tempdir().unwrap();
        let url = "https://forge.example.test/org/repo";
        let binding = gitlab(url, "11");
        let bucket = "forge.example.test-org-repo";
        let bare = bare_legacy(&root, bucket, url);
        // Git appends a tracking section per branch, so a shared store grows
        // with every task it has served.
        let mut config = fs::read_to_string(bare.join("config")).unwrap();
        for task in 0..8000 {
            config.push_str(&format!(
                "[branch \"unc/{task}-task-branch\"]\n\tremote = origin\n\tmerge = refs/heads/unc/{task}-task-branch\n"
            ));
        }
        assert!(config.len() as u64 > MAX_METADATA);
        fs::write(bare.join("config"), config).unwrap();

        let store = open(&root);
        assert_eq!(store.provisional(&binding).unwrap().bucket(), bucket);
        assert!(store
            .provisional(&gitlab("https://forge.example.test/other/repo", "12"))
            .is_ok());

        store.record_legacy_offline(bucket, &binding, url).unwrap();
        let reopened = open(&root);
        assert!(reopened.lookup(&binding).unwrap().is_some());
        assert!(reopened.quarantine_marker(bucket).unwrap().is_none());
    }

    /// An unmarked store at the path v35 derives from `source`, with one
    /// checkout, plus the binding and transport that reach `source`.
    fn unmarked_store(
        volume: &TempDir,
        upstream: &TempDir,
    ) -> (PathBuf, PathBuf, RepoBinding, crate::repo::RepoTransport) {
        let source = bare_legacy(upstream, "source", "/unused");
        let url = source.to_str().unwrap();
        let bucket = crate::repo::normalize_repo_name(url);
        let bare = volume.path().join(format!("{bucket}.git"));
        git(
            volume.path(),
            &["clone", "--bare", url, bare.to_str().unwrap()],
        );
        let cwd = add_checkout(volume, &bare, &bucket, "17", "unc/17-task");
        let binding = RepoBinding::local(&source).unwrap();
        let transport =
            crate::repo::RepoTransport::from_binding(&binding, "", None, None, None).unwrap();
        (bare, cwd, binding, transport)
    }

    fn claim(
        store: &RepoStore,
        binding: &RepoBinding,
        transport: &crate::repo::RepoTransport,
    ) -> Result<(), WorktreeCliError> {
        let preparation = crate::repo::Preparation {
            control: crate::git_transport::OperationControl {
                deadline: std::time::Instant::now() + LOCAL_GIT_TIMEOUT,
                cancelled: vec![],
                progress: None,
            },
            progress: tokio::sync::watch::channel(Default::default()).0,
        };
        let layout = store.provisional(binding).unwrap();
        store.adopt_unmarked(&layout, binding, transport, &preparation)
    }

    #[test]
    fn new_work_claims_an_unmarked_store_and_keeps_its_unpublished_work() {
        let volume = tempfile::tempdir().unwrap();
        let upstream = tempfile::tempdir().unwrap();
        let (bare, cwd, binding, transport) = unmarked_store(&volume, &upstream);
        fs::write(cwd.join("tracked"), "first").unwrap();
        git(&cwd, &["commit", "-am", "first"]);
        let amended = git(&cwd, &["rev-parse", "HEAD"]);
        git(&cwd, &["commit", "--amend", "-m", "second"]);
        let tip = git(&cwd, &["rev-parse", "HEAD"]);
        assert_ne!(amended, tip);
        fs::write(cwd.join("tracked"), "stashed").unwrap();
        fs::write(cwd.join("untracked"), "stashed").unwrap();
        git(&cwd, &["stash", "--include-untracked"]);
        fs::write(cwd.join("notes"), "keep").unwrap();

        let store = open(&volume);
        assert!(store.lookup(&binding).is_err());
        claim(&store, &binding, &transport).unwrap();

        let reopened = open(&volume);
        let resolved = reopened.lookup(&binding).unwrap().unwrap();
        assert!(resolved.marker().legacy);
        assert_eq!(
            resolved.bare().path(),
            PinnedRoot::admit(&bare, false).unwrap().path()
        );
        reopened.verify_workspace(&resolved, &cwd).unwrap();
        assert_eq!(git(&cwd, &["rev-parse", "HEAD"]), tip);
        assert_eq!(fs::read(cwd.join("notes")).unwrap(), b"keep");
        // A claimed store needs no second claim.
        claim(&reopened, &binding, &transport).unwrap();
    }

    #[test]
    fn checkouts_an_agent_registers_elsewhere_do_not_block_a_store() {
        let volume = tempfile::tempdir().unwrap();
        let upstream = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let (bare, cwd, binding, transport) = unmarked_store(&volume, &upstream);
        let nested = bare.join(".claude/worktrees/agent-1");
        let outside = elsewhere.path().join("checkout");
        let retired = volume.path().join("worktrees/__scratch__/1264/repo");
        for (branch, path) in [
            ("nested", &nested),
            ("outside", &outside),
            ("retired", &retired),
        ] {
            git(
                &bare,
                &["worktree", "add", "-b", branch, path.to_str().unwrap()],
            );
        }
        fs::write(nested.join("notes"), "keep").unwrap();
        fs::remove_dir_all(volume.path().join("worktrees/__scratch__")).unwrap();

        let store = open(&volume);
        claim(&store, &binding, &transport).unwrap();
        let reopened = open(&volume);
        let resolved = reopened.lookup(&binding).unwrap().unwrap();
        reopened.verify_workspace(&resolved, &cwd).unwrap();
        assert!(reopened.verify_workspace(&resolved, &nested).is_err());
        assert!(reopened.verify_workspace(&resolved, &outside).is_err());
        assert_eq!(fs::read(nested.join("notes")).unwrap(), b"keep");
        assert!(reopened.lookup_inventory(&binding).is_err());
        // Nor do they block cleanup of a checkout the runtime does own.
        fs::remove_dir_all(&cwd).unwrap();
        reopened.prune_absent_workspace(&resolved, &cwd).unwrap();
        assert!(!bare.join("worktrees/17").exists());
        assert!(nested.join("notes").is_file());

        // A live checkout at another bucket's path still conflicts.
        let other = volume.path().join("worktrees/another-bucket/18");
        git(
            &bare,
            &["worktree", "add", "-b", "other", other.to_str().unwrap()],
        );
        assert!(reopened.lookup(&binding).is_err());
    }

    #[test]
    fn new_work_refuses_an_unmarked_store_that_holds_another_repository() {
        let volume = tempfile::tempdir().unwrap();
        let upstream = tempfile::tempdir().unwrap();
        let (bare, cwd, binding, transport) = unmarked_store(&volume, &upstream);
        // v35 could point one flattened bucket at two repositories in turn.
        let other = tempfile::tempdir().unwrap();
        git(other.path(), &["init", "-b", "main"]);
        fs::write(other.path().join("private"), "other").unwrap();
        git(other.path(), &["add", "private"]);
        git(other.path(), &["commit", "-m", "another repository"]);
        git(
            &bare,
            &["fetch", other.path().to_str().unwrap(), "main:foreign"],
        );

        let store = open(&volume);
        let error = claim(&store, &binding, &transport).unwrap_err().to_string();
        assert!(error.contains("unrelated history"), "{error}");
        assert!(store.lookup(&binding).is_err());
        assert!(cwd.join("tracked").is_file());
        // Without the foreign commits the same store can be claimed.
        git(&bare, &["update-ref", "-d", "refs/heads/foreign"]);
        git(&bare, &["reflog", "expire", "--expire=now", "--all"]);
        git(&bare, &["gc", "--prune=now"]);
        claim(&store, &binding, &transport).unwrap();
        assert!(store.lookup(&binding).unwrap().is_some());
    }

    #[test]
    fn preflight_refuses_duplicate_origins_and_replacement_after_recording() {
        let root = tempfile::tempdir().unwrap();
        let url = "https://forge.example.test/org/repo";
        let bucket = "forge.example.test-org-repo";
        let bare = bare_legacy(&root, bucket, url);
        let store = open(&root);
        let binding = gitlab(url, "11");
        store.record_legacy_offline(bucket, &binding, url).unwrap();
        fs::rename(&bare, bare.with_extension("displaced")).unwrap();
        bare_legacy(&root, bucket, url);
        let later = open(&root);
        assert!(later.lookup(&binding).is_err());
        assert!(later.lookup(&gitlab(url, "12")).is_err());
        assert!(later.quarantine_marker(bucket).unwrap().is_some());
        fs::remove_dir_all(&bare).unwrap();
        fs::rename(bare.with_extension("displaced"), &bare).unwrap();
        assert!(open(&root).lookup(&binding).unwrap().is_some());
        fs::rename(&bare, bare.with_extension("displaced")).unwrap();
        bare_legacy(&root, bucket, url);
        assert!(open(&root).lookup(&binding).is_err());
        later
            .write_quarantine(bucket, BTreeSet::from([binding.endpoint_key().into()]))
            .unwrap();
        fs::remove_dir_all(&bare).unwrap();
        fs::rename(bare.with_extension("displaced"), &bare).unwrap();
        assert!(open(&root).lookup(&binding).is_err());

        let duplicates = tempfile::tempdir().unwrap();
        bare_legacy(&duplicates, bucket, url);
        bare_legacy(
            &duplicates,
            "another-bucket",
            "https://forge.example.test:443/org/repo.git",
        );
        let store = open(&duplicates);
        assert!(store.provisional(&binding).is_err());
        assert!(store.record_legacy_offline(bucket, &binding, url).is_err());
    }

    #[test]
    fn recovery_finishes_only_the_staged_publication_inode() {
        let root = tempfile::tempdir().unwrap();
        let store = open(&root);
        let binding = gitlab("https://forge.example.test/org/repo", "11");
        let layout = store.provisional(&binding).unwrap();
        let bucket = layout.bucket();
        let nonce = uuid::Uuid::new_v4();
        let staged = Path::new("staging").join(format!("{bucket}-{nonce}"));
        let bare = store.private.child(&staged, true).unwrap();
        init_empty(&bare, &binding).unwrap();
        let marker = StoreOwnerMarker {
            version: 1,
            bucket: bucket.into(),
            legacy: false,
            endpoint_key: binding.endpoint_key().into(),
            origin_url: binding.endpoint().into(),
            owner: binding.owner().clone(),
            volume_identity: store.root.identity().unwrap(),
            bare_identity: bare.identity().unwrap(),
        };
        let pending = Path::new("staging").join(format!("{bucket}.json"));
        let allocation_identity = store
            .lock(&allocation_lock(bucket))
            .unwrap()
            .identity()
            .unwrap();
        write_json(
            &store.private,
            &transfer_path(bucket),
            &TransferIntent {
                version: 1,
                bucket: bucket.into(),
                endpoint_key: binding.endpoint_key().into(),
                nonce,
                volume_identity: marker.volume_identity,
                stage_identity: marker.bare_identity,
                allocation_identity,
            },
        )
        .unwrap();
        write_json(
            &store.private,
            &pending,
            &PendingPublish {
                staged,
                marker: marker.clone(),
            },
        )
        .unwrap();
        assert!(store.verified_retention_scope().is_err());
        assert!(!layout.bare_path().exists());
        let store = open(&root);
        assert_eq!(store.lookup(&binding).unwrap().unwrap().marker(), &marker);
        assert!(!store.private.path().join(pending).exists());
        assert!(!store.private.path().join(transfer_path(bucket)).exists());
    }

    fn interrupted_transfer(
        store: &RepoStore,
        binding: &RepoBinding,
        write: impl FnOnce(&PinnedRoot),
    ) -> PathBuf {
        let layout = store.provisional(binding).unwrap();
        let mut stage = None;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = store.initialize(&layout, binding, |pinned| {
                let intent =
                    read_json::<TransferIntent>(&store.private, &transfer_path(layout.bucket()))
                        .unwrap()
                        .expect("transfer must have a durable stage claim before writing");
                assert_eq!(intent.stage_identity, pinned.identity().unwrap());
                assert_eq!(intent.volume_identity, store.root.identity().unwrap());
                assert_eq!(
                    store.private.path().join(intent.stage_path()),
                    pinned.path()
                );
                stage = Some(pinned.path().to_owned());
                write(pinned);
                std::panic::panic_any("simulated transfer interruption");
            });
        }));
        assert_eq!(
            result.unwrap_err().downcast_ref::<&str>(),
            Some(&"simulated transfer interruption"),
        );
        stage.unwrap()
    }

    #[test]
    fn restart_reclaims_only_abandoned_proven_stage_and_retry_reclaims_skipped_writer() {
        let root = tempfile::tempdir().unwrap();
        let store = open(&root);
        let active = gitlab("https://forge.example.test/org/active", "1");
        let abandoned = gitlab("https://forge.example.test/org/abandoned", "2");
        let swapped = gitlab("https://forge.example.test/org/swapped", "3");
        let partial =
            |stage: &PinnedRoot| fs::write(stage.path().join("partial.pack"), b"keep").unwrap();
        let active_stage = interrupted_transfer(&store, &active, partial);
        let abandoned_stage = interrupted_transfer(&store, &abandoned, partial);
        let swapped_stage = interrupted_transfer(&store, &swapped, partial);
        let active_layout = store.provisional(&active).unwrap();
        let writer = store
            .lock(&allocation_lock(active_layout.bucket()))
            .unwrap();
        let untracked = store.private.path().join("staging/unknown-clone");
        fs::create_dir(&untracked).unwrap();
        fs::write(untracked.join("unproven"), b"keep").unwrap();
        let displaced = swapped_stage.with_extension("displaced");
        fs::rename(&swapped_stage, &displaced).unwrap();
        fs::create_dir(&swapped_stage).unwrap();
        fs::write(swapped_stage.join("replacement"), b"keep").unwrap();

        assert!(store.verified_retention_scope().unwrap().is_empty());
        assert!(
            abandoned_stage.exists(),
            "inspection must not reclaim a stage"
        );
        let restarted = open(&root);
        assert!(!abandoned_stage.exists());
        assert_eq!(
            fs::read(active_stage.join("partial.pack")).unwrap(),
            b"keep"
        );
        assert_eq!(fs::read(displaced.join("partial.pack")).unwrap(), b"keep");
        assert_eq!(
            fs::read(swapped_stage.join("replacement")).unwrap(),
            b"keep"
        );
        assert_eq!(fs::read(untracked.join("unproven")).unwrap(), b"keep");
        assert!(restarted
            .initialize(&restarted.provisional(&swapped).unwrap(), &swapped, |_| {
                panic!("an unproven replacement stage must not be overwritten")
            })
            .is_err());
        let lock_path = store
            .private
            .path()
            .join(allocation_lock(active_layout.bucket()));
        let original_lock = lock_path.with_extension("displaced");
        fs::rename(&lock_path, &original_lock).unwrap();
        File::create(&lock_path).unwrap();
        // The replacement lock is acquirable, but it does not exclude
        // a writer that opened the original allocation inode.
        drop(open(&root));
        assert_eq!(
            fs::read(active_stage.join("partial.pack")).unwrap(),
            b"keep"
        );
        fs::rename(&original_lock, &lock_path).unwrap();
        drop(writer);
        restarted
            .initialize(&active_layout, &active, |new_stage| {
                assert!(!active_stage.exists(), "must reclaim before retry clone");
                init_empty(new_stage, &active)
            })
            .unwrap();
        assert!(!store
            .private
            .path()
            .join(transfer_path(active_layout.bucket()))
            .exists());
    }

    #[test]
    fn restart_reclaims_completed_clone_before_publication_and_retries_with_usable_worktree() {
        let upstream = tempfile::tempdir().unwrap();
        let source = bare_legacy(&upstream, "source", "/unused");
        let binding = RepoBinding::local(&source).unwrap();
        let transport =
            crate::repo::RepoTransport::from_binding(&binding, "", None, None, None).unwrap();
        let clone = |pinned: &PinnedRoot| {
            transport.clone_into(pinned, crate::git_transport::SPAWN_NETWORK_RETRY, None)
        };
        let volume = tempfile::tempdir().unwrap();
        let store = open(&volume);
        let completed = interrupted_transfer(&store, &binding, |pinned| clone(pinned).unwrap());
        assert!(completed.join("config.worktree").is_file());
        assert_eq!(
            git(&completed, &["rev-parse", "HEAD"]),
            git(&source, &["rev-parse", "HEAD"])
        );
        let layout = store.provisional(&binding).unwrap();
        assert!(!layout.bare_path().exists());
        drop(store);

        let restarted = open(&volume);
        assert!(!completed.exists());
        assert!(!restarted
            .private
            .path()
            .join(transfer_path(layout.bucket()))
            .exists());
        let resolved = restarted.initialize(&layout, &binding, clone).unwrap();
        let bare = resolved.bare().path();
        for (key, value) in [
            ("remote.origin.url", binding.endpoint()),
            ("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"),
            ("extensions.worktreeConfig", "true"),
            ("core.fsync", "committed,index"),
            ("core.logAllRefUpdates", "true"),
            ("core.bare", "true"),
        ] {
            assert_eq!(git(bare, &["config", "--get", key]), value);
        }
        let cwd = add_checkout(&volume, bare, layout.bucket(), "17", "agent");
        assert_eq!(git(&cwd, &["status", "--porcelain"]), "");
        assert_eq!(
            git(&cwd, &["rev-parse", "HEAD"]),
            git(&source, &["rev-parse", "HEAD"])
        );
    }

    #[test]
    fn legacy_first_use_keeps_the_frozen_default_port_and_checks_the_effective_owner() {
        let volume = tempfile::tempdir().unwrap();
        let frozen = "https://forge.example.test:443/group/repo";
        let binding = gitlab("https://forge.example.test/group/repo", "11");
        let bucket = "forge.example.test:443-group-repo";
        // Use an independent local fixture for the published history.
        let upstream = tempfile::tempdir().unwrap();
        let source = bare_legacy(&upstream, "source", frozen);
        let transport = crate::repo::RepoTransport::from_binding(
            &RepoBinding::local(&source).unwrap(),
            "",
            None,
            None,
            None,
        )
        .unwrap();
        let bare = volume.path().join(format!("{bucket}.git"));
        git(
            volume.path(),
            &[
                "clone",
                "--bare",
                source.to_str().unwrap(),
                bare.to_str().unwrap(),
            ],
        );
        git(&bare, &["remote", "set-url", "origin", frozen]);
        let cwd = add_checkout(&volume, &bare, bucket, "17", "validator");
        let second = add_checkout(&volume, &bare, bucket, "18", "validator-two");
        let original = PinnedRoot::admit(&second, false).unwrap();
        fs::write(second.join("notes"), "keep").unwrap();
        let store = open(&volume);
        let layout = store.provisional(&binding).unwrap();
        assert_eq!(layout.bucket(), bucket);
        let park = crate::types::LegacyPark {
            wake_generation: None,
            local_branch: None,
            siblings: vec![],
            frozen_repo_url: frozen.into(),
            runtime_id: "runtime".into(),
            execution_generation: 1,
            spawn_incarnation_id: uuid::Uuid::new_v4(),
            worktree_path: cwd.clone(),
            published_heads: vec![],
        };
        let preparation = crate::repo::Preparation {
            control: crate::git_transport::OperationControl {
                deadline: std::time::Instant::now() + LOCAL_GIT_TIMEOUT,
                cancelled: vec![],
                progress: None,
            },
            progress: tokio::sync::watch::channel(Default::default()).0,
        };
        store
            .adopt_parked(
                &layout,
                &binding,
                &park,
                &transport,
                &preparation,
                |candidate, _| store.verify_workspace(candidate, &cwd).map(|_| ()),
            )
            .unwrap();
        // The new worker selects the marked legacy alias through the canonical route.
        let worker = store
            .initialize(&layout, &binding, |_| panic!("unexpected clone"))
            .unwrap();
        let worker_path = add_checkout(&volume, &bare, worker.layout().bucket(), "19", "worker");
        store.verify_workspace(&worker, &worker_path).unwrap();

        let reopened = open(&volume);
        let second_park = crate::types::LegacyPark {
            spawn_incarnation_id: uuid::Uuid::new_v4(),
            worktree_path: second.clone(),
            ..park
        };
        let selected = reopened.provisional(&binding).unwrap();
        assert_eq!(selected.worktree_path("18").unwrap(), second);
        reopened
            .adopt_parked(
                &selected,
                &binding,
                &second_park,
                &transport,
                &preparation,
                |candidate, _| reopened.verify_workspace(candidate, &second).map(|_| ()),
            )
            .unwrap();
        let resolved = reopened.lookup(&binding).unwrap().unwrap();
        let pinned = reopened.verify_workspace(&resolved, &second).unwrap();
        assert_eq!(pinned.identity().unwrap(), original.identity().unwrap());
        assert_eq!(fs::read(second.join("notes")).unwrap(), b"keep");
        assert_eq!(resolved.marker().origin_url, frozen);
        assert_eq!(resolved.layout().worktree_path("17").unwrap(), cwd);
        assert!(reopened.lookup(&gitlab(frozen, "12")).is_err());
    }

    #[test]
    fn legacy_http_alias_reserves_exact_dirty_cwd_and_unpublished_commit_after_restart() {
        let root = tempfile::tempdir().unwrap();
        let http = "http://forge.example.test:443/org/a-b/c.git";
        let https = "https://forge.example.test/org/a-b/c/";
        let old_bucket = "forge.example.test:443-org-a-b-c";
        let bare = bare_legacy(
            &root,
            old_bucket,
            "https://forge.example.test:443/org/a-b/c.git",
        );
        let cwd = add_checkout(&root, &bare, old_bucket, "17", "agent");
        let sibling = add_checkout(&root, &bare, old_bucket, "18", "sibling");
        let dangling = add_checkout(&root, &bare, old_bucket, "19", "stale");
        fs::remove_dir_all(dangling).unwrap();
        git(&cwd, &["commit", "--allow-empty", "-m", "unpublished"]);
        let head = git(&cwd, &["rev-parse", "HEAD"]);
        fs::write(cwd.join("tracked"), "dirty").unwrap();
        git(
            &sibling,
            &["commit", "--allow-empty", "-m", "sibling unpublished"],
        );
        let sibling_head = git(&sibling, &["rev-parse", "HEAD"]);
        fs::write(sibling.join("untracked"), "sibling dirty").unwrap();
        let binding = gitlab(http, "11");
        let first = open(&root);
        assert!(first.lookup(&gitlab(https, "11")).is_err());
        assert_eq!(
            first.provisional(&gitlab(https, "11")).unwrap().bucket(),
            old_bucket
        );
        let receipt = first
            .record_legacy_offline(old_bucket, &binding, http)
            .unwrap();
        assert_eq!(receipt.worktree_paths, vec![cwd.clone(), sibling.clone()]);
        drop(first);

        let next = open(&root);
        for (spelling, id, path) in [(http, "17", &cwd), (https, "18", &sibling)] {
            let alias = gitlab(spelling, "11");
            let result = next
                .initialize(&next.provisional(&alias).unwrap(), &alias, |_| {
                    panic!("an alias cannot allocate its own store")
                })
                .unwrap();
            assert_eq!(&result.layout().worktree_path(id).unwrap(), path);
            next.verify_workspace(&result, path).unwrap();
        }
        assert!(next.lookup(&gitlab(https, "12")).is_err());
        let interrupted = cwd.parent().unwrap().join("20");
        fs::create_dir(&interrupted).unwrap();
        for _ in 0..2 {
            let reopened = open(&root);
            assert!(reopened.lookup_inventory(&binding).is_err());
            let found = reopened.lookup(&binding).unwrap().unwrap();
            reopened.verify_workspace(&found, &cwd).unwrap();
            assert!(interrupted.is_dir());
        }
        assert_eq!(git(&cwd, &["rev-parse", "HEAD"]), head);
        assert_eq!(fs::read_to_string(cwd.join("tracked")).unwrap(), "dirty");
        assert_eq!(git(&sibling, &["rev-parse", "HEAD"]), sibling_head);
        assert_eq!(
            fs::read_to_string(sibling.join("untracked")).unwrap(),
            "sibling dirty"
        );
    }

    #[test]
    fn concurrent_aliases_share_one_publication_and_flattened_collisions_split() {
        let root = tempfile::tempdir().unwrap();
        let store = open(&root);
        let a = gitlab("http://forge.example.test/org/a-b/c.git", "11");
        let alias = gitlab("https://forge.example.test/org/a-b/c/", "11");
        let b = gitlab("https://forge.example.test/org/a/b-c", "12");
        assert_eq!(
            super::super::normalize_repo_name(a.endpoint()),
            super::super::normalize_repo_name(b.endpoint())
        );
        let clones = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            let join = |binding: &RepoBinding| {
                let layout = store.provisional(binding).unwrap();
                let binding = binding.clone();
                let store = &store;
                let clones = &clones;
                scope.spawn(move || {
                    store
                        .initialize(&layout, &binding, |bare| {
                            clones.fetch_add(1, Ordering::SeqCst);
                            init_empty(bare, &binding)
                        })
                        .unwrap()
                        .layout
                })
            };
            let first = join(&a);
            let second = join(&alias);
            let third = join(&b);
            assert_eq!(first.join().unwrap(), second.join().unwrap());
            assert_ne!(third.join().unwrap(), store.provisional(&a).unwrap());
        });
        assert_eq!(clones.load(Ordering::SeqCst), 2);
        let store = open(&root);
        assert_ne!(
            store.lookup(&a).unwrap().unwrap().marker().bare_identity,
            store.lookup(&b).unwrap().unwrap().marker().bare_identity
        );
    }

    #[test]
    fn quarantine_and_unmarked_legacy_cannot_be_bypassed_by_replacement_or_alias() {
        let root = tempfile::tempdir().unwrap();
        let a = "https://forge.example.test/org/a-b/c.git";
        let b = "https://forge.example.test/org/a/b-c.git";
        let bucket = "forge.example.test-org-a-b-c";
        let bare = bare_legacy(&root, bucket, a);
        let cwd = add_checkout(&root, &bare, bucket, "17", "agent");
        let original = git(&cwd, &["rev-parse", "HEAD"]);
        assert!(open(&root).lookup(&gitlab(a, "11")).is_err());
        git(&bare, &["remote", "set-url", "origin", b]);
        RepoStore::quarantine_offline(
            PinnedRoot::admit(root.path(), false).unwrap(),
            bucket,
            &[a.into(), b.into()],
        )
        .unwrap();
        for url in [b, a] {
            let store = open(&root);
            assert!(store.lookup(&gitlab(url, "12")).is_err());
            assert!(store.provisional(&gitlab(url, "12")).is_err());
        }
        assert_eq!(git(&cwd, &["rev-parse", "HEAD"]), original);
    }

    #[test]
    fn exact_partial_unlink_keeps_dirty_sibling_usable_and_refuses_replacement_inode() {
        let root = tempfile::tempdir().unwrap();
        let url = "https://forge.example.test/org/repo";
        let bucket = "forge.example.test-org-repo";
        let bare = bare_legacy(&root, bucket, url);
        let removing = add_checkout(&root, &bare, bucket, "17", "remove");
        let parked = add_checkout(&root, &bare, bucket, "18", "keep");
        fs::write(parked.join("new"), "keep this").unwrap();
        let binding = gitlab(url, "11");
        let store = open(&root);
        store.record_legacy_offline(bucket, &binding, url).unwrap();
        let resolved = store.lookup(&binding).unwrap().unwrap();
        let proof = store
            .record_pre_unlink(&resolved, &removing, "17", 1, uuid::Uuid::new_v4())
            .unwrap();
        let reg = store
            .verify_registration(&resolved, &removing)
            .unwrap()
            .1
            .path()
            .to_owned();
        fs::remove_file(removing.join(".git")).unwrap();
        drop(store);
        let store = open(&root);
        let resolved = store.lookup(&binding).unwrap().unwrap();
        store.verify_workspace(&resolved, &parked).unwrap();
        assert_eq!(fs::read_to_string(parked.join("new")).unwrap(), "keep this");
        assert!(store.verify_workspace(&resolved, &removing).is_err());
        fs::write(reg.join("locked"), "operator").unwrap();
        fs::write(removing.join("notes"), "untouched").unwrap();
        let err = store.resume_partial_unlink(&resolved, &proof).unwrap_err();
        assert!(err.to_string().contains("registration is locked"));
        assert_eq!(fs::read(removing.join("notes")).unwrap(), b"untouched");
        fs::remove_file(reg.join("locked")).unwrap();
        assert!(store
            .resume_partial_unlink(&resolved, &proof)
            .unwrap()
            .is_some());
        fs::rename(&removing, removing.with_extension("displaced")).unwrap();
        fs::create_dir(&removing).unwrap();
        assert!(store.resume_partial_unlink(&resolved, &proof).is_err());
        assert!(removing.exists());
        fs::remove_dir(&removing).unwrap();
        fs::rename(removing.with_extension("displaced"), &removing).unwrap();
        fs::remove_dir_all(&removing).unwrap();

        // Crash after the rename and a partial admin-directory deletion.
        let staging = bare.join("unc-worktree-pruned");
        fs::create_dir(&staging).unwrap();
        let staged = staging.join(sha256_hex(
            proof.workspace_relative.as_os_str().as_encoded_bytes(),
        ));
        fs::rename(reg, &staged).unwrap();
        fs::remove_file(staged.join("gitdir")).unwrap();
        drop(store);
        let store = open(&root);
        let resolved = store.lookup(&binding).unwrap().unwrap();
        store.verify_workspace(&resolved, &parked).unwrap();
        assert!(store
            .resume_partial_unlink(&resolved, &proof)
            .unwrap()
            .is_none());
        store.prune_absent_workspace(&resolved, &removing).unwrap();
        assert!(!staged.exists());
        store.finish_partial_unlink(&proof).unwrap();
        store.finish_partial_unlink(&proof).unwrap();
        assert!(store.partial_unlink_proof(&removing).unwrap().is_none());
        assert_eq!(fs::read(parked.join("new")).unwrap(), b"keep this");
    }
}
