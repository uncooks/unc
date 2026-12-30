//! Descriptor-relative recursive deletion for runtime-owned directories.
//!
//! Callers must first apply their family-specific naming and containment rules.
//! This module closes the remaining deletion-time race: every ancestor is
//! opened with `O_NOFOLLOW`, and recursion and unlinking stay relative to held
//! directory descriptors.

use crate::docker::reclaim::{find_foreign, ForeignDir, ReclaimScope};
use rustix::fd::{AsFd, BorrowedFd, OwnedFd};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags, RenameFlags};
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use uuid::Uuid;

fn os_error(error: rustix::io::Errno) -> io::Error {
    io::Error::from_raw_os_error(error.raw_os_error())
}

/// `(st_dev, st_ino)` widened to the shape the callers' identities are written
/// in. `rustix::fs::Stat` is the raw platform struct, so these fields are typed
/// per target — `st_dev` is `i32` on Apple and `u64` on Linux — and comparing a
/// `Stat` field directly against a stored identity only compiles on one of them.
#[allow(clippy::unnecessary_cast)]
fn file_identity(stat: &fs::Stat) -> (u64, u64) {
    (stat.st_dev as u64, stat.st_ino as u64)
}

/// Render the owner and permissions of whatever governed a denied syscall.
#[allow(clippy::unnecessary_cast)]
fn ownership(stat: &fs::Stat) -> String {
    format!(
        "uid {} gid {} mode {:04o}",
        stat.st_uid as u32,
        stat.st_gid as u32,
        (stat.st_mode as u32) & 0o7777
    )
}

/// Attach ownership context to a denied syscall, leaving every other error alone.
///
/// A descriptor-relative removal that hits EACCES otherwise reports "Permission
/// denied (os error 13)" and nothing else: not which entry, not whose files.
/// Both matter. The cause we have actually seen is a container that ran as root
/// writing into an agent's worktree — the runtime is unprivileged, so it can
/// never reclaim that tree, and the message needs to say whose it is instead of
/// reading like a transient failure worth retrying.
///
/// `blamed` names the thing whose permissions governed the call, and it is not
/// always the same object: an unlink or rename is governed by the CONTAINING
/// directory, while opening or descending into a child is governed by the child.
/// Reporting the writable parent for a child-open failure points at the wrong
/// owner, which is worse than saying nothing.
fn permission_context(
    operation: &str,
    name: &OsStr,
    blamed: Option<(&str, &fs::Stat)>,
    error: io::Error,
) -> io::Error {
    if error.kind() != io::ErrorKind::PermissionDenied {
        return error;
    }
    let owner = match blamed {
        Some((label, stat)) => format!("{label} is {}, ", ownership(stat)),
        None => String::new(),
    };
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        format!(
            "{operation} {name:?} denied: {owner}runtime euid {} egid {}",
            rustix::process::geteuid().as_raw(),
            rustix::process::getegid().as_raw()
        ),
    )
}

/// A denial governed by the containing directory: unlink, rename, rmdir, and
/// reading a directory's own entries.
fn denied_in(operation: &str, dir: &OwnedFd, name: &OsStr, error: io::Error) -> io::Error {
    if error.kind() != io::ErrorKind::PermissionDenied {
        return error;
    }
    let stat = fs::fstat(dir).ok();
    permission_context(
        operation,
        name,
        stat.as_ref().map(|stat| ("containing directory", stat)),
        error,
    )
}

/// A denial governed by the entry itself: opening it, or descending into it.
/// The stat is taken lazily, on the error path only.
fn denied_on(operation: &str, dir: &OwnedFd, name: &OsStr, error: io::Error) -> io::Error {
    if error.kind() != io::ErrorKind::PermissionDenied {
        return error;
    }
    let stat = fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).ok();
    permission_context(
        operation,
        name,
        stat.as_ref().map(|stat| ("entry", stat)),
        error,
    )
}

fn open_absolute_dir(path: &Path) -> io::Result<OwnedFd> {
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "root is not absolute",
        ));
    }
    // Close-on-exec like every other runtime descriptor. A subprocess that is
    // handed a `/proc/self/fd/<n>` path receives that one root through
    // `PassPinnedRoots::pass_pinned_roots`.
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut current = fs::open("/", flags, Mode::empty()).map_err(os_error)?;
    for component in path.components() {
        match component {
            Component::RootDir => {}
            Component::Normal(name) => {
                current = fs::openat(&current, name, flags, Mode::empty()).map_err(os_error)?;
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "root is not canonical",
                ))
            }
        }
    }
    Ok(current)
}

/// Every live `PinnedRoot` descriptor by number. `pass_pinned_roots` looks up
/// the numbers a command's `/proc/self/fd/<n>` paths name here, so only a
/// pinned root is ever made inheritable, and the `Weak` upgrade keeps it open
/// until the command is dropped.
static PINNED_DESCRIPTORS: Mutex<BTreeMap<RawFd, Weak<PinnedFd>>> = Mutex::new(BTreeMap::new());

fn pinned_descriptors() -> MutexGuard<'static, BTreeMap<RawFd, Weak<PinnedFd>>> {
    PINNED_DESCRIPTORS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A close-on-exec root descriptor listed in `PINNED_DESCRIPTORS` while open.
#[derive(Debug)]
struct PinnedFd(OwnedFd);

impl PinnedFd {
    fn register(fd: OwnedFd) -> Arc<Self> {
        let raw = fd.as_raw_fd();
        let pinned = Arc::new(Self(fd));
        pinned_descriptors().insert(raw, Arc::downgrade(&pinned));
        pinned
    }
}

impl Drop for PinnedFd {
    fn drop(&mut self) {
        // Runs before the inner descriptor closes, so its number cannot have
        // been handed to (and registered by) another root yet.
        pinned_descriptors().remove(&self.0.as_raw_fd());
    }
}

impl std::ops::Deref for PinnedFd {
    type Target = OwnedFd;

    fn deref(&self) -> &OwnedFd {
        &self.0
    }
}

impl AsFd for PinnedFd {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.0.as_fd()
    }
}

/// The live pinned descriptors named by `/proc/self/fd/<n>` anywhere in
/// `values`. Numbers that are not a live `PinnedRoot` are ignored.
fn named_pinned_descriptors<'a>(values: impl IntoIterator<Item = &'a OsStr>) -> Vec<Arc<PinnedFd>> {
    const PREFIX: &[u8] = b"/proc/self/fd/";
    let mut numbers = Vec::new();
    for value in values {
        let mut rest = value.as_bytes();
        while let Some(at) = rest.windows(PREFIX.len()).position(|w| w == PREFIX) {
            rest = &rest[at + PREFIX.len()..];
            let digits = rest.iter().take_while(|b| b.is_ascii_digit()).count();
            let terminated = matches!(rest.get(digits), None | Some(b'/'));
            if digits > 0 && terminated {
                if let Some(fd) = std::str::from_utf8(&rest[..digits])
                    .ok()
                    .and_then(|n| n.parse::<RawFd>().ok())
                {
                    numbers.push(fd);
                }
            }
            rest = &rest[digits..];
        }
    }
    numbers.sort_unstable();
    numbers.dedup();
    let registry = pinned_descriptors();
    numbers
        .into_iter()
        .filter_map(|fd| registry.get(&fd).and_then(Weak::upgrade))
        .collect()
}

/// Per-spawn descriptor policy for subprocesses given `descriptor_path()`
/// names. Root descriptors are close-on-exec; this clears the flag in the
/// forked child only, and only on the roots the command's working directory,
/// arguments and environment values name. The parent's flags never change, so
/// a process spawned concurrently elsewhere inherits nothing.
///
/// Call it after the command is fully configured: it reads the paths that are
/// set at call time.
pub trait PassPinnedRoots {
    fn pass_pinned_roots(&mut self) -> &mut Self;
}

impl PassPinnedRoots for std::process::Command {
    fn pass_pinned_roots(&mut self) -> &mut Self {
        use std::os::unix::process::CommandExt;
        let values = self
            .get_current_dir()
            .map(Path::as_os_str)
            .into_iter()
            .chain(self.get_args())
            .chain(self.get_envs().filter_map(|(_, value)| value));
        let roots = named_pinned_descriptors(values);
        if roots.is_empty() {
            return self;
        }
        // SAFETY: `fcntl(F_SETFD)` is async-signal-safe and the closure only
        // reads the captured descriptors; it allocates nothing.
        unsafe {
            self.pre_exec(move || {
                for root in &roots {
                    rustix::io::fcntl_setfd(&**root, rustix::io::FdFlags::empty())
                        .map_err(os_error)?;
                }
                Ok(())
            })
        }
    }
}

impl PassPinnedRoots for tokio::process::Command {
    fn pass_pinned_roots(&mut self) -> &mut Self {
        self.as_std_mut().pass_pinned_roots();
        self
    }
}

/// Immutable identity for a runtime-owned cleanup root. The descriptor, not
/// the pathname, is the authority used by every later deletion.
#[derive(Clone, Debug)]
pub struct PinnedRoot {
    path: PathBuf,
    fd: Arc<PinnedFd>,
}

impl PinnedRoot {
    pub fn admit(path: &Path, create: bool) -> io::Result<Self> {
        if create {
            std::fs::create_dir_all(path)?;
        }
        let path = path.canonicalize()?;
        Self::open_absolute_no_follow(&path)
    }

    pub(crate) fn open_absolute_no_follow(path: &Path) -> io::Result<Self> {
        let fd = open_absolute_dir(path)?;
        Ok(Self {
            path: path.to_owned(),
            fd: PinnedFd::register(fd),
        })
    }

