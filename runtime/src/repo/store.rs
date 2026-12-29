//! Finds the bare store folder of a repository and publishes new clones.
//!
//! Agents share a store and may register their own checkouts in it, so nothing
//! here depends on which worktrees a store has.

use std::collections::BTreeMap;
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
type Inode = (u64, u64);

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

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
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

/// The recorded repository of one store folder.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StoreOwnerMarker {
    pub version: u8,
    pub bucket: String,
    /// The folder is named after the flattened URL instead of the endpoint key.
    pub legacy: bool,
    pub endpoint_key: String,
    /// Tokenless URL of the repository.
    pub origin_url: String,
    pub owner: RepoOwner,
    pub volume_identity: Inode,
    pub bare_identity: Inode,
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

/// Endpoint key to store folder.
type Index = BTreeMap<String, String>;

/// The store folders of one volume. Opening reads the filesystem and must run
/// off the async lane. `provisional` uses only the cached index.
#[derive(Clone)]
pub struct RepoStore {
    root: PinnedRoot,
    private: PinnedRoot,
    index: Arc<RwLock<Index>>,
}

impl RepoStore {
    pub fn open(root: PinnedRoot) -> io::Result<Self> {
        let private = root.child(Path::new(PRIVATE), true)?;
        fs::set_permissions(private.descriptor_path(), fs::Permissions::from_mode(0o700))?;
        for dir in ["owners", "staging", "allocations", "transfers"] {
            private.child(Path::new(dir), true)?;
        }
        // Neither directory carries any meaning. Their files would otherwise
        // stay on the volume forever.
        for unused in ["quarantine", "partial"] {
            match private.remove_dir_all(Path::new(unused)) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => {
                    tracing::warn!(%error, unused, "could not remove unused Git store metadata");
                }
                _ => {}
            }
        }
        let store = Self {
            root,
            private,
            index: Arc::default(),
        };
        {
            let _lock = store.lock("volume.lock")?;
            // Publication wins over a transfer claim for the same stage.
            store.refresh()?;
        }
        store.recover_transfers()?;
        Ok(store)
    }

    pub fn root(&self) -> &PinnedRoot {
        &self.root
    }

    /// The recorded stores of a volume, without creating or changing anything.
    /// A store that has no usable record is left out.
    pub fn recorded_at(root: PinnedRoot) -> io::Result<Vec<StoreOwnerMarker>> {
        let Some(private) = optional_dir(&root, Path::new(PRIVATE))? else {
            return Ok(vec![]);
        };
        let store = Self {
            root,
            private,
            index: Arc::default(),
        };
        let mut markers = vec![];
        for (bucket, bare) in store.stores()? {
            markers.extend(store.recorded(&bucket, &bare)?);
        }
        Ok(markers)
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
        let index = self.scan()?;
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
        Ok(self.select_layout(&index, binding))
    }

    fn select_layout(&self, index: &Index, binding: &RepoBinding) -> RepoLayout {
        let key = binding.endpoint_key();
        match index.get(key) {
            Some(bucket) => self.layout(bucket),
            None => self.layout(&key_leaf(key)),
        }
    }

    /// The store of a repository, or `None` before its first clone. Records
    /// the repository when the folder has no current record of it.
    pub fn lookup(&self, binding: &RepoBinding) -> io::Result<Option<ResolvedRepo>> {
        self.lookup_layout(&self.provisional(binding)?, binding)
    }

    /// The store in a named folder, or `None` when no recorded store is there.
    pub fn lookup_bucket(&self, bucket: &str) -> io::Result<Option<ResolvedRepo>> {
        let Some(bare) = self.bare(bucket)? else {
            return Ok(None);
        };
        Ok(self.recorded(bucket, &bare)?.map(|marker| ResolvedRepo {
            layout: self.layout(bucket),
            bare,
            marker,
        }))
    }

    /// The bare folder itself, whether or not its repository is recorded.
    pub(crate) fn bare(&self, bucket: &str) -> io::Result<Option<PinnedRoot>> {
        validate_bucket(bucket)?;
        optional_dir(&self.root, &self.layout(bucket).bare_relative())
    }

    fn lookup_layout(
        &self,
        layout: &RepoLayout,
        binding: &RepoBinding,
    ) -> io::Result<Option<ResolvedRepo>> {
        let bucket = layout.bucket();
        let Some(bare) = self.bare(bucket)? else {
            return Ok(None);
        };
        let recorded = self.recorded(bucket, &bare)?;
        let key = match &recorded {
            Some(marker) => marker.endpoint_key.clone(),
            None => stored_endpoint_key(&bare)?,
        };
        if key != binding.endpoint_key() {
            return Err(invalid("Git store folder holds a different repository"));
        }
        let marker = match recorded.filter(|marker| marker.owner == *binding.owner()) {
            Some(marker) => marker,
            None => {
                let marker = self.marker(layout, &bare, binding)?;
                write_json(&self.private, &owner_path(bucket), &marker)?;
                marker
            }
        };
        Ok(Some(ResolvedRepo {
            layout: layout.clone(),
            bare,
            marker,
        }))
    }

    fn marker(
        &self,
        layout: &RepoLayout,
        bare: &PinnedRoot,
        binding: &RepoBinding,
    ) -> io::Result<StoreOwnerMarker> {
        Ok(StoreOwnerMarker {
            version: 1,
            bucket: layout.bucket().into(),
            legacy: !layout.bucket().starts_with(KEY_PREFIX),
            endpoint_key: binding.endpoint_key().into(),
            origin_url: binding.endpoint().into(),
            owner: binding.owner().clone(),
            volume_identity: self.root.identity()?,
            bare_identity: bare.identity()?,
        })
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
        fn fs_error(e: io::Error) -> WorktreeCliError {
            WorktreeCliError::CommandFailed(format!("Git store: {e}"))
        }
        validate_bucket(expected.bucket()).map_err(fs_error)?;
        let bucket = expected.bucket();
        let bucket_lock = self.lock(&allocation_lock(bucket)).map_err(fs_error)?;
        let existing = {
            let _lock = self.lock("volume.lock").map_err(fs_error)?;
            let index = self.refresh().map_err(fs_error)?;
            if self.select_layout(&index, binding) != *expected {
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
            return Err(fs_error(invalid("Git store disappeared")));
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
        if stored_endpoint_key(&staged).map_err(fs_error)? != binding.endpoint_key() {
            return Err(fs_error(invalid(
                "new Git store origin differs from its repository",
            )));
        }
        let marker = self.marker(expected, &staged, binding).map_err(fs_error)?;
        let _lock = self.lock("volume.lock").map_err(fs_error)?;
        let index = self.refresh().map_err(fs_error)?;
        if self.select_layout(&index, binding) != *expected
            || self.bare(bucket).map_err(fs_error)?.is_some()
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
        write_json(
            &self.private,
            &pending_path(bucket),
            &PendingPublish {
                staged: stage_relative,
                marker,
            },
        )
        .map_err(fs_error)?;
        staging.sync_directory().map_err(fs_error)?;
        self.finish_publish(bucket).map_err(fs_error)?;
        self.retire_transfer(bucket).map_err(fs_error)?;
        self.refresh().map_err(fs_error)?;
        self.lookup_layout(expected, binding)
            .map_err(fs_error)?
            .ok_or_else(|| fs_error(invalid("published Git store is missing")))
    }

    fn finish_publish(&self, bucket: &str) -> io::Result<()> {
        let pending_path = pending_path(bucket);
        let pending: PendingPublish = read_json(&self.private, &pending_path)?
            .ok_or_else(|| invalid("missing Git store publication proof"))?;
        let marker = pending.marker;
        let layout = self.layout(bucket);
        if marker.bucket != bucket
            || marker.legacy
            || marker.volume_identity != self.root.identity()?
            || bucket != key_leaf(&marker.endpoint_key)
            || pending.staged.parent() != Some(Path::new("staging"))
            || !pending
                .staged
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(bucket))
        {
            return Err(invalid("invalid Git store publication proof"));
        }
        let destination = self.root.directory_identity(&layout.bare_relative())?;
        let staged = self.private.directory_identity(&pending.staged)?;
        match (destination, staged) {
            (Some(current), None) if current == marker.bare_identity => {}
            (None, Some(current)) if current == marker.bare_identity => {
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
        write_json(&self.private, &owner_path(bucket), &marker)?;
        self.private
            .child(Path::new("owners"), false)?
            .sync_directory()?;
        self.private.remove_regular(&pending_path)?;
        File::open(self.private.descriptor_path().join("staging"))?.sync_all()
    }

    /// Caller holds the volume lock.
    fn finish_interrupted_publications(&self) -> io::Result<()> {
        let staging = self.private.child(Path::new("staging"), false)?;
        for entry in fs::read_dir(staging.descriptor_path())? {
            let name = entry?.file_name();
            let Some(bucket) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".json"))
                .filter(|bucket| is_key_leaf(bucket))
            else {
                continue;
            };
            if let Err(error) = self.finish_publish(bucket) {
                tracing::warn!(bucket, %error, "interrupted Git store publication not finished");
                // Unusable evidence would block every later clone of this store.
                if error.kind() == io::ErrorKind::InvalidData {
                    self.private.remove_regular(&pending_path(bucket))?;
                }
            }
        }
        Ok(())
    }

    /// Every bare folder that can be opened.
    pub(crate) fn stores(&self) -> io::Result<Vec<(String, PinnedRoot)>> {
        let mut stores = vec![];
        for entry in fs::read_dir(self.root.descriptor_path())? {
            let name = entry?.file_name();
            let Some(bucket) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".git"))
                .filter(|bucket| validate_bucket(bucket).is_ok())
            else {
                continue;
            };
            match self.root.child(Path::new(&name), false) {
                Ok(bare) => stores.push((bucket.to_owned(), bare)),
                Err(error) => tracing::warn!(bucket, %error, "skipping unreadable Git store"),
            }
        }
        Ok(stores)
    }

    /// Caller holds the volume lock.
    fn scan(&self) -> io::Result<Index> {
        self.finish_interrupted_publications()?;
        // Of several folders for one repository, prefer the recorded one, then
        // the one named after the flattened URL.
        let mut ranked = BTreeMap::new();
        for (bucket, bare) in self.stores()? {
            let recorded = self.recorded(&bucket, &bare)?;
            let rank = (recorded.is_none(), bucket.starts_with(KEY_PREFIX));
            // Agents can edit the shared config, so a record wins over it.
            let key = match recorded {
                Some(marker) => marker.endpoint_key,
                None => match stored_endpoint_key(&bare) {
                    Ok(key) => key,
                    Err(error) => {
                        tracing::warn!(bucket, %error, "skipping Git store without a usable origin");
                        continue;
                    }
                },
            };
            let candidate = (rank, bucket);
            ranked
                .entry(key)
                .and_modify(|best| {
                    if candidate < *best {
                        *best = candidate.clone();
                    }
                })
                .or_insert(candidate);
        }
        Ok(ranked
            .into_iter()
            .map(|(key, (_, bucket))| (key, bucket))
            .collect())
    }

    /// The record of this exact folder. One left by a replaced folder or by
    /// another volume is out of date and counts as absent.
    fn recorded(&self, bucket: &str, bare: &PinnedRoot) -> io::Result<Option<StoreOwnerMarker>> {
        let marker = match read_json::<StoreOwnerMarker>(&self.private, &owner_path(bucket)) {
            Ok(marker) => marker,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                tracing::warn!(bucket, %error, "ignoring unreadable Git store record");
                None
            }
            Err(error) => return Err(error),
        };
        let (volume, identity) = (self.root.identity()?, bare.identity()?);
        Ok(marker.filter(|marker| {
            marker.version == 1
                && marker.bucket == bucket
                && marker.volume_identity == volume
                && marker.bare_identity == identity
        }))
    }

    /// Open an agent's checkout, or a checkout in an agent's scratch folder.
    pub fn open_workspace(&self, store: &ResolvedRepo, path: &Path) -> io::Result<PinnedRoot> {
        let relative = path
            .strip_prefix(self.root.path())
            .map_err(|_| invalid("workspace is outside the admitted volume"))?;
        match path_parts(relative)?.as_slice() {
            ["worktrees", bucket, _] if *bucket == store.bucket() => {}
            ["agents", _, "scratch", _] => {}
            _ => {
                return Err(invalid(
                    "workspace path does not match the Git store layout",
                ))
            }
        }
        self.root.child(relative, false)
    }

    /// The store a checkout's `.git` file points at, or `None` when the folder
    /// is not a checkout of a store on this volume.
    pub(crate) fn checkout_bucket(&self, workspace: &PinnedRoot) -> io::Result<Option<String>> {
        let pointer = match read_regular(workspace, Path::new(".git")) {
            Ok(pointer) => pointer,
            // A plain clone has a `.git` directory.
            Err(_) if workspace.directory_identity(Path::new(".git"))?.is_some() => None,
            Err(error) => return Err(error),
        };
        let bucket = pointer
            .as_deref()
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .and_then(|value| value.trim_end().strip_prefix("gitdir: "))
            .and_then(|path| Path::new(path).strip_prefix(self.root.path()).ok())
            .and_then(|relative| match path_parts(relative).ok()?.as_slice() {
                [bare, "worktrees", _] => bare.strip_suffix(".git").map(str::to_owned),
                _ => None,
            })
            .filter(|bucket| validate_bucket(bucket).is_ok());
        Ok(bucket)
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

fn path_parts(path: &Path) -> io::Result<Vec<&str>> {
    path.components()
        .map(|component| match component {
            Component::Normal(part) => part
                .to_str()
                .filter(|part| crate::engine::is_safe_filename(part))
                .ok_or_else(|| invalid("invalid workspace path component")),
            _ => Err(invalid("workspace path is not confined")),
        })
        .collect()
}

/// The endpoint key of a bare repository's `origin`.
fn stored_endpoint_key(bare: &PinnedRoot) -> io::Result<String> {
    if read_regular(bare, Path::new("HEAD"))?.is_none() {
        return Err(invalid("Git store has no HEAD"));
    }
    bare.child(Path::new("objects"), false)?;
    bare.child(Path::new("refs"), false)?;
    let config = Path::new("config");
    bare.open_regular(config)?;
    let out = crate::sandbox::git_worktree_command(&bare.descriptor_path())
        .args(["config", "--no-includes", "--file"])
        .arg(bare.descriptor_path().join(config))
        .args(["--get", "remote.origin.url"])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT)?;
    if !out.status.success() {
        return Err(invalid("Git store has no local origin"));
    }
    let origin =
        std::str::from_utf8(&out.stdout).map_err(|_| invalid("non UTF-8 Git store origin"))?;
    endpoint_key(&effective_git_endpoint(origin.trim_end_matches('\n'))?)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::GitProviderKind;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    const URL: &str = "https://forge.example.test/org/repo";
    const BUCKET: &str = "forge.example.test-org-repo";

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

    fn bare_clone(root: &TempDir, bucket: &str, stored_origin: &str) -> PathBuf {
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

    fn reuse(store: &RepoStore, binding: &RepoBinding) -> ResolvedRepo {
        store
            .initialize(&store.provisional(binding).unwrap(), binding, |_| {
                panic!("an existing store must not be cloned again")
            })
            .unwrap()
    }

    #[test]
    fn an_old_store_is_reused_in_place_whatever_worktrees_it_has() {
        let root = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        // Earlier runtimes stored spellings with a port, a suffix or a token.
        for origin in [
            URL,
            "https://forge.example.test:443/org/repo.git",
            "https://oauth2:secret@forge.example.test/org/repo.git",
        ] {
            let bare = bare_clone(&root, BUCKET, origin);
            let cwd = add_checkout(&root, &bare, BUCKET, "17", "agent");
            fs::write(cwd.join("notes"), "keep").unwrap();
            let handmade = [
                bare.join(".claude/worktrees/agent-1"),
                elsewhere.path().join("checkout"),
                root.path().join("agents/17/scratch/base"),
                root.path().join("worktrees/another-bucket/18"),
            ];
            for path in &handmade {
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                git(
                    &bare,
                    &["worktree", "add", "--detach", path.to_str().unwrap()],
                );
            }
            fs::create_dir_all(bare.join("worktrees/broken")).unwrap();
            fs::write(root.path().join("worktrees").join(BUCKET).join("file"), "").unwrap();
            let private = root.path().join(PRIVATE);
            fs::create_dir_all(private.join("quarantine")).unwrap();
            fs::write(
                private.join(format!("quarantine/{BUCKET}.json")),
                r#"{"version":1,"bucket":"forge.example.test-org-repo","endpointKeys":["https://forge.example.test/org/repo"]}"#,
            )
            .unwrap();

            let binding = gitlab(URL, "11");
            let config_lock = bare.join("config.lock");
            fs::write(&config_lock, b"held by another writer").unwrap();
            let store = open(&root);
            assert!(!private.join("quarantine").exists());
            let resolved = reuse(&store, &binding);
            assert_eq!(
                fs::read(&config_lock).expect("reuse preserves the Git config lock"),
                b"held by another writer"
            );
            assert_eq!(resolved.bucket(), BUCKET);
            assert_eq!(resolved.marker().origin_url, URL);
            let pinned = store.open_workspace(&resolved, &cwd).unwrap();
            assert_eq!(fs::read(pinned.path().join("notes")).unwrap(), b"keep");
            assert_eq!(
                store.checkout_bucket(&pinned).unwrap().as_deref(),
                Some(BUCKET)
            );
            for path in &handmade {
                assert!(path.join("tracked").is_file());
            }
            assert_eq!(
                RepoStore::recorded_at(store.root().clone()).unwrap(),
                [resolved.marker().clone()]
            );

            for dir in [
                &bare,
                &private,
                &root.path().join("worktrees"),
                &root.path().join("agents"),
                &elsewhere.path().join("checkout"),
            ] {
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }

    #[test]
    fn a_workspace_opens_only_at_a_path_the_runtime_allocates() {
        let root = tempfile::tempdir().unwrap();
        let bare = bare_clone(&root, BUCKET, URL);
        let cwd = add_checkout(&root, &bare, BUCKET, "17", "agent");
        let store = open(&root);
        let resolved = store.lookup(&gitlab(URL, "11")).unwrap().unwrap();
        store.open_workspace(&resolved, &cwd).unwrap();
        let other = add_checkout(&root, &bare, "another", "17", "other");
        let link = root.path().join("worktrees").join(BUCKET).join("18");
        std::os::unix::fs::symlink(&other, &link).unwrap();
        for path in [&bare, &other, &link, &cwd.join("../17"), Path::new("/tmp")] {
            assert!(store.open_workspace(&resolved, path).is_err(), "{path:?}");
        }
    }

    #[test]
    fn an_unusable_store_does_not_affect_others() {
        let root = tempfile::tempdir().unwrap();
        bare_clone(&root, BUCKET, URL);
        let broken = root.path().join("broken.git");
        fs::create_dir(&broken).unwrap();
        fs::write(broken.join("notes"), "keep").unwrap();
        std::os::unix::fs::symlink(&broken, root.path().join("linked.git")).unwrap();
        fs::create_dir_all(root.path().join(PRIVATE).join("owners")).unwrap();
        fs::write(
            root.path()
                .join(PRIVATE)
                .join(format!("owners/{BUCKET}.json")),
            "not json",
        )
        .unwrap();
        let store = open(&root);
        assert_eq!(reuse(&store, &gitlab(URL, "11")).bucket(), BUCKET);
        let other = gitlab("https://forge.example.test/other/repo", "12");
        let layout = store.provisional(&other).unwrap();
        store
            .initialize(&layout, &other, |stage| init_empty(stage, &other))
            .unwrap();
        assert!(store.lookup_bucket("broken").unwrap().is_none());
        assert_eq!(fs::read(broken.join("notes")).unwrap(), b"keep");
    }

    #[test]
    fn initialize_refuses_a_symlink_at_the_bare_destination() {
        let root = tempfile::tempdir().unwrap();
        let store = open(&root);
        let binding = gitlab(URL, "11");
        let layout = store.provisional(&binding).unwrap();
        let destination = layout.bare_path();

        let outside = tempfile::tempdir().unwrap();
        let target = bare_clone(&outside, "outside", URL);
        let sentinel = target.join("notes");
        fs::write(&sentinel, b"outside store data").unwrap();
        let config = fs::read(target.join("config")).unwrap();
        std::os::unix::fs::symlink(&target, &destination).unwrap();

        let mut clones = 0;
        let result = store.initialize(&layout, &binding, |stage| {
            clones += 1;
            init_empty(stage, &binding)
        });
        result.expect_err("the symlink must not be used as a bare store");
        assert_eq!(clones, 0, "a symlink must block allocation before cloning");
        assert_eq!(fs::read_link(&destination).unwrap(), target);
        assert_eq!(fs::read(sentinel).unwrap(), b"outside store data");
        assert_eq!(fs::read(target.join("config")).unwrap(), config);
    }

    #[test]
    fn initialize_preserves_registrations_and_local_refs_of_a_damaged_store() {
        let root = tempfile::tempdir().unwrap();
        let store = open(&root);
        let binding = gitlab(URL, "11");
        let layout = store.provisional(&binding).unwrap();
        let bare = bare_clone(&root, layout.bucket(), URL);
        add_checkout(&root, &bare, layout.bucket(), "agent-7", "wip");
        let registration = bare.join("worktrees/agent-7/gitdir");
        let local_ref = bare.join("refs/heads/wip");
        let backlink = fs::read(&registration).unwrap();
        let tip = fs::read(&local_ref).unwrap();
        fs::remove_file(bare.join("HEAD")).unwrap();

        let mut clones = 0;
        let error = store
            .initialize(&layout, &binding, |stage| {
                clones += 1;
                init_empty(stage, &binding)
            })
            .expect_err("the damaged store must not be initialized again");
        assert!(
            error.to_string().contains("Git store has no HEAD"),
            "{error}"
        );
        assert_eq!(clones, 0, "a damaged store must block cloning");
        assert_eq!(fs::read(registration).unwrap(), backlink);
        assert_eq!(fs::read(local_ref).unwrap(), tip);
    }

    #[test]
    fn a_recorded_store_survives_an_edited_origin_and_a_replaced_folder_is_recorded_again() {
        let root = tempfile::tempdir().unwrap();
        let bare = bare_clone(&root, BUCKET, URL);
        let binding = gitlab(URL, "11");
        let first = reuse(&open(&root), &binding);
        // Every checkout shares this config, so any agent can change it.
        git(
            &bare,
            &["remote", "set-url", "origin", "https://elsewhere.test/a/b"],
        );
        assert_eq!(reuse(&open(&root), &binding).marker(), first.marker());

        fs::rename(&bare, bare.with_extension("displaced")).unwrap();
        bare_clone(&root, BUCKET, URL);
        let replaced = reuse(&open(&root), &binding);
        assert_eq!(replaced.bucket(), BUCKET);
        assert_ne!(
            replaced.marker().bare_identity,
            first.marker().bare_identity
        );
        // A repository recreated at the same URL has another id.
        let recreated = gitlab(URL, "12");
        assert_eq!(
            reuse(&open(&root), &recreated).marker().owner,
            *recreated.owner()
        );
    }

    #[test]
    fn duplicate_folders_resolve_to_the_recorded_then_the_flattened_one() {
        let root = tempfile::tempdir().unwrap();
        let binding = gitlab(URL, "11");
        bare_clone(&root, &key_leaf(binding.endpoint_key()), URL);
        bare_clone(&root, BUCKET, URL);
        assert_eq!(open(&root).provisional(&binding).unwrap().bucket(), BUCKET);

        let keyed = key_leaf(binding.endpoint_key());
        let store = open(&root);
        store
            .lookup_layout(&store.layout(&keyed), &binding)
            .unwrap()
            .unwrap();
        assert_eq!(open(&root).provisional(&binding).unwrap().bucket(), keyed);
    }

    #[test]
    fn a_store_with_thousands_of_branches_stays_usable() {
        let root = tempfile::tempdir().unwrap();
        let bare = bare_clone(&root, BUCKET, URL);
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
        assert_eq!(reuse(&open(&root), &gitlab(URL, "11")).bucket(), BUCKET);
    }

    #[test]
    fn recovery_finishes_only_the_staged_publication_inode() {
        let root = tempfile::tempdir().unwrap();
        let store = open(&root);
        let binding = gitlab(URL, "11");
        let layout = store.provisional(&binding).unwrap();
        let bucket = layout.bucket();
        let nonce = uuid::Uuid::new_v4();
        let staged = Path::new("staging").join(format!("{bucket}-{nonce}"));
        let bare = store.private.child(&staged, true).unwrap();
        init_empty(&bare, &binding).unwrap();
        let marker = store.marker(&layout, &bare, &binding).unwrap();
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
            &pending_path(bucket),
            &PendingPublish {
                staged,
                marker: marker.clone(),
            },
        )
        .unwrap();
        assert!(!layout.bare_path().exists());
        let store = open(&root);
        assert_eq!(store.lookup(&binding).unwrap().unwrap().marker(), &marker);
        assert!(!store.private.path().join(pending_path(bucket)).exists());
        assert!(!store.private.path().join(transfer_path(bucket)).exists());
    }

    #[test]
    fn unusable_publication_evidence_does_not_block_a_new_clone() {
        let root = tempfile::tempdir().unwrap();
        let binding = gitlab(URL, "11");
        let layout = open(&root).provisional(&binding).unwrap();
        let pending = root
            .path()
            .join(PRIVATE)
            .join(pending_path(layout.bucket()));
        fs::write(&pending, "not json").unwrap();
        let store = open(&root);
        assert!(!pending.exists());
        store
            .initialize(&layout, &binding, |stage| init_empty(stage, &binding))
            .unwrap();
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

        assert!(RepoStore::recorded_at(store.root().clone())
            .unwrap()
            .is_empty());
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
        let source = bare_clone(&upstream, "source", "/unused");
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
        for (key, value) in [
            ("core.fsync", "committed,index"),
            ("core.logAllRefUpdates", "true"),
        ] {
            assert_eq!(git(&cwd, &["config", "--get", key]), value, "{key}");
        }
        let identity = "Linked Checkout Identity";
        git(&cwd, &["config", "--worktree", "user.name", identity]);
        assert_eq!(
            git(&cwd, &["config", "--worktree", "--get", "user.name"]),
            identity
        );
        assert!(
            !git(bare, &["config", "--get-all", "user.name"])
                .lines()
                .any(|value| value == identity),
            "the linked checkout identity must not enter the bare store configuration"
        );
        assert_eq!(git(&cwd, &["status", "--porcelain"]), "");
        assert_eq!(
            git(&cwd, &["rev-parse", "HEAD"]),
            git(&source, &["rev-parse", "HEAD"])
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
    fn an_old_store_of_a_colliding_repository_is_not_shared() {
        let root = tempfile::tempdir().unwrap();
        let bucket = "forge.example.test-org-a-b-c";
        bare_clone(&root, bucket, "https://forge.example.test/org/a-b/c.git");
        let store = open(&root);
        let other = gitlab("https://forge.example.test/org/a/b-c", "12");
        assert_ne!(store.provisional(&other).unwrap().bucket(), bucket);
        assert!(store.lookup_layout(&store.layout(bucket), &other).is_err());
        let owner = gitlab("https://forge.example.test/org/a-b/c", "11");
        assert_eq!(reuse(&store, &owner).bucket(), bucket);
    }
}