    pub(crate) fn sync_directory(&self) -> io::Result<()> {
        let dir = fs::openat(
            &self.fd,
            ".",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(os_error)?;
        fs::fsync(&dir).map_err(os_error)
    }

    /// Rename an entry between pinned parents without following either leaf.
    pub(crate) fn move_entry_to(
        &self,
        name: &OsStr,
        dest: &Self,
        target: &OsStr,
    ) -> io::Result<()> {
        let leaf = |name: &OsStr| {
            let names = relative_components(Path::new(name), false)?;
            if names.len() == 1 {
                Ok(names.into_iter().next().unwrap())
            } else {
                Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "move requires two leaf names",
                ))
            }
        };
        let name = leaf(name)?;
        let target = leaf(target)?;
        #[cfg(target_os = "linux")]
        fs::renameat_with(&self.fd, name, &dest.fd, target, RenameFlags::NOREPLACE)
            .map_err(os_error)?;
        #[cfg(not(target_os = "linux"))]
        {
            // The caller holds exclusive access to the private trash parent.
            match fs::statat(&dest.fd, &target, AtFlags::SYMLINK_NOFOLLOW) {
                Err(rustix::io::Errno::NOENT) => {}
                Err(error) => return Err(os_error(error)),
                Ok(_) => return Err(io::Error::from(io::ErrorKind::AlreadyExists)),
            }
            fs::renameat(&self.fd, name, &dest.fd, target).map_err(os_error)?;
        }
        Ok(())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// A pathname for the admitted directory that in-process I/O and
    /// subprocesses can use.
    ///
    /// On Linux it is `/proc/self/fd/<n>`, which the kernel resolves through
    /// the held descriptor, so it keeps naming the admitted inode after the
    /// configured pathname is renamed or replaced. The descriptor is
    /// close-on-exec, so a command that receives it must call
    /// `PassPinnedRoots::pass_pinned_roots` before spawning.
    ///
    /// Elsewhere there is no such magic link. The path is the directory's
    /// current location as the descriptor reports it (`F_GETPATH` on Apple
    /// platforms), else the canonical path recorded at admission. A rename or
    /// symlink swap between this call and its use is not fenced there.
    ///
    /// Do not stat it to learn this root's identity — `identity()` answers
    /// that from the descriptor on every unix.
    pub fn descriptor_path(&self) -> PathBuf {
        #[cfg(target_os = "linux")]
        {
            PathBuf::from(format!("/proc/self/fd/{}", self.fd.as_raw_fd()))
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            match fs::getpath(&*self.fd) {
                Ok(path) => PathBuf::from(OsStr::from_bytes(path.as_bytes())),
                Err(_) => self.path.clone(),
            }
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "ios")))]
        {
            self.path.clone()
        }
    }

    /// The held directory descriptor, for descriptor-relative walks that live
    /// outside this module (the foreign-ownership reclaim).
    #[cfg(target_os = "linux")]
    pub(crate) fn descriptor(&self) -> BorrowedFd<'_> {
        self.fd.as_fd()
    }

    /// `(st_dev, st_ino)` of the admitted directory itself, read from the held
    /// descriptor so it names the pinned inode regardless of later renames.
    pub fn identity(&self) -> io::Result<(u64, u64)> {
        Ok(file_identity(&fs::fstat(&*self.fd).map_err(os_error)?))
    }

    pub fn child(&self, relative: &Path, create: bool) -> io::Result<Self> {
        let names = relative_components(relative, false)?;
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut current = self.fd.try_clone()?;
        for name in names {
            if create {
                match fs::mkdirat(&current, &name, Mode::from_bits_truncate(0o755)) {
                    Ok(()) | Err(rustix::io::Errno::EXIST) => {}
                    Err(e) => return Err(os_error(e)),
                }
            }
            current = fs::openat(&current, &name, flags, Mode::empty()).map_err(os_error)?;
        }
        Ok(Self {
            path: self.path.join(relative),
            fd: PinnedFd::register(current),
        })
    }

    /// Open a regular, singly-linked file below this pinned directory.
    /// Every ancestor and the leaf are resolved with `openat(2)` and
    /// `O_NOFOLLOW`, so pathname replacement cannot redirect the read.
    pub fn open_regular(&self, relative: &Path) -> io::Result<std::fs::File> {
        let mut names = relative_components(relative, false)?;
        let leaf = names
            .pop()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file path has no leaf"))?;
        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut current = self.fd.try_clone()?;
        for name in names {
            current = fs::openat(&current, name, dir_flags, Mode::empty()).map_err(os_error)?;
        }
        let file = fs::openat(
            &current,
            leaf,
            // A FIFO must not block before the regular-file check.
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .map_err(os_error)?;
        let stat = fs::fstat(&file).map_err(os_error)?;
        if !rustix::fs::FileType::from_raw_mode(stat.st_mode).is_file() || stat.st_nlink != 1 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "export source is not a singly-linked regular file",
            ));
        }
        Ok(std::fs::File::from(file))
    }

    /// Publish one file beneath this pinned root without resolving a writable
    /// parent through a pathname. A renamed parent remains the same open inode.
    pub fn write_regular_atomic(&self, relative: &Path, bytes: &[u8]) -> io::Result<()> {
        self.write_regular_atomic_with(relative, bytes, |_| {})
    }

    /// Rename two regular files within one held parent directory.
    pub fn rename_regular(&self, from: &Path, to: &Path) -> io::Result<()> {
        let mut from_names = relative_components(from, false)?;
        let mut to_names = relative_components(to, false)?;
        let from_leaf = from_names
            .pop()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "source has no leaf"))?;
        let to_leaf = to_names.pop().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "destination has no leaf")
        })?;
        if from_names != to_names {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "rename requires one parent",
            ));
        }
        let parent = self.child(
            from.parent().ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidInput, "source has no parent")
            })?,
            false,
        )?;
        let source =
            fs::statat(&*parent.fd, &from_leaf, AtFlags::SYMLINK_NOFOLLOW).map_err(os_error)?;
        if !FileType::from_raw_mode(source.st_mode).is_file() || source.st_nlink != 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "source is not a singly-linked regular file",
            ));
        }
        match fs::statat(&*parent.fd, &to_leaf, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) if !FileType::from_raw_mode(stat.st_mode).is_file() => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "destination is not a regular file",
                ));
            }
            Ok(_) | Err(rustix::io::Errno::NOENT) => {}
            Err(error) => return Err(os_error(error)),
        }
        fs::renameat(&*parent.fd, &from_leaf, &*parent.fd, &to_leaf).map_err(os_error)
    }

    pub fn remove_regular(&self, relative: &Path) -> io::Result<()> {
        self.remove_regular_checked(relative, None)
    }

    /// Use the identity of the regular file read by the caller.
    pub(crate) fn remove_regular_if_identity(
        &self,
        relative: &Path,
        expected: (u64, u64),
    ) -> io::Result<()> {
        self.remove_regular_checked(relative, Some(expected))
    }

    fn remove_regular_checked(
        &self,
        relative: &Path,
        expected: Option<(u64, u64)>,
    ) -> io::Result<()> {
        let mut names = relative_components(relative, false)?;
        let leaf = names
            .pop()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file has no leaf"))?;
        let parent = match relative.parent().filter(|p| !p.as_os_str().is_empty()) {
            Some(parent) => self.child(parent, false)?,
            None => self.clone(),
        };
        let stat = fs::statat(&*parent.fd, &leaf, AtFlags::SYMLINK_NOFOLLOW).map_err(os_error)?;
        if !FileType::from_raw_mode(stat.st_mode).is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "entry is not a regular file",
            ));
        }
        if expected.is_some_and(|identity| stat.st_nlink != 1 || identity != file_identity(&stat)) {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "cleanup file identity changed",
            ));
        }
        fs::unlinkat(&*parent.fd, &leaf, AtFlags::empty()).map_err(os_error)
    }

    fn write_regular_atomic_with<F: FnOnce(&OsStr)>(
        &self,
        relative: &Path,
        bytes: &[u8],
        after_parent_open: F,
    ) -> io::Result<()> {
        self.write_regular_atomic_using(relative, |file| file.write_all(bytes), after_parent_open)
    }

    /// Refuse a destination that a later [`Self::write_regular_atomic`] would
    /// refuse, without creating anything. Ancestors open with the writer's
    /// flags; a missing ancestor or leaf is accepted because publication
    /// creates it. Callers publishing several files check them all first.
    pub fn check_regular_destination(&self, relative: &Path) -> io::Result<()> {
        let mut names = relative_components(relative, false)?;
        let leaf = names
            .pop()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file path has no leaf"))?;
        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut parent = self.fd.try_clone()?;
        for name in names {
            match fs::openat(&parent, &name, dir_flags, Mode::empty()) {
                Ok(next) => parent = next,
                Err(rustix::io::Errno::NOENT) => return Ok(()),
                Err(error) => return Err(os_error(error)),
            }
        }
        match fs::statat(&parent, &leaf, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) if !FileType::from_raw_mode(stat.st_mode).is_file() => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "destination is not a regular file",
            )),
            Ok(_) | Err(rustix::io::Errno::NOENT) => Ok(()),
            Err(error) => Err(os_error(error)),
        }
    }

    /// Create a private unnamed staging inode relative to this pinned directory.
    pub fn staging_file(&self) -> io::Result<std::fs::File> {
        let name = OsString::from(format!(".unc-{}.tmp", Uuid::new_v4()));
        let fd = fs::openat(
            &self.fd,
            &name,
            OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_bits_truncate(0o600),
        )
        .map_err(os_error)?;
        fs::unlinkat(&self.fd, &name, AtFlags::empty()).map_err(os_error)?;
        Ok(std::fs::File::from(fd))
    }

    /// Publish a complete file without buffering its contents in memory.
    pub fn write_regular_atomic_from_reader(
        &self,
        relative: &Path,
        reader: &mut impl io::Read,
    ) -> io::Result<()> {
        self.write_regular_atomic_using(relative, |file| io::copy(reader, file).map(|_| ()), |_| {})
    }

    fn write_regular_atomic_using(
        &self,
        relative: &Path,
        write: impl FnOnce(&mut std::fs::File) -> io::Result<()>,
        after_parent_open: impl FnOnce(&OsStr),
    ) -> io::Result<()> {
        let mut names = relative_components(relative, false)?;
        let leaf = names
            .pop()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file path has no leaf"))?;
        let mut parent = self.fd.try_clone()?;
        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        for name in names {
            match fs::mkdirat(&parent, &name, Mode::from_bits_truncate(0o755)) {
                Ok(()) | Err(rustix::io::Errno::EXIST) => {}
                Err(error) => return Err(os_error(error)),
            }
            parent = fs::openat(&parent, &name, dir_flags, Mode::empty()).map_err(os_error)?;
        }
        let temp = OsString::from(format!(".unc-{}.tmp", Uuid::new_v4()));
        after_parent_open(&temp);
        match fs::statat(&parent, &leaf, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) if !FileType::from_raw_mode(stat.st_mode).is_file() => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "destination is not a regular file",
                ));
            }
            Ok(_) | Err(rustix::io::Errno::NOENT) => {}
            Err(error) => return Err(os_error(error)),
        }
        let fd = fs::openat(
            &parent,
            &temp,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_bits_truncate(0o600),
        )
        .map_err(os_error)?;
        let result = (|| {
            let mut file = std::fs::File::from(fd);
            write(&mut file)?;
            file.sync_all()?;
            drop(file);
            // Recheck the destination just before rename. The rename itself
            // cannot follow the leaf, and it remains relative to held parent.
            match fs::statat(&parent, &leaf, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(stat) if !FileType::from_raw_mode(stat.st_mode).is_file() => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "destination is not a regular file",
                    ));
                }
                Ok(_) | Err(rustix::io::Errno::NOENT) => {}
                Err(error) => return Err(os_error(error)),
            }
            fs::renameat(&parent, &temp, &parent, &leaf).map_err(os_error)
        })();
        if result.is_err() {
            let _ = fs::unlinkat(&parent, &temp, AtFlags::empty());
        }
        result
    }

    /// Remove `relative` and everything below it. A permission failure gets
    /// one repair-and-reclaim retry ([`assisted`]).
    pub fn remove_dir_all(&self, relative: &Path) -> io::Result<()> {
        assisted(self, relative, None, || {
            remove_dir_all_from_fd(&self.fd, relative, runtime_uid(), || {})
        })
    }

    /// The first directory of a tree that stays which another uid owns, when
    /// this runtime can take it back. Changes nothing.
    pub(crate) fn find_reclaimable(
        &self,
        relative: &Path,
        identity: (u64, u64),
    ) -> io::Result<Option<ForeignDir>> {
        if installed_reclaimer().is_none() {
            return Ok(None);
        }
        find_foreign(self, relative, identity)
    }

    /// Take back only the directories of `relative` that another uid owns.
    pub(crate) fn reclaim_foreign(
        &self,
        relative: &Path,
        identity: (u64, u64),
    ) -> Result<(), String> {
        installed_reclaimer()
            .ok_or("this runtime cannot take back container-owned directories")?
            .reclaim(self, relative, identity, ReclaimScope::ForeignOnly)
    }

    /// [`Self::remove_dir_all`] without the repair-and-reclaim retry: the bare
    /// walk, for tests that need to observe what the walk alone leaves.
    #[cfg(test)]
    pub(crate) fn remove_dir_all_unassisted(&self, relative: &Path) -> io::Result<()> {
        remove_dir_all_from_fd(&self.fd, relative, runtime_uid(), || {})
    }

    /// Return the stable filesystem identity of a directory below this root.
    /// Resolution is descriptor-relative and refuses symlinks at every level.
    /// On Linux the walk opens `O_PATH`, so it needs only search permission on
    /// the parents and none on the leaf: a workspace a container left `0700`
    /// under its own uid still has an identity for cleanup to check.
    #[cfg(unix)]
    pub fn directory_identity(&self, relative: &Path) -> io::Result<Option<(u64, u64)>> {
        let names = relative_components(relative, false)?;
        let flags = PROBE_DIR;
        let mut current = self.fd.try_clone()?;
        for name in names {
            match fs::openat(&current, name, flags, Mode::empty()) {
                Ok(next) => current = next,
                Err(rustix::io::Errno::NOENT) => return Ok(None),
                Err(error) => return Err(os_error(error)),
            }
        }
        // `fstat` on the descriptor, not a stat of `/proc/self/fd/<n>`: the
        // function is gated `unix`, but `/proc` is Linux-only, so on macOS this
        // returned ENOENT for every directory that existed. Same identity, one
        // fewer resolution, and no second filesystem to be right about.
        Ok(Some(file_identity(&fs::fstat(&current).map_err(os_error)?)))
    }

    /// Remove a directory only if the leaf is still the exact inode observed
    /// by the owner. This prevents an old execution from deleting a later
    /// workspace which reused the same relative key.
    #[cfg(unix)]
    pub fn remove_dir_all_if_identity(
        &self,
        relative: &Path,
        device: u64,
        inode: u64,
    ) -> io::Result<()> {
        assisted(self, relative, Some((device, inode)), || {
            remove_dir_all_from_fd_if_identity(&self.fd, relative, device, inode, runtime_uid())
        })
    }

    /// Remove runtime-private scratch without handing the path to a separate
    /// cleanup process that could outlive the caller's allocation lock.
    pub(crate) fn remove_private_dir_if_identity(
        &self,
        relative: &Path,
        (device, inode): (u64, u64),
    ) -> io::Result<()> {
        remove_dir_all_from_fd_if_identity(&self.fd, relative, device, inode, runtime_uid())
    }

    /// Finish an already-cleared directory without moving it to a temporary
    /// name. A crash or failed rmdir leaves the journal's exact path intact.
    #[cfg(target_os = "linux")]
    pub(crate) fn remove_empty_child_if_identity(
        &self,
        leaf: &Path,
        expected: (u64, u64),
    ) -> io::Result<()> {
        let names = relative_components(leaf, false)?;
        let [name] = names.as_slice() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "expected one child name",
            ));
        };
        let stat = fs::statat(&self.fd, name, AtFlags::SYMLINK_NOFOLLOW).map_err(os_error)?;
        if !FileType::from_raw_mode(stat.st_mode).is_dir() || file_identity(&stat) != expected {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "cleanup target identity changed",
            ));
        }
        fs::unlinkat(&self.fd, name, AtFlags::REMOVEDIR).map_err(os_error)
    }

    pub fn clear_dir_except(&self, relative: &Path, keep: &OsStr) -> io::Result<()> {
        assisted(self, relative, None, || {
            clear_dir_from_fd(&self.fd, relative, keep, runtime_uid(), || {})
        })
    }

    /// Whether `relative` is a directory, by the same permission-independent
    /// walk as [`Self::directory_identity`].
    pub fn is_directory(&self, relative: &Path) -> io::Result<bool> {
        let names = relative_components(relative, false)?;
        let flags = PROBE_DIR;
        let mut current = self.fd.try_clone()?;
        for name in names {
            match fs::openat(&current, name, flags, Mode::empty()) {
                Ok(next) => current = next,
                Err(rustix::io::Errno::NOENT) => return Ok(false),
                Err(e) => return Err(os_error(e)),
            }
        }
        Ok(true)
    }

    /// Inspect immediate names only, without following any entry. Exceeding
    /// the cap is an error, not evidence that no name matches.
    pub(crate) fn has_matching_entry(
        &self,
        limit: usize,
        mut matches: impl FnMut(&OsStr) -> bool,
    ) -> io::Result<bool> {
        let mut seen = 0;
        for entry in Dir::read_from(&*self.fd).map_err(os_error)? {
            let entry = entry.map_err(os_error)?;
            let name = entry.file_name().to_bytes();
            if matches!(name, b"." | b"..") {
                continue;
            }
            if seen == limit {
                return Err(io::Error::other("directory entry limit exceeded"));
            }
            seen += 1;
            if matches(OsStr::from_bytes(name)) {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

/// Flags for walks that only observe directories. `O_PATH` grants no access
/// to the contents, so it opens directories the runtime may not read.
#[cfg(target_os = "linux")]
const PROBE_DIR: OFlags = OFlags::PATH
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
#[cfg(not(target_os = "linux"))]
const PROBE_DIR: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

#[cfg(unix)]
fn remove_dir_all_from_fd_if_identity(
    root: &OwnedFd,
    relative: &Path,
    device: u64,
    inode: u64,
    repair_uid: Option<u32>,
) -> io::Result<()> {
    let names = relative_components(relative, false)?;
    let (leaf, parents) = names
        .split_last()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "empty relative path"))?;
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut parent = root.try_clone()?;
    for name in parents {
        let next = fs::openat(&parent, name, flags, Mode::empty())
            .map_err(|error| denied_on("open", &parent, name, os_error(error)));
        parent = next?;
    }
    let current = match fs::openat(&parent, leaf, flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(rustix::io::Errno::NOENT) => return Ok(()),
        Err(error) => return Err(denied_on("open", &parent, leaf, os_error(error))),
    };
    let stat = fs::fstat(&current).map_err(os_error)?;
    if file_identity(&stat) != (device, inode) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "cleanup target identity changed",
        ));
    }
    drop(current);
    remove_entry_with_identity(&parent, leaf, Some((device, inode)), repair_uid)
}

fn relative_components(path: &Path, allow_empty: bool) -> io::Result<Vec<OsString>> {
    let mut names = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => names.push(name.to_owned()),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "unsafe relative path",
                ))
            }
        }
    }
    if names.is_empty() && !allow_empty {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "empty relative path",
        ));
    }
    Ok(names)
}

/// Resolve a trusted cleanup root once, before a caller derives children from
/// it. Existing roots are canonicalized, which both makes relative
/// configuration safe and pins symlink aliases to their current target.
pub fn resolve_root(path: &Path) -> io::Result<PathBuf> {
    path.canonicalize()
}

/// Remove `relative` beneath the canonical `root` without following a symlink
/// at any ancestor or child. `relative` must contain at least one normal path
/// component and no `.` or `..` components.
pub fn remove_dir_all_beneath(root: &Path, relative: &Path) -> io::Result<()> {
    PinnedRoot::admit(root, false)?.remove_dir_all(relative)
}

/// Hands directories owned by another uid back to the runtime, so that a
/// removal blocked by them can finish. Production installs one only when the
/// runtime owns its docker daemon (`docker::reclaim::DaemonReclaimer`): that
/// daemon is the only root the runtime can borrow.
pub trait ForeignReclaimer: Send + Sync {
    /// Give the directories below `parent/relative` that `scope` covers to the
    /// runtime uid with `u+rwx`, but only while that target is still the directory `expected`
    /// names. A different directory at the name is refused untouched.
    fn reclaim(
        &self,
        parent: &PinnedRoot,
        relative: &Path,
        expected: (u64, u64),
        scope: ReclaimScope,
    ) -> Result<(), String>;
}

static FOREIGN_RECLAIMER: std::sync::OnceLock<Arc<dyn ForeignReclaimer>> =
    std::sync::OnceLock::new();

/// Install the process-wide [`ForeignReclaimer`] every descriptor-confined
/// removal falls back to. Only the first call takes effect; returns whether
/// this one did.
pub fn install_foreign_reclaimer(reclaimer: Arc<dyn ForeignReclaimer>) -> bool {
    FOREIGN_RECLAIMER.set(reclaimer).is_ok()
}

#[cfg(test)]
thread_local! {
    static TEST_FOREIGN_RECLAIMER: std::cell::OnceCell<Arc<dyn ForeignReclaimer>> =
        const { std::cell::OnceCell::new() };
}

/// The reclaimer removals and cleanups use, when this runtime has one.
fn installed_reclaimer() -> Option<Arc<dyn ForeignReclaimer>> {
    #[cfg(test)]
    if let Some(reclaimer) = TEST_FOREIGN_RECLAIMER.with(|slot| slot.get().cloned()) {
        return Some(reclaimer);
    }
    FOREIGN_RECLAIMER.get().cloned()
}

/// Install only on a test's dedicated temporary worker thread.
#[cfg(test)]
pub(crate) fn set_thread_foreign_reclaimer_for_test(reclaimer: Arc<dyn ForeignReclaimer>) {
    TEST_FOREIGN_RECLAIMER.with(|slot| assert!(slot.set(reclaimer).is_ok()));
}

/// What [`assisted_with`] needs from a scan: runtime-owned directories it
/// repaired, and whether one owned by another uid stands in the way.
type ScanFn<'a> =
    &'a dyn Fn(&PinnedRoot, &Path, (u64, u64)) -> io::Result<crate::docker::reclaim::Scan>;

/// Run `attempt`, and when it is denied, unblock the target and run it once
/// more.
///
/// Containers bind-mounted from an agent tree leave directories the walk cannot
/// empty: a runtime-owned `0000` dir it cannot open, or a dir another uid owns
/// (postgres' `999:1000 1775` socket dir with its lock file). Every
/// descriptor-confined removal goes through here, so no deletion path can skip
/// the recovery. Recovery touches the exact target only:
///
/// * Only a `PermissionDenied` failure is recovered. Anything else, an identity
///   mismatch included, is returned before anything is touched.
/// * The target is pinned first. A fenced removal (`expected`) refuses a
///   different directory at the name; that is somebody else's tree.
/// * Runtime-owned directories are repaired in-process; foreign ones go to the
///   installed [`ForeignReclaimer`]. Both are fenced on the pinned identity.
///
/// With nothing repaired or reclaimed, the original error is returned with its
/// ownership diagnostics.
fn assisted(
    root: &PinnedRoot,
    relative: &Path,
    expected: Option<(u64, u64)>,
    attempt: impl Fn() -> io::Result<()>,
) -> io::Result<()> {
    let reclaimer = installed_reclaimer();
    assisted_with(
        root,
        relative,
        expected,
        attempt,
        &|root, relative, identity| {
            crate::docker::reclaim::repair_and_scan_if_identity(root, relative, Some(identity))
        },
        reclaimer.as_deref(),
    )
}

fn assisted_with(
    root: &PinnedRoot,
    relative: &Path,
    expected: Option<(u64, u64)>,
    attempt: impl Fn() -> io::Result<()>,
    scan: ScanFn<'_>,
    reclaimer: Option<&dyn ForeignReclaimer>,
) -> io::Result<()> {
    let error = match attempt() {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    if error.kind() != io::ErrorKind::PermissionDenied {
        return Err(error);
    }
    let identity = match root.directory_identity(relative) {
        Ok(Some(identity)) => identity,
        // Gone since the failed attempt: nothing left to remove.
        Ok(None) => return Ok(()),
        Err(_) => return Err(error),
    };
    if expected.is_some_and(|expected| expected != identity) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "cleanup target identity changed",
        ));
    }
    let scan = match scan(root, relative, identity) {
        Ok(scan) => scan,
        Err(scan_error) => {
            tracing::warn!(
                target = %root.path().join(relative).display(),
                "cleanup ownership scan failed: {scan_error}"
            );
            return Err(error);
        }
    };
    let mut changed = scan.repaired > 0;
    if let (Some(foreign), Some(reclaimer)) = (scan.foreign.as_ref(), reclaimer) {
        let target = root.path().join(relative);
        match reclaimer.reclaim(root, relative, identity, ReclaimScope::All) {
            Ok(()) => {
                tracing::info!(
                    target = %target.display(),
                    "reclaimed container-owned directories: {foreign}"
                );
                changed = true;
            }
            Err(reclaim_error) => tracing::warn!(
                target = %target.display(),
                "could not reclaim container-owned directories ({foreign}): {reclaim_error}"
            ),
        }
    }
    if !changed {
        return Err(error);
    }
    attempt()
}

/// The uid whose directories a removal may make writable again: the runtime's
/// own. Every production entry point passes this.
fn runtime_uid() -> Option<u32> {
    Some(rustix::process::geteuid().as_raw())
}

/// Give the owner `u+rwx` on a directory the walk holds open, before it reads,
/// renames or unlinks anything in it.
///
/// Read-only trees are ordinary: Go creates its module cache with `0555`
/// directories, and a plain recursive delete of an agent dir holding
/// `tools/gopath/pkg/mod` fails with EACCES on the first unlink. The owner may
/// always chmod its own directory, so the walk does it itself.
///
/// The change goes through `dir`, a descriptor opened `O_DIRECTORY|O_NOFOLLOW`
/// relative to a held parent inside the tree being deleted. It can never
/// follow a symlink or reach a file (which could be a hard link to an inode
/// anywhere), and it never touches the target's parents. A directory owned by
/// another uid is left alone; its denial surfaces with ownership diagnostics
/// on the operation that needs it. `repair_uid: None` repairs nothing, which
/// tests use to stand in for a tree the runtime does not own.
///
/// Best effort: a failed chmod is ignored, and the operation that needed the
/// permission reports the real error. A walk that fails later leaves the
/// directories it already reached at `u+rwx`.
#[allow(clippy::unnecessary_cast)]
fn grant_owner_access(dir: &OwnedFd, repair_uid: Option<u32>) {
    let Some(owner) = repair_uid else {
        return;
    };
    let Ok(stat) = fs::fstat(dir) else {
        return;
    };
    let mode = (stat.st_mode as u32) & 0o7777;
    if stat.st_uid as u32 != owner || mode & 0o700 == 0o700 {
        return;
    }
    let _ = fs::fchmod(dir, Mode::from_bits_truncate((mode | 0o700) as _));
}

/// Clear the immediate children of `relative`, except `keep`, while holding
/// the directory itself open. Enumeration and every unlink stay relative to
/// that descriptor, so replacing either the root or the selected directory
/// cannot redirect cleanup.
///
/// Production reaches this through the descriptor-rooted method on
/// `PinnedRoot`; only the tests still enter by path, so that they can drive
/// the swap hook. The path-based entry point exists for them alone.
#[cfg(test)]
fn clear_dir_beneath_except_with<F: FnOnce()>(
    root: &Path,
    relative: &Path,
    keep: &OsStr,
    after_open: F,
) -> io::Result<()> {
    let root_fd = open_absolute_dir(root)?;
    clear_dir_from_fd(&root_fd, relative, keep, runtime_uid(), after_open)
}

fn clear_dir_from_fd<F: FnOnce()>(
    root: &OwnedFd,
    relative: &Path,
    keep: &OsStr,
    repair_uid: Option<u32>,
    after_open: F,
) -> io::Result<()> {
    let names = relative_components(relative, false)?;
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut dir = root.try_clone()?;
    for name in names {
        let next = fs::openat(&dir, &name, flags, Mode::empty())
            .map_err(|error| denied_on("open", &dir, &name, os_error(error)));
        dir = next?;
    }
    after_open();
    grant_owner_access(&dir, repair_uid);
    while let Some(name) = first_name_except(&dir, keep)? {
        remove_any_entry(&dir, &name, repair_uid)?;
    }
    Ok(())
}

#[cfg(test)]
fn remove_dir_all_beneath_with<F: FnOnce()>(
    root: &Path,
    relative: &Path,
    repair_uid: Option<u32>,
    before_remove: F,
) -> io::Result<()> {
    let root_fd = open_absolute_dir(root)?;
    remove_dir_all_from_fd(&root_fd, relative, repair_uid, before_remove)
}

fn remove_dir_all_from_fd<F: FnOnce()>(
    root: &OwnedFd,
    relative: &Path,
    repair_uid: Option<u32>,
    before_remove: F,
) -> io::Result<()> {
    let names = relative_components(relative, false)?;
    let (leaf, parents) = names
        .split_last()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "empty relative path"))?;
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut parent = root.try_clone()?;
    for name in parents {
        let next = fs::openat(&parent, name, flags, Mode::empty())
            .map_err(|error| denied_on("open", &parent, name, os_error(error)));
        parent = next?;
    }
    before_remove();
    remove_entry(&parent, leaf, repair_uid)
}

fn unlink_name(dir: &OwnedFd, name: &OsStr) -> io::Result<()> {
    fs::unlinkat(dir, name, AtFlags::empty())
        .map_err(|error| denied_in("unlink", dir, name, os_error(error)))
}

fn remove_entry(parent: &OwnedFd, name: &OsStr, repair_uid: Option<u32>) -> io::Result<()> {
    remove_entry_with_identity(parent, name, None, repair_uid)
}

fn remove_entry_with_identity(
    parent: &OwnedFd,
    name: &OsStr,
    expected: Option<(u64, u64)>,
    repair_uid: Option<u32>,
) -> io::Result<()> {
    let stat = match fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => stat,
        Err(rustix::io::Errno::NOENT) => return Ok(()),
        Err(error) => return Err(denied_in("stat", parent, name, os_error(error))),
    };
    if !FileType::from_raw_mode(stat.st_mode).is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "refusing to recursively remove a non-directory",
        ));
    }
    if expected.is_some_and(|identity| identity != file_identity(&stat)) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "cleanup target identity changed",
        ));
    }

    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut current = fs::openat(parent, name, flags, Mode::empty()).map_err(|error| {
        permission_context("open", name, Some(("entry", &stat)), os_error(error))
    })?;
    grant_owner_access(&current, repair_uid);
    let marker =
        OsString::from_vec(format!(".unc-delete-{}", Uuid::new_v4().simple()).into_bytes());
    // The name each descended directory carried before it was renamed to
    // `marker`, innermost last. Renaming is what makes the walk safe against a
    // concurrent rename, but it is destructive: a walk that aborts partway
    // leaves a tree whose real names are gone, so no later pass can report it by
    // its original path — and the ownership diagnostics above then blame a
    // `.unc-delete-*` marker instead of naming the directory an operator has to
    // go and fix. On failure this trail is replayed backwards, innermost first
    // (see `restore_trail`), so an undeletable tree keeps the names it had.
    let mut trail: Vec<OsString> = Vec::new();
    let failure = loop {
        // The directory we are reading is the target at depth 0 and a marker
        // below that — name it correctly so a denied readdir points somewhere.
        let current_name: &OsStr = if trail.is_empty() { name } else { &marker };
        let child = match first_name(&current, current_name) {
            Ok(Some(child)) => child,
            Ok(None) => {
                if trail.is_empty() {
                    drop(current);
                    if let Some(identity) = expected {
                        let final_stat = fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)
                            .map_err(|error| denied_in("stat", parent, name, os_error(error)))?;
                        if identity != file_identity(&final_stat) {
                            return Err(io::Error::new(
                                io::ErrorKind::AlreadyExists,
                                "cleanup target identity changed",
                            ));
                        }
                    }
                    return fs::unlinkat(parent, name, AtFlags::REMOVEDIR)
                        .map_err(|error| denied_in("rmdir", parent, name, os_error(error)));
                }
                let up = match fs::openat(&current, "..", flags, Mode::empty()) {
                    Ok(up) => up,
                    Err(error) => {
                        break permission_context("open", OsStr::new(".."), None, os_error(error))
                    }
                };
                current = up;
                match fs::unlinkat(&current, &marker, AtFlags::REMOVEDIR) {
                    Ok(()) | Err(rustix::io::Errno::NOENT) => {}
                    Err(error) => break denied_in("rmdir", &current, &marker, os_error(error)),
                }
                trail.pop();
                continue;
            }
            Err(error) => break error,
        };
        let child_stat = match fs::statat(&current, &child, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(rustix::io::Errno::NOENT) => continue,
            Err(error) => break denied_in("stat", &current, &child, os_error(error)),
        };
        if !FileType::from_raw_mode(child_stat.st_mode).is_dir() {
            match unlink_name(&current, &child) {
                Ok(()) => {}
                Err(error) if matches!(error.raw_os_error(), Some(code) if code == rustix::io::Errno::NOENT.raw_os_error() || code == rustix::io::Errno::ISDIR.raw_os_error()) =>
                    {}
                Err(error) => break error,
            }
            continue;
        }
        let renamed = if child == marker {
            false
        } else {
            match fs::renameat_with(&current, &child, &current, &marker, RenameFlags::NOREPLACE) {
                Ok(()) => true,
                Err(rustix::io::Errno::NOENT | rustix::io::Errno::EXIST) => continue,
                Err(error) => break denied_in("rename", &current, &child, os_error(error)),
            }
        };
        match fs::openat(&current, &marker, flags, Mode::empty()) {
            Ok(next) => {
                current = next;
                grant_owner_access(&current, repair_uid);
                trail.push(child);
            }
            // Could not descend after the rename. Put the name back before
            // moving on, or the entry a later pass sees is an anonymous marker.
            Err(rustix::io::Errno::NOENT | rustix::io::Errno::NOTDIR | rustix::io::Errno::LOOP) => {
                if renamed {
                    let _ = fs::renameat_with(
                        &current,
                        &marker,
                        &current,
                        &child,
                        RenameFlags::NOREPLACE,
                    );
                }
            }
            // Blame the child's own stat, captured before the rename: the
            // marker names that same inode, and the parent we can still write
            // to is not the owner standing in the way.
            Err(error) => {
                if renamed {
                    let _ = fs::renameat_with(
                        &current,
                        &marker,
                        &current,
                        &child,
                        RenameFlags::NOREPLACE,
                    );
                }
                break permission_context(
                    "open",
                    &child,
                    Some(("entry", &child_stat)),
                    os_error(error),
                );
            }
        }
    };
    restore_trail(&mut current, &marker, &mut trail);
    Err(failure)
}

/// Undo the in-place renames a failed walk left behind, innermost first.
///
/// Best effort by construction: the walk already failed, and the caller returns
/// that original error whatever happens here. A step that cannot be undone —
/// the parent is gone, or something has since claimed the original name — stops
/// the unwind and leaves the remaining markers in place rather than guessing.
fn restore_trail(current: &mut OwnedFd, marker: &OsStr, trail: &mut Vec<OsString>) {
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    while let Some(original) = trail.pop() {
        let Ok(up) = fs::openat(&*current, "..", flags, Mode::empty()) else {
            return;
        };
        *current = up;
        if original == marker {
            continue;
        }
        if fs::renameat_with(
            &*current,
            marker,
            &*current,
            &original,
            RenameFlags::NOREPLACE,
        )
        .is_err()
        {
            return;
        }
    }
}

fn remove_any_entry(parent: &OwnedFd, name: &OsStr, repair_uid: Option<u32>) -> io::Result<()> {
    let stat = match fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => stat,
        Err(rustix::io::Errno::NOENT) => return Ok(()),
        Err(error) => return Err(denied_in("stat", parent, name, os_error(error))),
    };
    if FileType::from_raw_mode(stat.st_mode).is_dir() {
        remove_entry(parent, name, repair_uid)
    } else {
        match unlink_name(parent, name) {
            Ok(()) => Ok(()),
            Err(e) if e.raw_os_error() == Some(rustix::io::Errno::NOENT.raw_os_error()) => Ok(()),
            Err(error) => Err(error),
        }
    }
}

/// `label` is the directory's own name, used only to make a denied readdir say
/// which directory could not be listed.
fn first_name(dir: &OwnedFd, label: &OsStr) -> io::Result<Option<OsString>> {
    let mut reader =
        Dir::read_from(dir).map_err(|error| denied_in("read", dir, label, os_error(error)))?;
    while let Some(entry) = reader.read() {
        let entry = entry.map_err(|error| denied_in("read", dir, label, os_error(error)))?;
        let bytes = entry.file_name().to_bytes();
        if bytes != b"." && bytes != b".." {
            return Ok(Some(OsStr::from_bytes(bytes).to_owned()));
        }
    }
    Ok(None)
}

fn first_name_except(dir: &OwnedFd, keep: &OsStr) -> io::Result<Option<OsString>> {
    let mut reader = Dir::read_from(dir)
        .map_err(|error| denied_in("read", dir, OsStr::new("."), os_error(error)))?;
    while let Some(entry) = reader.read() {
        let entry = entry.map_err(os_error)?;
        let bytes = entry.file_name().to_bytes();
        let name = OsStr::from_bytes(bytes);
        if bytes != b"." && bytes != b".." && name != keep {
            return Ok(Some(name.to_owned()));
        }
    }
    Ok(None)
}

#[cfg(test)]
// Both helpers resolve the root first, exactly as the production entry points
// do. Without it the `O_NOFOLLOW` walk in `open_absolute_dir` dies on any
// symlinked ancestor — on macOS every temp dir sits behind `/var -> private/var`,
// so skipping this fails the swap tests for a reason the tests are not about.
pub(crate) fn remove_dir_all_beneath_after<F: FnOnce()>(
    root: &Path,
    relative: &Path,
    hook: F,
) -> io::Result<()> {
    let root = resolve_root(root)?;
    remove_dir_all_beneath_with(&root, relative, runtime_uid(), hook)
}

/// [`remove_dir_all_beneath`] with no permission repair: the walk treats every
/// directory as owned by somebody else. A non-root test cannot create a
/// directory owned by another uid, so this is how it reaches the denials and
/// the unwind such a tree produces.
#[cfg(test)]
pub(crate) fn remove_dir_all_beneath_unrepaired(root: &Path, relative: &Path) -> io::Result<()> {
    let root = resolve_root(root)?;
    remove_dir_all_beneath_with(&root, relative, None, || {})
}

#[cfg(test)]
pub(crate) fn clear_dir_beneath_except_after<F: FnOnce()>(
    root: &Path,
    relative: &Path,
    keep: &OsStr,
    hook: F,
) -> io::Result<()> {
    let root = resolve_root(root)?;
    clear_dir_beneath_except_with(&root, relative, keep, hook)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    fn is_cloexec(root: &PinnedRoot) -> bool {
        rustix::io::fcntl_getfd(&*root.fd)
            .unwrap()
            .contains(rustix::io::FdFlags::CLOEXEC)
    }

    /// Whether a child spawned with `named` in its environment can read
    /// `sentinel` below the root with descriptor number `probe`. The probe's
    /// path is assembled inside the child so only `named` is visible to
    /// `pass_pinned_roots`.
    #[cfg(target_os = "linux")]
    fn child_reads(probe: &PinnedRoot, named: &PinnedRoot, pass: bool) -> bool {
        let mut cmd = std::process::Command::new("sh");
        cmd.arg("-c")
            .arg("cat \"/proc/self/fd/$PROBE_FD/sentinel\" >/dev/null 2>&1")
            .env("PROBE_FD", probe.fd.as_raw_fd().to_string())
            .env("NAMED", named.descriptor_path());
        if pass {
            cmd.pass_pinned_roots();
        }
        cmd.status().unwrap().success()
    }

    #[test]
    fn pinned_roots_are_close_on_exec() {
        let holder = tempfile::tempdir().unwrap();
        fs::create_dir_all(holder.path().join("child")).unwrap();
        let root = PinnedRoot::admit(holder.path(), false).unwrap();
        let child = root.child(Path::new("child"), false).unwrap();
        assert!(is_cloexec(&root));
        assert!(is_cloexec(&child));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pass_pinned_roots_hands_only_named_roots_to_the_child() {
        let a_dir = tempfile::tempdir().unwrap();
        let b_dir = tempfile::tempdir().unwrap();
        fs::write(a_dir.path().join("sentinel"), b"a").unwrap();
        fs::write(b_dir.path().join("sentinel"), b"b").unwrap();
        let a = PinnedRoot::admit(a_dir.path(), false).unwrap();
        let b = PinnedRoot::admit(b_dir.path(), false).unwrap();

        assert!(!child_reads(&a, &a, false));
        assert!(child_reads(&a, &a, true));
        assert!(
            !child_reads(&b, &a, true),
            "a command naming root A must not receive root B"
        );
        assert!(is_cloexec(&a), "the parent's flag must stay set");
        assert!(is_cloexec(&b));
    }

    /// Reads the probe outcome a child wrote, waiting for it to appear.
    #[cfg(target_os = "linux")]
    async fn probe_outcome(path: &Path) -> String {
        for _ in 0..200 {
            if let Ok(text) = fs::read_to_string(path) {
                if text.ends_with('\n') {
                    return text.trim().to_owned();
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("no probe outcome at {}", path.display());
    }

    /// Shell that tries to read the sentinel through `/proc/self/fd/$FD` and
    /// reports `opened` or `denied` to `$OUT`. The descriptor number travels
    /// alone, so nothing in the command names a pinned path.
    #[cfg(target_os = "linux")]
    const PROBE_SCRIPT: &str = "if cat \"/proc/self/fd/$FD/sentinel\" >/dev/null 2>&1; \
         then echo opened > \"$OUT\"; else echo denied > \"$OUT\"; fi";

    #[cfg(target_os = "linux")]
    fn git_in(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {out:?}");
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// A PTY agent, a dev server and the opencode auth helper cannot reach a
    /// root pinned while they start, and git operations that are handed
    /// `/proc/self/fd` paths to the same roots keep working alongside them.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn spawned_children_cannot_reach_roots_pinned_for_concurrent_git() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let origin = base.join("origin");
        fs::create_dir_all(&origin).unwrap();
        git_in(&origin, &["init", "-q", "-b", "main"]);
        git_in(
            &origin,
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "init",
            ],
        );
        let repos_dir = base.join("repos");
        fs::create_dir_all(repos_dir.join("worktrees")).unwrap();
        fs::write(repos_dir.join("sentinel"), b"secret").unwrap();
        let repos = PinnedRoot::admit(&repos_dir, false).unwrap();
        let worktrees = repos.child(Path::new("worktrees"), false).unwrap();
        fs::write(repos_dir.join("worktrees/sentinel"), b"secret").unwrap();
        let fds = [repos.fd.as_raw_fd(), worktrees.fd.as_raw_fd()];

        // Root-dependent git work, every path given through a descriptor.
        let git_repos = repos.clone();
        let git_worktrees = worktrees.clone();
        let git = std::thread::spawn(move || {
            let binding = crate::repo::RepoBinding::local(&origin).unwrap();
            let store = crate::repo::RepoStore::open(git_repos).unwrap();
            let layout = store.provisional(&binding).unwrap();
            let transport =
                crate::repo::RepoTransport::from_binding(&binding, "", None, None, None).unwrap();
            let resolved = store
                .initialize(&layout, &binding, |stage| {
                    transport.clone_into(stage, crate::git_transport::SPAWN_NETWORK_RETRY, None)
                })
                .unwrap();
            let bare = resolved.bare().descriptor_path();
            let bare_physical = resolved.bare().path();
            for round in 0..4 {
                transport.fetch(&bare, None, None).unwrap();
                let agent = format!("agent-{round}");
                let relative = layout.worktree_relative(&agent).unwrap();
                let wt = git_worktrees.descriptor_path().join(&relative);
                crate::worktree::worktree_add_detached(&bare, &wt, "origin/main").unwrap();
                assert!(wt.join(".git").exists(), "worktree {agent} was not created");
                let (device, inode) = git_worktrees
                    .directory_identity(&relative)
                    .unwrap()
                    .unwrap();
                crate::worktree::reclaim_worktree_beneath_if_identity(
                    &bare,
                    &git_worktrees,
                    &relative,
                    device,
                    inode,
                )
                .unwrap();
                let listed = git_in(bare_physical, &["worktree", "list", "--porcelain"]);
                assert!(
                    !listed.contains(&agent),
                    "reclaim left {agent} registered: {listed}"
                );
            }
            layout
        });

        let fake_bin = base.join("bin");
        fs::create_dir_all(&fake_bin).unwrap();
        let fake_opencode = fake_bin.join("opencode");
        fs::write(
            &fake_opencode,
            format!(
                "#!/bin/sh\n{PROBE_SCRIPT}\necho 'opencode server listening on http://127.0.0.1:9'\nexec sleep 30\n"
            ),
        )
        .unwrap();
        fs::set_permissions(&fake_opencode, fs::Permissions::from_mode(0o755)).unwrap();
        let worktree = base.join("devserver");
        fs::create_dir_all(&worktree).unwrap();

        for round in 0..3 {
            for fd in fds {
                let tag = format!("{round}-{fd}");

                // PTY agent.
                let out = base.join(format!("pty-{tag}"));
                let (_pty, _rx) = crate::pty::PtySession::spawn_recorded(
                    "sh",
                    &["-c".to_owned(), PROBE_SCRIPT.to_owned()],
                    None,
                    &[
                        ("FD".to_owned(), fd.to_string().into()),
                        ("OUT".to_owned(), out.display().to_string().into()),
                    ],
                    None,
                    &crate::sandbox::Restriction::None,
                )
                .await
                .unwrap();
                assert_eq!(
                    probe_outcome(&out).await,
                    "denied",
                    "PTY agent reached fd {fd}"
                );

                // Dev server.
                let out = base.join(format!("dev-{tag}"));
                let handle = crate::dev_server::start_dev_server(
                    crate::types::AgentId::new("probe"),
                    None,
                    None,
                    format!("dev-{tag}"),
                    format!("FD={fd} OUT='{}'; {PROBE_SCRIPT}", out.display()),
                    ".".to_owned(),
                    worktree.clone(),
                    crate::engine::SignalSender::new(16),
                    Default::default(),
                    None,
                    None,
                )
                .await
                .unwrap();
                assert_eq!(
                    probe_outcome(&out).await,
                    "denied",
                    "dev server reached fd {fd}"
                );
                // The probe exits on its own; the handle only has to go.
                handle
                    .stopped
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                drop(handle);

                // Opencode auth helper.
                let out = base.join(format!("helper-{tag}"));
                let data = base.join(format!("helper-data-{tag}"));
                fs::create_dir_all(&data).unwrap();
                let env = std::collections::HashMap::from([
                    (
                        "PATH".to_owned(),
                        format!("{}:/usr/bin:/bin", fake_bin.display()),
                    ),
                    ("FD".to_owned(), fd.to_string()),
                    ("OUT".to_owned(), out.display().to_string()),
                ]);
                let mut spawned = None;
                for _ in 0..50 {
                    match crate::adapter::opencode_auth_helper::spawn_helper(
                        &env.iter()
                            .map(|(k, v)| (k.clone(), v.clone().into()))
                            .collect(),
                        &data,
                    )
                    .await
                    {
                        Ok(helper) => {
                            spawned = Some(helper);
                            break;
                        }
                        // A child forked by a parallel test can briefly hold
                        // the fake binary's write descriptor.
                        Err(error) if error.to_string().contains("Text file busy") => {
                            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                        }
                        Err(error) => panic!("helper spawn failed: {error}"),
                    }
                }
                let (_, pgid) = spawned.expect("helper spawned");
                assert_eq!(
                    probe_outcome(&out).await,
                    "denied",
                    "auth helper reached fd {fd}"
                );
                crate::adapter::opencode_auth_helper::kill_pgroup(pgid);
            }
        }

        let layout = git.join().expect("descriptor-path git operations failed");
        let checkouts = worktrees.path().join(layout.bucket());
        assert_eq!(fs::read_dir(checkouts).unwrap().count(), 0);
    }

    #[test]
    fn descriptor_paths_reach_the_admitted_directory() {
        let holder = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(holder.path(), false).unwrap();
        let child = root.child(Path::new("nested"), true).unwrap();
        std::fs::write(child.descriptor_path().join("file"), b"pinned").unwrap();
        assert_eq!(
            std::fs::read(root.descriptor_path().join("nested/file")).unwrap(),
            b"pinned"
        );
        std::fs::create_dir_all(root.descriptor_path().join("a/b")).unwrap();
        assert!(holder.path().join("a/b").is_dir());
    }

    // Only Linux names roots through `/proc/self/fd`, which the registry parses.
    #[cfg(target_os = "linux")]
    #[test]
    fn dropped_roots_leave_the_registry() {
        let holder = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(holder.path(), false).unwrap();
        let path = root.descriptor_path();
        assert_eq!(named_pinned_descriptors([path.as_os_str()]).len(), 1);
        let raw = root.fd.as_raw_fd();
        let entry = pinned_descriptors().get(&raw).cloned().unwrap();
        assert!(Weak::ptr_eq(&entry, &Arc::downgrade(&root.fd)));
        drop(root);
        // A parallel test may already have reused the number for its own root,
        // so only this root's entry has to be gone.
        assert!(entry.upgrade().is_none());
        assert!(!pinned_descriptors()
            .get(&raw)
            .is_some_and(|current| Weak::ptr_eq(current, &entry)));
    }

    #[test]
    fn descriptor_names_are_parsed_inside_arguments() {
        let holder = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(holder.path(), false).unwrap();
        let raw = root.fd.as_raw_fd();
        let embedded = OsString::from(format!("core.worktree=/proc/self/fd/{raw}/x"));
        let found = named_pinned_descriptors([embedded.as_os_str()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].as_raw_fd(), raw);
        let longer = OsString::from(format!("/proc/self/fd/{raw}9"));
        let unrelated = OsString::from(format!("/proc/self/fd/{raw}x"));
        assert!(named_pinned_descriptors([unrelated.as_os_str()]).is_empty());
        // `{raw}9` is a different number; only a live root with that number
        // may match.
        assert!(named_pinned_descriptors([longer.as_os_str()])
            .iter()
            .all(|fd| fd.as_raw_fd() != raw));
    }

    #[test]
    fn atomic_write_refuses_a_symlink_at_its_actual_temp_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let marker = dir.path().join("mise-gc.complete");
        let state = root.child(Path::new("public"), true).unwrap();
        let error = state
            .write_regular_atomic_with(Path::new("used.json"), b"results", |temp| {
                symlink(&marker, state.path().join(temp)).unwrap();
            })
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert!(
            !marker.exists(),
            "the planted temp must not create a marker"
        );
        assert!(!state.path().join("used.json").exists());
    }

    #[test]
    fn atomic_write_stays_on_open_parent_after_symlink_swap() {
        let holder = tempfile::tempdir().unwrap();
        let agent = holder.path().join("agent");
        let outside = holder.path().join("outside");
        fs::create_dir_all(agent.join("project")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let parked = agent.join("parked");
        let root = PinnedRoot::admit(&agent, false).unwrap();
        root.write_regular_atomic_with(Path::new("project/body.md"), b"safe", |_| {
            fs::rename(agent.join("project"), &parked).unwrap();
            symlink(&outside, agent.join("project")).unwrap();
        })
        .unwrap();
        assert_eq!(fs::read(parked.join("body.md")).unwrap(), b"safe");
        assert!(!outside.join("body.md").exists());
    }

    fn populated(path: &Path) {
        fs::create_dir_all(path.join("nested")).unwrap();
        fs::write(path.join("nested/value"), b"inside").unwrap();
    }

    fn assert_normal_cleanup(root: &Path, relative: &Path) {
        let target = root.join(relative);
        populated(&target);
        remove_dir_all_beneath(root, relative).unwrap();
        assert!(!target.exists());
    }

    fn assert_parent_swap_safe(root: &Path, relative: &Path) {
        let outside = tempfile::tempdir().unwrap();
        let outside_target = outside.path().join(relative.file_name().unwrap());
        populated(&outside_target);
        let sentinel = outside_target.join("sentinel");
        fs::write(&sentinel, b"outside").unwrap();

        let parent_rel = relative.parent().unwrap_or(Path::new(""));
        let parent = root.join(parent_rel);
        let parked = root.join(format!(
            "{}.parked",
            parent
                .file_name()
                .unwrap_or(OsStr::new("root"))
                .to_string_lossy()
        ));
        remove_dir_all_beneath_after(root, relative, || {
            fs::rename(&parent, &parked).unwrap();
            symlink(outside.path(), &parent).unwrap();
        })
        .unwrap();

        assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
        assert!(!parked.join(relative.file_name().unwrap()).exists());
    }

    /// Give every directory under `dir` its permissions back, so the tempdir
    /// can be dropped. Walks by directory entry rather than by expected name:
    /// the failed walk unwinds its renames, so the tree is back under its own
    /// names, but a step the unwind could not undo may still be a
    /// `.unc-delete-<uuid>` marker and it needs its mode restored too.
    fn restore_modes(dir: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o755));
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                restore_modes(&entry.path());
            }
        }
    }

    /// Mode bits do not deny root, so both permission tests below would remove
    /// the tree happily under uid 0 and assert nothing. CI containers run as
    /// root; skip there instead of failing.
    fn root_ignores_mode_bits() -> bool {
        if rustix::process::geteuid().is_root() {
            eprintln!("skipped: mode bits do not deny root");
            return true;
        }
        false
    }

    /// EACCES on a removal the runtime cannot repair means somebody else owns
    /// the directory holding the files. That is permanent for an unprivileged
    /// runtime, so the error has to name the mode and the uids instead of
    /// saying "os error 13". In one case a container running as root left
    /// 1.7 GB in a worktree that the sweeper could not reclaim after seven attempts.
    /// The unrepaired walk stands in for that foreign owner.
    #[test]
    fn an_unwritable_directory_names_its_owner_and_mode() {
        use std::os::unix::fs::PermissionsExt;
        if root_ignores_mode_bits() {
            return;
        }
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("worktrees");
        let locked = root.join("repo/agent/locked");
        fs::create_dir_all(&locked).unwrap();
        fs::write(locked.join("held"), b"cannot be unlinked").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();

        let error = remove_dir_all_beneath_unrepaired(&root, Path::new("repo/agent")).unwrap_err();
        restore_modes(&root);

        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        let message = error.to_string();
        assert!(message.contains("unlink"), "{message}");
        assert!(message.contains("containing directory is"), "{message}");
        assert!(message.contains("mode 0555"), "{message}");
        assert!(
            message.contains(&format!("euid {}", rustix::process::geteuid().as_raw())),
            "{message}"
        );
    }

    /// The same failure one level up: a directory nobody can search cannot even
    /// be opened, so the blame belongs to the ENTRY rather than to the parent
    /// the runtime can still write to.
    #[test]
    fn a_directory_without_search_permission_names_the_entry() {
        use std::os::unix::fs::PermissionsExt;
        if root_ignores_mode_bits() {
            return;
        }
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("worktrees");
        let sealed = root.join("repo/agent/sealed");
        fs::create_dir_all(&sealed).unwrap();
        fs::write(sealed.join("held"), b"unreachable").unwrap();
        fs::set_permissions(&sealed, fs::Permissions::from_mode(0o000)).unwrap();

        // The bare walk: the public entry point repairs an own `0000` dir.
        let error =
            remove_dir_all_beneath_after(&root, Path::new("repo/agent"), || {}).unwrap_err();
        restore_modes(&root);

        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        let message = error.to_string();
        assert!(message.contains("open"), "{message}");
        assert!(message.contains("entry is"), "{message}");
        assert!(message.contains("mode 0000"), "{message}");
    }

    /// Every `.unc-delete-*` still on disk below `path`, by full path.
    fn leftover_markers(path: &Path) -> Vec<PathBuf> {
        let mut found = Vec::new();
        let mut pending = vec![path.to_path_buf()];
        while let Some(dir) = pending.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let entry_path = entry.path();
                if entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".unc-delete-")
                {
                    found.push(entry_path.clone());
                }
                if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    pending.push(entry_path);
                }
            }
        }
        found
    }

    /// The diagnostics above are only actionable if the path they name still
    /// exists. A walk that fails partway has already renamed each directory it
    /// descended into, so without the unwind the operator is told to go fix a
    /// `.unc-delete-<uuid>` that means nothing, and the next pass re-reports the
    /// tree under a different name again.
    #[test]
    fn a_failed_removal_leaves_the_tree_under_its_own_names() {
        use std::os::unix::fs::PermissionsExt;
        if root_ignores_mode_bits() {
            return;
        }
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("worktrees");
        let target = root.join("repo/agent");
        let locked = target.join("keep/build");
        fs::create_dir_all(&locked).unwrap();
        fs::write(locked.join("artifact"), b"built as root").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();

        let error = remove_dir_all_beneath_unrepaired(&root, Path::new("repo/agent")).unwrap_err();
        restore_modes(&root);

        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(locked.join("artifact")).unwrap(), b"built as root");
        assert_eq!(leftover_markers(&target), Vec::<PathBuf>::new());
    }

    /// And because the names survive, a retry after the permission is corrected
    /// finishes the job instead of walking a tree of markers.
    #[test]
    fn retry_after_permission_is_fixed_completes_the_delete() {
        use std::os::unix::fs::PermissionsExt;
        if root_ignores_mode_bits() {
            return;
        }
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("worktrees");
        let target = root.join("repo/agent");
        let locked = target.join("keep/build");
        fs::create_dir_all(&locked).unwrap();
        fs::write(locked.join("artifact"), b"built as root").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();

        remove_dir_all_beneath_unrepaired(&root, Path::new("repo/agent")).unwrap_err();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        remove_dir_all_beneath(&root, Path::new("repo/agent")).unwrap();

        assert!(!target.exists());
    }

    fn mode_of(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
    }

    /// The module cache shape `go` leaves under `GOPATH/pkg/mod`: every
    /// directory `0555`, every file `0444`, the target root included.
    fn go_module_cache(target: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let module = target.join("tools/gopath/pkg/mod/example.com/m@v1.2.3");
        fs::create_dir_all(module.join("internal/sub")).unwrap();
        fs::write(module.join("go.mod"), b"module example.com/m").unwrap();
        fs::write(module.join("internal/sub/a.go"), b"package sub").unwrap();
        for file in ["go.mod", "internal/sub/a.go"] {
            fs::set_permissions(module.join(file), fs::Permissions::from_mode(0o444)).unwrap();
        }
        for dir in [
            module.join("internal/sub"),
            module.join("internal"),
            module.clone(),
            target.join("tools/gopath/pkg/mod/example.com"),
            target.join("tools/gopath/pkg/mod"),
            target.to_path_buf(),
        ] {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o555)).unwrap();
        }
    }

    #[test]
    fn a_read_only_module_cache_is_removed() {
        if root_ignores_mode_bits() {
            return;
        }
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("agents");
        let target = root.join("agent");
        go_module_cache(&target);

        let pinned = PinnedRoot::admit(&root, false).unwrap();
        pinned.remove_dir_all(Path::new("agent")).unwrap();

        assert!(!target.exists());
        assert_eq!(mode_of(&root) & 0o700, 0o700);
    }

    #[test]
    fn a_read_only_held_directory_is_cleared() {
        if root_ignores_mode_bits() {
            return;
        }
        let repos = tempfile::tempdir().unwrap();
        let target = repos.path().join("artifacts/agent");
        go_module_cache(&target);

        let pinned = PinnedRoot::admit(repos.path(), false).unwrap();
        pinned
            .clear_dir_except(Path::new("artifacts/agent"), OsStr::new("keep"))
            .unwrap();

        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
    }

    /// Repair goes through descriptors the walk opened `O_NOFOLLOW`, so a
    /// symlink inside the tree is unlinked as a link and the read-only
    /// directory it names keeps its mode and contents.
    #[test]
    fn repair_never_changes_a_directory_behind_a_symlink() {
        use std::os::unix::fs::PermissionsExt;
        if root_ignores_mode_bits() {
            return;
        }
        let repos = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let protected = outside.path().join("protected");
        fs::create_dir_all(&protected).unwrap();
        fs::write(protected.join("held"), b"outside").unwrap();
        fs::set_permissions(&protected, fs::Permissions::from_mode(0o555)).unwrap();
        let root = repos.path().join("agents");
        let target = root.join("agent");
        fs::create_dir_all(target.join("tools")).unwrap();
        symlink(&protected, target.join("tools/linked")).unwrap();
        symlink(&protected, target.join("linked")).unwrap();
        fs::set_permissions(target.join("tools"), fs::Permissions::from_mode(0o555)).unwrap();

        remove_dir_all_beneath(&root, Path::new("agent")).unwrap();

        assert!(!target.exists());
        assert_eq!(mode_of(&protected), 0o555);
        assert_eq!(fs::read(protected.join("held")).unwrap(), b"outside");
        fs::set_permissions(&protected, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn worktree_bucket_swap_cannot_redirect_recursive_delete() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("worktrees");
        populated(&root.join("repo/agent"));
        assert_parent_swap_safe(&root, Path::new("repo/agent"));
    }

    #[test]
    fn cancelled_worktree_leaf_swap_cannot_delete_outside_sentinel() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("worktrees");
        let target = root.join("repo/agent");
        populated(&target);
        let parked = root.join("repo/agent.parked");
        let outside = tempfile::tempdir().unwrap();
        let sentinel = outside.path().join("sentinel");
        fs::write(&sentinel, b"outside").unwrap();
        let error = remove_dir_all_beneath_after(&root, Path::new("repo/agent"), || {
            fs::rename(&target, &parked).unwrap();
            symlink(outside.path(), &target).unwrap();
        })
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
        assert!(parked.join("nested/value").exists());
    }

    #[test]
    fn worktree_in_root_cleanup_removes_only_agent_directory() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("worktrees");
        fs::create_dir_all(&root).unwrap();
        assert_normal_cleanup(&root, Path::new("repo/agent"));
    }

    #[test]
    fn artifact_root_swap_cannot_redirect_recursive_delete() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("root-a");
        populated(&root.join("agent"));
        let parked = repos.path().join("root-a.parked");
        let outside = tempfile::tempdir().unwrap();
        populated(&outside.path().join("agent"));
        let sentinel = outside.path().join("agent/sentinel");
        fs::write(&sentinel, b"outside").unwrap();
        remove_dir_all_beneath_after(&root, Path::new("agent"), || {
            fs::rename(&root, &parked).unwrap();
            symlink(outside.path(), &root).unwrap();
        })
        .unwrap();
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
        assert!(!parked.join("agent").exists());
    }

    #[test]
    fn artifact_in_root_cleanup_removes_agent_directory() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("root-a");
        fs::create_dir_all(&root).unwrap();
        assert_normal_cleanup(&root, Path::new("agent"));
    }

    #[test]
    fn pinned_root_identity_survives_path_retarget() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("owned");
        let external = parent.path().join("external");
        populated(&root.join("agent"));
        populated(&external.join("agent"));
        let pinned = PinnedRoot::admit(&root, false).unwrap();
        let parked = parent.path().join("owned-parked");
        fs::rename(&root, &parked).unwrap();
        symlink(&external, &root).unwrap();

        pinned.remove_dir_all(Path::new("agent")).unwrap();
        assert!(!parked.join("agent").exists());
        assert!(external.join("agent/nested/value").exists());
    }

    #[test]
    fn process_artifact_ancestor_swap_clears_held_directory_only() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("root-a");
        let target = root.join("agent");
        populated(&target);
        fs::write(target.join("pty-recording.cast"), b"recording").unwrap();
        let parked = repos.path().join("root-a.parked");
        let outside = tempfile::tempdir().unwrap();
        populated(&outside.path().join("agent"));
        let sentinel = outside.path().join("agent/sentinel");
        fs::write(&sentinel, b"outside").unwrap();
        clear_dir_beneath_except_after(
            &root,
            Path::new("agent"),
            OsStr::new("pty-recording.cast"),
            || {
                fs::rename(&root, &parked).unwrap();
                symlink(outside.path(), &root).unwrap();
            },
        )
        .unwrap();
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
        assert!(parked.join("agent/pty-recording.cast").exists());
        assert!(!parked.join("agent/nested").exists());
    }

    #[test]
    fn process_artifact_leaf_swap_clears_held_directory_only() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("root-a");
        let target = root.join("agent");
        populated(&target);
        fs::write(target.join("pty-recording.cast"), b"recording").unwrap();
        let parked = root.join("agent.parked");
        let outside = tempfile::tempdir().unwrap();
        populated(outside.path());
        let sentinel = outside.path().join("sentinel");
        fs::write(&sentinel, b"outside").unwrap();
        clear_dir_beneath_except_after(
            &root,
            Path::new("agent"),
            OsStr::new("pty-recording.cast"),
            || {
                fs::rename(&target, &parked).unwrap();
                symlink(outside.path(), &target).unwrap();
            },
        )
        .unwrap();
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
        assert!(parked.join("pty-recording.cast").exists());
        assert!(!parked.join("nested").exists());
    }

    #[test]
    fn task_upload_root_swap_cannot_redirect_recursive_delete() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("root-b");
        populated(&root.join("task"));
        let parked = repos.path().join("root-b.parked");
        let outside = tempfile::tempdir().unwrap();
        populated(&outside.path().join("task"));
        let sentinel = outside.path().join("task/sentinel");
        fs::write(&sentinel, b"outside").unwrap();
        remove_dir_all_beneath_after(&root, Path::new("task"), || {
            fs::rename(&root, &parked).unwrap();
            symlink(outside.path(), &root).unwrap();
        })
        .unwrap();
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
        assert!(!parked.join("task").exists());
    }

    #[test]
    fn task_upload_in_root_cleanup_removes_task_directory() {
        let repos = tempfile::tempdir().unwrap();
        let root = repos.path().join("root-b");
        fs::create_dir_all(&root).unwrap();
        assert_normal_cleanup(&root, Path::new("task"));
    }

    #[test]
    fn task_tmp_entry_swap_cannot_redirect_recursive_delete() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("unc-task");
        populated(&target);
        let parked = root.path().join("unc-task.parked");
        let outside = tempfile::tempdir().unwrap();
        let sentinel = outside.path().join("sentinel");
        fs::write(&sentinel, b"outside").unwrap();
        let error = remove_dir_all_beneath_after(root.path(), Path::new("unc-task"), || {
            fs::rename(&target, &parked).unwrap();
            symlink(outside.path(), &target).unwrap();
        })
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
        assert!(parked.join("nested/value").exists());
    }

    #[test]
    fn relative_cleanup_root_is_resolved_before_deletion() {
        let cwd = std::env::current_dir().unwrap();
        let holder = tempfile::Builder::new()
            .prefix("unc-relative-cleanup-")
            .tempdir_in(&cwd)
            .unwrap();
        let relative_root = holder.path().strip_prefix(&cwd).unwrap().join("root");
        populated(&cwd.join(&relative_root).join("agent"));

        remove_dir_all_beneath(&relative_root, Path::new("agent")).unwrap();

        assert!(!cwd.join(relative_root).join("agent").exists());
    }

    #[test]
    fn symlink_cleanup_root_is_bound_to_its_canonical_target() {
        let holder = tempfile::tempdir().unwrap();
        let real_root = holder.path().join("real-root");
        populated(&real_root.join("agent"));
        let alias = holder.path().join("root-alias");
        symlink(&real_root, &alias).unwrap();

        remove_dir_all_beneath(&alias, Path::new("agent")).unwrap();

        assert!(!real_root.join("agent").exists());
    }
    #[test]
    fn streamed_atomic_publication_cleans_partial_temp_and_refuses_links() {
        struct Broken;
        impl io::Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("injected read failure"))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        root.write_regular_atomic(Path::new("file"), b"complete")
            .unwrap();
        assert!(root
            .write_regular_atomic_from_reader(Path::new("file"), &mut Broken)
            .is_err());
        assert_eq!(std::fs::read(dir.path().join("file")).unwrap(), b"complete");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), dir.path().join("link")).unwrap();
        assert!(root
            .write_regular_atomic_from_reader(Path::new("link/outside"), &mut &b"data"[..])
            .is_err());
        assert!(!outside.path().join("outside").exists());
        root.write_regular_atomic_from_reader(Path::new("published"), &mut &b"data"[..])
            .unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("published")).unwrap(),
            b"data"
        );
    }

    /// A [`ForeignReclaimer`] stand-in that records what it was asked to
    /// reclaim and "hands back" the tree by opening its modes.
    struct FakeReclaimer {
        calls: Mutex<Vec<(PathBuf, (u64, u64))>>,
    }

    impl FakeReclaimer {
        fn new() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
            }
        }
    }

    impl ForeignReclaimer for FakeReclaimer {
        fn reclaim(
            &self,
            parent: &PinnedRoot,
            relative: &Path,
            expected: (u64, u64),
            scope: ReclaimScope,
        ) -> Result<(), String> {
            assert_eq!(scope, ReclaimScope::All);
            self.calls
                .lock()
                .unwrap()
                .push((relative.to_path_buf(), expected));
            open_up(&parent.path().join(relative));
            Ok(())
        }
    }

    fn set_dir_mode(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    /// `0755` on every directory below `root`, root included.
    fn open_up(root: &Path) {
        let mut pending = vec![root.to_path_buf()];
        while let Some(dir) = pending.pop() {
            set_dir_mode(&dir, 0o755);
            for entry in fs::read_dir(&dir).unwrap() {
                let entry = entry.unwrap();
                if entry.file_type().unwrap().is_dir() {
                    pending.push(entry.path());
                }
            }
        }
    }

    /// A tree the walk cannot empty without help: a `0555` dir holding a file,
    /// removed with repair disabled so it stands in for a dir another uid owns.
    fn blocked_tree(root: &Path) -> PathBuf {
        let target = root.join("agent");
        fs::create_dir_all(target.join("pg")).unwrap();
        fs::write(target.join("pg/.s.PGSQL.5432.lock"), b"1").unwrap();
        set_dir_mode(&target.join("pg"), 0o555);
        target
    }

    fn foreign_scan(
        calls: &Mutex<usize>,
    ) -> impl Fn(&PinnedRoot, &Path, (u64, u64)) -> io::Result<crate::docker::reclaim::Scan> + '_
    {
        move |_, relative, _| {
            *calls.lock().unwrap() += 1;
            Ok(crate::docker::reclaim::Scan {
                repaired: 0,
                foreign: Some(crate::docker::reclaim::ForeignDir {
                    relative: relative.join("pg"),
                    uid: 999,
                    gid: 1000,
                    mode: 0o1775,
                }),
            })
        }
    }

    #[test]
    fn a_denied_removal_repairs_own_unreadable_dirs_and_retries() {
        if rustix::process::geteuid().is_root() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("agent");
        fs::create_dir_all(target.join("locked/inner")).unwrap();
        fs::write(target.join("locked/inner/file"), b"x").unwrap();
        set_dir_mode(&target.join("locked"), 0o000);
        let pinned = PinnedRoot::admit(dir.path(), false).unwrap();
        assert_eq!(
            pinned
                .remove_dir_all_unassisted(Path::new("agent"))
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
        pinned.remove_dir_all(Path::new("agent")).unwrap();
        assert!(!target.exists());

        // The path entry point that spawn-time worktree reclaim uses.
        fs::create_dir_all(target.join("locked")).unwrap();
        set_dir_mode(&target.join("locked"), 0o000);
        remove_dir_all_beneath(dir.path(), Path::new("agent")).unwrap();
        assert!(!target.exists());
    }

    #[test]
    fn a_foreign_dir_is_reclaimed_on_the_pinned_identity_then_removed() {
        if rustix::process::geteuid().is_root() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let target = blocked_tree(dir.path());
        let pinned = PinnedRoot::admit(dir.path(), false).unwrap();
        let identity = pinned
            .directory_identity(Path::new("agent"))
            .unwrap()
            .unwrap();
        let reclaimer = FakeReclaimer::new();
        let scans = Mutex::new(0);
        assisted_with(
            &pinned,
            Path::new("agent"),
            None,
            || remove_dir_all_from_fd(&pinned.fd, Path::new("agent"), None, || {}),
            &foreign_scan(&scans),
            Some(&reclaimer),
        )
        .unwrap();
        assert!(!target.exists());
        assert_eq!(*scans.lock().unwrap(), 1);
        assert_eq!(
            *reclaimer.calls.lock().unwrap(),
            vec![(PathBuf::from("agent"), identity)]
        );
    }

    #[test]
    fn without_a_reclaimer_the_original_denial_is_returned() {
        if rustix::process::geteuid().is_root() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let target = blocked_tree(dir.path());
        let pinned = PinnedRoot::admit(dir.path(), false).unwrap();
        let scans = Mutex::new(0);
        let error = assisted_with(
            &pinned,
            Path::new("agent"),
            None,
            || remove_dir_all_from_fd(&pinned.fd, Path::new("agent"), None, || {}),
            &foreign_scan(&scans),
            None,
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied, "{error}");
        assert!(error.to_string().contains("denied"), "{error}");
        assert!(target.join("pg/.s.PGSQL.5432.lock").exists());
        set_dir_mode(&target.join("pg"), 0o755);
    }

    #[test]
    fn a_replaced_fenced_target_is_refused_before_anything_is_touched() {
        if rustix::process::geteuid().is_root() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("agent");
        fs::create_dir_all(&target).unwrap();
        let pinned = PinnedRoot::admit(dir.path(), false).unwrap();
        let stale = pinned
            .directory_identity(Path::new("agent"))
            .unwrap()
            .unwrap();
        // The old execution's tree moved away (kept, so its inode is not
        // reused); a replacement owns the key, with an own `0000` dir that an
        // in-process repair would open up.
        fs::rename(&target, dir.path().join("old")).unwrap();
        fs::create_dir_all(target.join("locked")).unwrap();
        set_dir_mode(&target.join("locked"), 0o000);
        let reclaimer = FakeReclaimer::new();
        let scans = Mutex::new(0);

        // The fenced walk itself refuses the replacement.
        let error = assisted_with(
            &pinned,
            Path::new("agent"),
            Some(stale),
            || {
                remove_dir_all_from_fd_if_identity(
                    &pinned.fd,
                    Path::new("agent"),
                    stale.0,
                    stale.1,
                    runtime_uid(),
                )
            },
            &foreign_scan(&scans),
            Some(&reclaimer),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists, "{error}");

        // A denial raced by the replacement is refused by the re-pin too.
        let error = assisted_with(
            &pinned,
            Path::new("agent"),
            Some(stale),
            || Err(io::Error::from(io::ErrorKind::PermissionDenied)),
            &foreign_scan(&scans),
            Some(&reclaimer),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists, "{error}");

        // So does the public entry point, which runs the real repair scan.
        let error = pinned
            .remove_dir_all_if_identity(Path::new("agent"), stale.0, stale.1)
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists, "{error}");

        assert_eq!(*scans.lock().unwrap(), 0);
        assert!(reclaimer.calls.lock().unwrap().is_empty());
        assert_eq!(mode_of(&target.join("locked")) & 0o777, 0o000);
        set_dir_mode(&target.join("locked"), 0o755);
    }

    #[test]
    fn a_non_permission_failure_is_never_reclaimed() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("agent")).unwrap();
        let pinned = PinnedRoot::admit(dir.path(), false).unwrap();
        let reclaimer = FakeReclaimer::new();
        let scans = Mutex::new(0);
        let error = assisted_with(
            &pinned,
            Path::new("agent"),
            None,
            || Err(io::Error::from(io::ErrorKind::InvalidInput)),
            &foreign_scan(&scans),
            Some(&reclaimer),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert_eq!(*scans.lock().unwrap(), 0);
        assert!(reclaimer.calls.lock().unwrap().is_empty());
    }
}
