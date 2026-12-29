//! Reclaiming agent trees that a container left owned by somebody else.
//!
//! An agent may bind-mount its own agent dir or worktree into a container (the
//! [`policy`](super::policy) allows exactly those two roots). Whatever runs in
//! that container as another uid — root, postgres' 999, anything — writes
//! entries the unprivileged runtime cannot remove. The postgres image is the
//! canonical case: its entrypoint chowns the socket dir to 999, sets the sticky
//! bit, and a killed server leaves `.s.PGSQL.5432.lock` behind for good.
//!
//! Only **directories** matter. Unlinking an entry is governed by the directory
//! that holds it: its owner may remove any entry in it, sticky bit or not. So a
//! tree whose every directory belongs to the runtime with `u+rwx` is removable
//! whatever its files look like, and reclaim never touches a file. That is also
//! what keeps reclaim inside the tree: directories cannot be hard-linked, so
//! every inode it changes lives below the target, while a file — which may be
//! a hard link to an inode anywhere on the filesystem — keeps its metadata.
//!
//! Two passes, both built on [`Walk`]:
//!
//! * [`repair_and_scan_if_identity`] runs in the runtime. It grants the runtime `u+rwx` on
//!   directories it already owns (any runtime can, no docker needed) and
//!   reports the first directory owned by another uid.
//! * [`reclaim_if_identity`] fixes those through the runtime's OWN docker daemon, the only
//!   root the runtime can borrow: a throwaway container runs this binary in
//!   [`HELPER_ARG`] mode as root, with the target bind-mounted, and hands every
//!   directory back to the runtime uid.
//!
//! Every directory is first pinned with `O_PATH|O_NOFOLLOW`, which needs no
//! permission on the directory itself, so an unreadable `0000` dir — the target
//! root included — can still be identified and repaired. Mode and owner change
//! through `/proc/self/fd/<n>`, which resolves to the held inode and never to a
//! name a concurrent swap could redirect. Only then is the directory reopened
//! for reading and descended. The walk never crosses a filesystem boundary.

use std::ffi::{OsStr, OsString};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use bytes::Bytes;
use hyper::Method;
use serde_json::{json, Value};

use super::api::{self, DockerApiError};
use super::{DockerContext, LABEL_AGENT_ID, LABEL_RUNTIME_ID};
use crate::safe_remove::PinnedRoot;

/// argv[1] that turns the runtime binary into the in-container helper.
pub const HELPER_ARG: &str = "__unc-reclaim-foreign";
/// Where the runtime binary is mounted inside the helper container.
const HELPER_EXE: &str = "/.unc-reclaim";
/// Where the target tree is mounted inside the helper container.
const HELPER_TARGET: &str = "/target";
/// [`LABEL_AGENT_ID`] value prefix on helper containers. Startup cleanup's
/// key-only filter reaps an orphan; an agent's exit reap matches its exact id
/// and so never removes a helper that is mid-run.
pub const HELPER_LABEL_PREFIX: &str = "reclaim/";
/// Host paths the dynamically linked runtime binary needs to start. Each one
/// that exists is bind-mounted read-only at the same path.
const DEFAULT_LIBRARY_BINDS: &[&str] = &[
    "/usr",
    "/lib",
    "/lib64",
    "/lib32",
    "/libx32",
    "/etc/ld.so.cache",
];
/// Upper bound on one helper run. A chown of directories is fast even on a
/// worktree with a large `node_modules`; this only bounds a wedged daemon.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
/// Docker's default capabilities minus the three the helper needs: CHOWN,
/// DAC_OVERRIDE (open and search any directory) and FOWNER (chmod one it does
/// not own).
const DROPPED_CAPABILITIES: &[&str] = &[
    "AUDIT_WRITE",
    "FSETID",
    "KILL",
    "MKNOD",
    "NET_BIND_SERVICE",
    "NET_RAW",
    "SETFCAP",
    "SETGID",
    "SETPCAP",
    "SETUID",
    "SYS_CHROOT",
];
/// Bound on the non-waiting API calls.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);

/// A directory the runtime does not own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignDir {
    /// Relative to the root the scan was given.
    pub relative: PathBuf,
    pub uid: u32,
    pub gid: u32,
    pub mode: u32,
}

impl fmt::Display for ForeignDir {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} is uid {} gid {} mode {:04o}",
            self.relative.display(),
            self.uid,
            self.gid,
            self.mode
        )
    }
}

/// Which directories of a target the root helper changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReclaimScope {
    /// Every directory gets the runtime's uid and gid and `u+rwx`. For a tree
    /// that is about to be removed.
    All,
    /// Only directories owned by another uid. The runtime's own keep their
    /// group and mode at every depth. For a tree that stays.
    ForeignOnly,
}

impl ReclaimScope {
    fn arg(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::ForeignOnly => "foreign",
        }
    }

    fn parse(value: &OsStr) -> Option<Self> {
        [Self::All, Self::ForeignOnly]
            .into_iter()
            .find(|scope| value == scope.arg())
    }
}

/// What [`repair_and_scan_if_identity`] did and found.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Scan {
    /// Runtime-owned directories that were granted `u+rwx`.
    pub repaired: usize,
    /// The first directory owned by another uid. The scan does not descend
    /// into it and stops there.
    pub foreign: Option<ForeignDir>,
}

/// Repair runtime-owned directories below `parent/relative`, and report the
/// first directory owned by another uid. A missing target gives an empty scan.
/// When `expected` is set, a different directory at the name fails before
/// any directory is changed.
pub fn repair_and_scan_if_identity(
    parent: &PinnedRoot,
    relative: &Path,
    expected: Option<(u64, u64)>,
) -> io::Result<Scan> {
    #[cfg(target_os = "linux")]
    {
        let euid = rustix::process::geteuid().as_raw();
        let Some((dir, leaf)) = walk::open_parent(parent.descriptor(), relative)? else {
            return Ok(Scan::default());
        };
        let mut walk = walk::Walk::new(walk::Policy::Runtime { euid });
        walk.run(dir.as_ref(), &leaf, relative.to_path_buf(), expected)?;
        Ok(walk.into_scan())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (parent, relative, expected);
        Ok(Scan::default())
    }
}

/// The first directory at or below `parent/relative` owned by another uid.
/// Changes nothing. A runtime-owned directory that cannot be opened or searched
/// is passed over, so a foreign directory inside one is not found.
pub fn find_foreign(
    parent: &PinnedRoot,
    relative: &Path,
    expected: (u64, u64),
) -> io::Result<Option<ForeignDir>> {
    #[cfg(target_os = "linux")]
    {
        let euid = rustix::process::geteuid().as_raw();
        let Some((dir, leaf)) = walk::open_parent(parent.descriptor(), relative)? else {
            return Ok(None);
        };
        let mut walk = walk::Walk::new(walk::Policy::Inspect { euid });
        walk.run(dir.as_ref(), &leaf, relative.to_path_buf(), Some(expected))?;
        Ok(walk.into_scan().foreign)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (parent, relative, expected);
        Ok(None)
    }
}

/// The helper's own work: hand the directories below `target` that `scope`
/// covers to `uid:gid` with `u+rwx`, after proving `target` is the
/// `(st_dev, st_ino)` the runtime pinned. Returns how many directories changed.
#[cfg(target_os = "linux")]
pub fn reclaim_tree(
    target: &Path,
    expected: (u64, u64),
    uid: u32,
    gid: u32,
    scope: ReclaimScope,
) -> io::Result<usize> {
    let mut walk = walk::Walk::new(walk::Policy::Root { uid, gid, scope });
    walk.run(
        None,
        target.as_os_str(),
        target.to_path_buf(),
        Some(expected),
    )?;
    Ok(walk.into_scan().repaired)
}

/// Target, its `(st_dev, st_ino)`, the runtime's uid and gid, and the scope.
type HelperArgs = (PathBuf, (u64, u64), u32, u32, ReclaimScope);

/// Entry point for
/// `unc __unc-reclaim-foreign <target> <dev> <ino> <uid> <gid> <scope>`.
/// Runs before the async runtime exists and never returns.
pub fn run_helper(args: Vec<OsString>) -> ! {
    let parsed = (|| -> Result<HelperArgs, String> {
        let [target, dev, ino, uid, gid, scope] =
            <[OsString; 6]>::try_from(args).map_err(|_| {
                format!("usage: {HELPER_ARG} <target> <dev> <ino> <uid> <gid> <all|foreign>")
            })?;
        let num = |value: &OsStr, what: &str| -> Result<u64, String> {
            value
                .to_str()
                .and_then(|v| v.parse().ok())
                .ok_or_else(|| format!("invalid {what}: {value:?}"))
        };
        let id = |value: &OsStr, what: &str| -> Result<u32, String> {
            u32::try_from(num(value, what)?).map_err(|_| format!("invalid {what}: {value:?}"))
        };
        Ok((
            PathBuf::from(target),
            (num(&dev, "dev")?, num(&ino, "ino")?),
            id(&uid, "uid")?,
            id(&gid, "gid")?,
            ReclaimScope::parse(&scope).ok_or_else(|| format!("invalid scope: {scope:?}"))?,
        ))
    })();
    let (target, expected, uid, gid, scope) = match parsed {
        Ok(parsed) => parsed,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    };
    #[cfg(target_os = "linux")]
    match reclaim_tree(&target, expected, uid, gid, scope) {
        Ok(changed) => {
            println!("reclaimed {changed} directories");
            std::process::exit(0);
        }
        Err(error) => {
            eprintln!("reclaim {}: {error}", target.display());
            std::process::exit(1);
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (target, expected, uid, gid, scope);
        eprintln!("reclaim helper is Linux-only");
        std::process::exit(1);
    }
}

#[cfg(target_os = "linux")]
mod walk {
    use super::{ForeignDir, ReclaimScope, Scan};
    use rustix::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
    use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
    use rustix::process::{Gid, Uid};
    use std::ffi::{OsStr, OsString};
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Component, Path, PathBuf};

    fn os_error(error: rustix::io::Errno) -> io::Error {
        io::Error::from_raw_os_error(error.raw_os_error())
    }

    const READ_DIR: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);
    const PIN_DIR: OFlags = OFlags::PATH
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);

    /// Open every component of `relative` but the last for reading, and return
    /// that parent with the leaf name. `None` when a component is missing.
    pub(super) fn open_parent(
        root: BorrowedFd<'_>,
        relative: &Path,
    ) -> io::Result<Option<(Option<OwnedFd>, OsString)>> {
        let mut names = Vec::new();
        for component in relative.components() {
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
        let Some(leaf) = names.pop() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "empty relative path",
            ));
        };
        let mut current = fs::openat(root, ".", READ_DIR, Mode::empty()).map_err(os_error)?;
        for name in names {
            current = match fs::openat(&current, &name, READ_DIR, Mode::empty()) {
                Ok(fd) => fd,
                Err(rustix::io::Errno::NOENT) => return Ok(None),
                Err(error) => return Err(os_error(error)),
            };
        }
        Ok(Some((Some(current), leaf)))
    }

    /// Pin the leaf of `relative` below `root` with `O_PATH`, which needs no
    /// permission on the leaf itself. `None` when it does not exist.
    pub(super) fn pin_leaf(root: BorrowedFd<'_>, relative: &Path) -> io::Result<Option<OwnedFd>> {
        let Some((parent, leaf)) = open_parent(root, relative)? else {
            return Ok(None);
        };
        let parent = parent.expect("open_parent always returns a parent");
        match fs::openat(&parent, &leaf, PIN_DIR, Mode::empty()) {
            Ok(fd) => Ok(Some(fd)),
            Err(rustix::io::Errno::NOENT) => Ok(None),
            Err(error) => Err(os_error(error)),
        }
    }

    pub(super) fn identity(fd: &OwnedFd) -> io::Result<(u64, u64)> {
        let stat = fs::fstat(fd).map_err(os_error)?;
        #[allow(clippy::unnecessary_cast)]
        Ok((stat.st_dev as u64, stat.st_ino as u64))
    }

    #[derive(Clone, Copy)]
    pub(super) enum Policy {
        /// The unprivileged runtime: repair its own directories, stop at the
        /// first foreign one.
        Runtime { euid: u32 },
        /// The unprivileged runtime: change nothing, stop at the first foreign
        /// directory and pass over its own that it cannot open or search.
        Inspect { euid: u32 },
        /// The root helper: hand the directories in `scope` to `uid:gid`.
        Root {
            uid: u32,
            gid: u32,
            scope: ReclaimScope,
        },
    }

    enum Step {
        Descend(OwnedFd),
        Skip,
        Foreign(ForeignDir),
    }

    pub(super) struct Walk {
        policy: Policy,
        root_dev: Option<u64>,
        repaired: usize,
        foreign: Option<ForeignDir>,
        #[cfg(test)]
        visited: Vec<PathBuf>,
    }

    /// Every directory a read-only scan of `target` identified.
    #[cfg(test)]
    pub(super) fn inspected_directories(target: &Path) -> Vec<PathBuf> {
        let mut walk = Walk::new(Policy::Inspect {
            euid: rustix::process::geteuid().as_raw(),
        });
        walk.run(None, target.as_os_str(), target.to_path_buf(), None)
            .unwrap();
        walk.visited
    }

    fn magic(fd: &OwnedFd) -> String {
        format!("/proc/self/fd/{}", fd.as_raw_fd())
    }

    fn names(dir: &OwnedFd) -> io::Result<Vec<OsString>> {
        let mut reader = Dir::read_from(dir).map_err(os_error)?;
        let mut names = Vec::new();
        while let Some(entry) = reader.read() {
            let entry = entry.map_err(os_error)?;
            let bytes = entry.file_name().to_bytes();
            if bytes != b"." && bytes != b".." {
                names.push(OsStr::from_bytes(bytes).to_owned());
            }
        }
        Ok(names)
    }

    impl Walk {
        pub(super) fn new(policy: Policy) -> Self {
            Self {
                policy,
                root_dev: None,
                repaired: 0,
                foreign: None,
                #[cfg(test)]
                visited: Vec::new(),
            }
        }

        pub(super) fn into_scan(self) -> Scan {
            Scan {
                repaired: self.repaired,
                foreign: self.foreign,
            }
        }

        /// Walk the directory `name` below `dir` (`None`: `name` is absolute).
        pub(super) fn run(
            &mut self,
            dir: Option<&OwnedFd>,
            name: &OsStr,
            relative: PathBuf,
            expected: Option<(u64, u64)>,
        ) -> io::Result<()> {
            let root = match self.step(dir.map(|d| d.as_fd()), name, &relative, expected)? {
                Step::Descend(fd) => fd,
                Step::Skip => return Ok(()),
                Step::Foreign(found) => {
                    self.foreign = Some(found);
                    return Ok(());
                }
            };
            let pending = names(&root)?.into_iter();
            let mut stack = vec![(root, relative, pending)];
            while let Some((current, path, pending)) = stack.last_mut() {
                let Some(child) = pending.next() else {
                    stack.pop();
                    continue;
                };
                let stat = match fs::statat(&*current, &child, AtFlags::SYMLINK_NOFOLLOW) {
                    Ok(stat) => stat,
                    Err(rustix::io::Errno::NOENT) => continue,
                    Err(error) if self.passes_over(error) => continue,
                    Err(error) => return Err(os_error(error)),
                };
                if !FileType::from_raw_mode(stat.st_mode).is_dir() {
                    continue;
                }
                let child_path = path.join(&child);
                match self.step(Some(current.as_fd()), &child, &child_path, None)? {
                    Step::Descend(fd) => {
                        let pending = names(&fd)?.into_iter();
                        stack.push((fd, child_path, pending));
                    }
                    Step::Skip => {}
                    Step::Foreign(found) => {
                        self.foreign = Some(found);
                        return Ok(());
                    }
                }
            }
            Ok(())
        }

        /// A directory the inspecting runtime may not open or search.
        fn passes_over(&self, error: rustix::io::Errno) -> bool {
            matches!(self.policy, Policy::Inspect { .. }) && error == rustix::io::Errno::ACCESS
        }

        fn step(
            &mut self,
            dir: Option<BorrowedFd<'_>>,
            name: &OsStr,
            relative: &Path,
            expected: Option<(u64, u64)>,
        ) -> io::Result<Step> {
            let opened = match dir {
                Some(dir) => fs::openat(dir, name, PIN_DIR, Mode::empty()),
                None => fs::open(name, PIN_DIR, Mode::empty()),
            };
            let pinned = match opened {
                Ok(fd) => fd,
                // Gone, or swapped for a non-directory or a symlink since the
                // caller's stat: nothing of ours to repair at that name.
                Err(
                    rustix::io::Errno::NOENT | rustix::io::Errno::NOTDIR | rustix::io::Errno::LOOP,
                ) if expected.is_none() => return Ok(Step::Skip),
                Err(error) if self.passes_over(error) => return Ok(Step::Skip),
                Err(error) => return Err(os_error(error)),
            };
            #[cfg(test)]
            self.visited.push(relative.to_path_buf());
            let stat = fs::fstat(&pinned).map_err(os_error)?;
            #[allow(clippy::unnecessary_cast)]
            let (dev, ino) = (stat.st_dev as u64, stat.st_ino as u64);
            if let Some(expected) = expected {
                if (dev, ino) != expected {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "target identity changed: expected {}:{}, found {dev}:{ino}",
                            expected.0, expected.1
                        ),
                    ));
                }
            }
            match self.root_dev {
                None => self.root_dev = Some(dev),
                Some(root) if root != dev => return Ok(Step::Skip),
                Some(_) => {}
            }
            #[allow(clippy::unnecessary_cast)]
            let (uid, gid, mode) = (
                stat.st_uid as u32,
                stat.st_gid as u32,
                (stat.st_mode as u32) & 0o7777,
            );
            let mut changed = false;
            let mut keep_mode = false;
            match self.policy {
                Policy::Runtime { euid } | Policy::Inspect { euid } => {
                    if uid != euid {
                        return Ok(Step::Foreign(ForeignDir {
                            relative: relative.to_path_buf(),
                            uid,
                            gid,
                            mode,
                        }));
                    }
                    keep_mode = matches!(self.policy, Policy::Inspect { .. });
                }
                Policy::Root {
                    uid: owner,
                    scope: ReclaimScope::ForeignOnly,
                    ..
                } if uid == owner => keep_mode = true,
                Policy::Root {
                    uid: owner,
                    gid: group,
                    ..
                } => {
                    if uid != owner || gid != group {
                        fs::chownat(
                            fs::CWD,
                            magic(&pinned),
                            Some(Uid::from_raw(owner)),
                            Some(Gid::from_raw(group)),
                            AtFlags::empty(),
                        )
                        .map_err(os_error)?;
                        changed = true;
                    }
                }
            }
            if !keep_mode && mode & 0o700 != 0o700 {
                fs::chmod(magic(&pinned), Mode::from_bits_truncate(mode | 0o700))
                    .map_err(os_error)?;
                changed = true;
            }
            if changed {
                self.repaired += 1;
            }
            match fs::openat(&pinned, ".", READ_DIR, Mode::empty()) {
                Ok(readable) => Ok(Step::Descend(readable)),
                Err(error) if self.passes_over(error) => Ok(Step::Skip),
                Err(error) => Err(os_error(error)),
            }
        }
    }
}

/// How to start the helper container.
#[derive(Debug, Clone)]
pub struct Reclaimer {
    /// The runtime binary, mounted read-only at [`HELPER_EXE`].
    pub exe: PathBuf,
    /// `(host, container)` paths mounted read-only so `exe` can load. The
    /// host's own library directories, at the same paths, in production.
    pub library_binds: Vec<(PathBuf, PathBuf)>,
    pub timeout: Duration,
}

impl Reclaimer {
    /// This process's own binary and the host's library directories.
    pub fn for_current_process() -> Result<Self, ReclaimError> {
        let exe = std::env::current_exe()
            .map_err(|e| ReclaimError::Setup(format!("cannot locate the runtime binary: {e}")))?;
        if exe.to_string_lossy().ends_with(" (deleted)") {
            return Err(ReclaimError::Setup(
                "the runtime binary was replaced on disk; restart the runtime".into(),
            ));
        }
        Ok(Self {
            exe,
            library_binds: DEFAULT_LIBRARY_BINDS
                .iter()
                .map(PathBuf::from)
                .filter(|path| path.symlink_metadata().is_ok())
                .map(|path| (path.clone(), path))
                .collect(),
            timeout: DEFAULT_TIMEOUT,
        })
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ReclaimError {
    #[error("the docker daemon is not owned by this runtime")]
    NotOwned,
    #[error("{0}")]
    Setup(String),
    #[error("pin target: {0}")]
    Pin(io::Error),
    #[error("docker: {0}")]
    Api(#[from] DockerApiError),
    #[error("helper exited with status {code}: {logs}")]
    Helper { code: i64, logs: String },
}

/// Reclaim through the owned daemon only while the target is the directory `expected` names.
/// A different directory at the name is refused before any container exists;
/// the helper then re-checks the same identity before it changes anything.
pub async fn reclaim_if_identity(
    ctx: &DockerContext,
    reclaimer: &Reclaimer,
    parent: &PinnedRoot,
    relative: &Path,
    agent_id: &str,
    expected: (u64, u64),
    scope: ReclaimScope,
) -> Result<(), ReclaimError> {
    reclaim_after_pin(
        ctx,
        reclaimer,
        parent,
        relative,
        agent_id,
        Some(expected),
        scope,
        || {},
    )
    .await
}

/// Reclaim with a hook between pinning the target and mounting it, for
/// the live test that swaps the target for a symlink in that window.
#[doc(hidden)]
#[allow(clippy::too_many_arguments)]
pub async fn reclaim_after_pin<F: FnOnce()>(
    ctx: &DockerContext,
    reclaimer: &Reclaimer,
    parent: &PinnedRoot,
    relative: &Path,
    agent_id: &str,
    expected: Option<(u64, u64)>,
    scope: ReclaimScope,
    after_pin: F,
) -> Result<(), ReclaimError> {
    if !ctx.owned {
        return Err(ReclaimError::NotOwned);
    }
    let Some(identity) = pin_identity(parent, relative)? else {
        return Ok(());
    };
    if let Some(expected) = expected.filter(|expected| *expected != identity) {
        return Err(ReclaimError::Pin(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "target identity changed: expected {}:{}, found {}:{}",
                expected.0, expected.1, identity.0, identity.1
            ),
        )));
    }
    after_pin();

    let source = parent.path().join(relative);
    let uid = rustix::process::geteuid().as_raw();
    let gid = rustix::process::getegid().as_raw();
    let mut binds = vec![
        format!("{}:{HELPER_TARGET}", source.display()),
        format!("{}:{HELPER_EXE}:ro", reclaimer.exe.display()),
    ];
    binds.extend(
        reclaimer
            .library_binds
            .iter()
            .map(|(host, container)| format!("{}:{}:ro", host.display(), container.display())),
    );
    let body = |image: &str| {
        json!({
            "Image": image,
            "Entrypoint": [HELPER_EXE],
            "Cmd": [
                HELPER_ARG,
                HELPER_TARGET,
                identity.0.to_string(),
                identity.1.to_string(),
                uid.to_string(),
                gid.to_string(),
                scope.arg(),
            ],
            "Env": [],
            "WorkingDir": "/",
            "User": "0:0",
            "NetworkDisabled": true,
            "Labels": {
                LABEL_AGENT_ID: format!("{HELPER_LABEL_PREFIX}{agent_id}"),
                LABEL_RUNTIME_ID: ctx.runtime_id,
            },
            "HostConfig": {
                "Binds": binds,
                "NetworkMode": "none",
                "ReadonlyRootfs": true,
                // Keep only CHOWN, DAC_OVERRIDE and FOWNER of docker's
                // default set. Dropping is spelled out rather than
                // `ALL` + `CapAdd`, which an agent's filtering proxy refuses.
                "CapDrop": DROPPED_CAPABILITIES,
                "SecurityOpt": ["no-new-privileges"],
            },
        })
    };

    // A fresh image per run, addressed by the ID the import returns: no name
    // is ever looked up, so nothing an agent tags can stand in for it.
    let mut image = import_empty_image(&ctx.socket).await?;
    let created = match create_container(&ctx.socket, &body(&image)).await {
        // A concurrent prune can delete the fresh, unused image before the
        // create lands. Import again, once.
        Err(DockerApiError::Status { status, .. }) if status == hyper::StatusCode::NOT_FOUND => {
            image = import_empty_image(&ctx.socket).await?;
            create_container(&ctx.socket, &body(&image)).await
        }
        other => other,
    };
    let container = match created {
        Ok(id) => id,
        Err(error) => {
            remove_image(&ctx.socket, &image).await;
            return Err(error.into());
        }
    };
    let outcome = run_container(&ctx.socket, &container, reclaimer.timeout).await;
    let _ = api::request_with_body(
        &ctx.socket,
        Method::DELETE,
        &format!("/containers/{container}?force=true&v=true"),
        None,
        CALL_TIMEOUT,
    )
    .await;
    remove_image(&ctx.socket, &image).await;
    outcome
}

/// The [`ForeignReclaimer`](crate::safe_remove::ForeignReclaimer) every
/// descriptor-confined removal falls back to on a runtime that owns its
/// daemon. `main` installs it once docker is detected as owned.
#[derive(Debug, Clone)]
pub struct DaemonReclaimer {
    ctx: std::sync::Arc<DockerContext>,
    reclaimer: Reclaimer,
}

/// [`LABEL_AGENT_ID`] suffix for helpers started by a removal, which does not
/// know which agent the tree belonged to.
const CLEANUP_LABEL: &str = "cleanup";

impl DaemonReclaimer {
    /// `None` unless `ctx` is a daemon this runtime owns.
    pub fn new(ctx: std::sync::Arc<DockerContext>) -> Result<Option<Self>, ReclaimError> {
        if !ctx.owned {
            return Ok(None);
        }
        Ok(Some(Self {
            ctx,
            reclaimer: Reclaimer::for_current_process()?,
        }))
    }

    /// Build from parts, for tests that stage their own helper binary.
    pub fn with_reclaimer(ctx: std::sync::Arc<DockerContext>, reclaimer: Reclaimer) -> Self {
        Self { ctx, reclaimer }
    }
}

impl crate::safe_remove::ForeignReclaimer for DaemonReclaimer {
    /// Removals are synchronous and run anywhere: on blocking-pool threads,
    /// inside async tasks, in `Drop`. The helper is driven on a thread of its
    /// own with a private current-thread runtime, so it never needs, blocks, or
    /// nests inside the caller's executor.
    fn reclaim(
        &self,
        parent: &PinnedRoot,
        relative: &Path,
        expected: (u64, u64),
        scope: ReclaimScope,
    ) -> Result<(), String> {
        std::thread::scope(|threads| {
            threads
                .spawn(|| {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|error| format!("reclaim runtime: {error}"))?;
                    runtime
                        .block_on(reclaim_if_identity(
                            &self.ctx,
                            &self.reclaimer,
                            parent,
                            relative,
                            CLEANUP_LABEL,
                            expected,
                            scope,
                        ))
                        .map_err(|error| error.to_string())
                })
                .join()
                .unwrap_or_else(|_| Err("reclaim thread panicked".into()))
        })
    }
}

/// `(st_dev, st_ino)` of the target, pinned without needing any permission on
/// it. `None` when it does not exist.
fn pin_identity(parent: &PinnedRoot, relative: &Path) -> Result<Option<(u64, u64)>, ReclaimError> {
    #[cfg(target_os = "linux")]
    {
        match walk::pin_leaf(parent.descriptor(), relative).map_err(ReclaimError::Pin)? {
            Some(fd) => Ok(Some(walk::identity(&fd).map_err(ReclaimError::Pin)?)),
            None => Ok(None),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (parent, relative);
        Err(ReclaimError::Setup("reclaim is Linux-only".into()))
    }
}

async fn run_container(
    socket: &Path,
    container: &str,
    timeout: Duration,
) -> Result<(), ReclaimError> {
    api::request_with_body(
        socket,
        Method::POST,
        &format!("/containers/{container}/start"),
        None,
        CALL_TIMEOUT,
    )
    .await?;
    let waited = api::request_with_body(
        socket,
        Method::POST,
        &format!("/containers/{container}/wait"),
        None,
        timeout,
    )
    .await?;
    let waited: Value = serde_json::from_slice(&waited)
        .map_err(|e| DockerApiError::Malformed(format!("wait: {e}")))?;
    let code = waited
        .get("StatusCode")
        .and_then(Value::as_i64)
        .ok_or_else(|| DockerApiError::Malformed(format!("wait: {waited}")))?;
    if code == 0 {
        return Ok(());
    }
    let logs = api::request_with_body(
        socket,
        Method::GET,
        &format!("/containers/{container}/logs?stdout=true&stderr=true&tail=20"),
        None,
        CALL_TIMEOUT,
    )
    .await
    .map(|raw| demux_logs(&raw))
    .unwrap_or_default();
    Err(ReclaimError::Helper { code, logs })
}

async fn import_empty_image(socket: &Path) -> Result<String, DockerApiError> {
    // Two zero blocks: a valid, empty tar archive.
    let tar = Bytes::from(vec![0u8; 1024]);
    let response = api::request_with_body(
        socket,
        Method::POST,
        "/images/create?fromSrc=-",
        Some((tar, "application/x-tar")),
        CALL_TIMEOUT,
    )
    .await?;
    parse_import(&response)
}

/// The import answers with a stream of JSON progress objects; the image ID is
/// the `status` of the last one.
fn parse_import(response: &[u8]) -> Result<String, DockerApiError> {
    let mut id = None;
    for line in String::from_utf8_lossy(response).lines() {
        let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        if let Some(error) = value.get("error").and_then(Value::as_str) {
            return Err(DockerApiError::Malformed(format!("import: {error}")));
        }
        if let Some(status) = value.get("status").and_then(Value::as_str) {
            let status = status.trim();
            if status.starts_with("sha256:") && status.len() > "sha256:".len() {
                id = Some(status.to_string());
            }
        }
    }
    id.ok_or_else(|| DockerApiError::Malformed("import returned no image id".into()))
}

async fn create_container(socket: &Path, body: &Value) -> Result<String, DockerApiError> {
    let response = api::request_with_body(
        socket,
        Method::POST,
        "/containers/create",
        Some((Bytes::from(body.to_string()), "application/json")),
        CALL_TIMEOUT,
    )
    .await?;
    let value: Value = serde_json::from_slice(&response)
        .map_err(|e| DockerApiError::Malformed(format!("create: {e}")))?;
    value
        .get("Id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| DockerApiError::Malformed(format!("create: {value}")))
}

async fn remove_image(socket: &Path, image: &str) {
    let _ = api::request_with_body(
        socket,
        Method::DELETE,
        &format!("/images/{image}"),
        None,
        CALL_TIMEOUT,
    )
    .await;
}

/// Strip the 8-byte stream headers a non-TTY container's logs carry, and keep
/// the tail readable.
fn demux_logs(raw: &[u8]) -> String {
    let mut out = Vec::new();
    let mut rest = raw;
    while rest.len() >= 8 && matches!(rest[0], 0..=2) && rest[1..4] == [0, 0, 0] {
        let len = u32::from_be_bytes([rest[4], rest[5], rest[6], rest[7]]) as usize;
        let end = (8 + len).min(rest.len());
        out.extend_from_slice(&rest[8..end]);
        rest = &rest[end..];
    }
    out.extend_from_slice(rest);
    let text = String::from_utf8_lossy(&out);
    let text = text.trim();
    let tail: String = text
        .chars()
        .rev()
        .take(500)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    tail
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::docker::fake::FakeDaemon;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    fn set_mode(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    fn mode_of(path: &Path) -> u32 {
        std::fs::symlink_metadata(path).unwrap().mode() & 0o7777
    }

    fn running_as_root() -> bool {
        rustix::process::geteuid().is_root()
    }

    #[test]
    fn a_clean_tree_scans_empty_and_a_missing_target_is_nothing() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("a/b")).unwrap();
        std::fs::write(root.path().join("a/b/file"), b"x").unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        assert_eq!(
            repair_and_scan_if_identity(
                &pinned,
                Path::new("a"),
                pinned.directory_identity(Path::new("a")).unwrap()
            )
            .unwrap(),
            Scan::default()
        );
        assert_eq!(
            repair_and_scan_if_identity(&pinned, Path::new("absent/leaf"), None).unwrap(),
            Scan::default()
        );
    }

    #[test]
    fn own_unreadable_directories_are_repaired_root_included_and_then_removable() {
        if running_as_root() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("agent");
        std::fs::create_dir_all(target.join("deep/deeper")).unwrap();
        std::fs::write(target.join("deep/deeper/file"), b"x").unwrap();
        set_mode(&target.join("deep/deeper"), 0o000);
        set_mode(&target.join("deep"), 0o000);
        set_mode(&target, 0o000);
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        assert!(pinned
            .remove_dir_all_unassisted(Path::new("agent"))
            .is_err());

        let relative = Path::new("agent");
        let identity = pinned.directory_identity(relative).unwrap().unwrap();
        let scan = repair_and_scan_if_identity(&pinned, relative, Some(identity)).unwrap();
        assert_eq!(scan.foreign, None);
        assert_eq!(scan.repaired, 3);
        assert_eq!(mode_of(&target) & 0o700, 0o700);
        pinned
            .remove_dir_all_unassisted(Path::new("agent"))
            .unwrap();
        assert!(!target.exists());

        // The public removal runs the same repair by itself when denied.
        std::fs::create_dir_all(target.join("deep/deeper")).unwrap();
        set_mode(&target.join("deep/deeper"), 0o000);
        set_mode(&target.join("deep"), 0o000);
        set_mode(&target, 0o000);
        pinned.remove_dir_all(Path::new("agent")).unwrap();
        assert!(!target.exists());
    }

    #[test]
    fn a_fenced_scan_refuses_a_different_directory_untouched() {
        if running_as_root() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("agent");
        std::fs::create_dir_all(target.join("locked")).unwrap();
        set_mode(&target.join("locked"), 0o000);
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        let error =
            repair_and_scan_if_identity(&pinned, Path::new("agent"), Some((0, 0))).unwrap_err();
        assert!(error.to_string().contains("identity changed"), "{error}");
        assert_eq!(mode_of(&target.join("locked")), 0o000);
        set_mode(&target.join("locked"), 0o755);
    }

    #[test]
    fn files_never_block_and_keep_their_metadata() {
        if running_as_root() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let outside = root.path().join("outside");
        std::fs::write(&outside, b"x").unwrap();
        set_mode(&outside, 0o640);
        let target = root.path().join("agent");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::hard_link(&outside, target.join("alias")).unwrap();
        std::os::unix::fs::symlink("/etc", target.join("link")).unwrap();
        set_mode(&target, 0o500);
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();

        let relative = Path::new("agent");
        let identity = pinned.directory_identity(relative).unwrap().unwrap();
        let scan = repair_and_scan_if_identity(&pinned, relative, Some(identity)).unwrap();
        assert_eq!(
            scan,
            Scan {
                repaired: 1,
                foreign: None
            }
        );
        assert_eq!(mode_of(&outside), 0o640);
        assert!(std::fs::symlink_metadata(target.join("link"))
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[test]
    fn a_swapped_symlink_target_is_not_followed() {
        let root = tempfile::tempdir().unwrap();
        let elsewhere = root.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        set_mode(&elsewhere, 0o500);
        std::os::unix::fs::symlink(&elsewhere, root.path().join("agent")).unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        assert_eq!(
            repair_and_scan_if_identity(&pinned, Path::new("agent"), None).unwrap(),
            Scan::default()
        );
        assert_eq!(mode_of(&elsewhere), 0o500);
        set_mode(&elsewhere, 0o700);
    }

    #[test]
    fn the_helper_walk_fixes_directories_only_and_refuses_another_identity() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("agent");
        std::fs::create_dir_all(target.join("sub")).unwrap();
        let outside = root.path().join("outside");
        std::fs::write(&outside, b"x").unwrap();
        set_mode(&outside, 0o604);
        std::fs::hard_link(&outside, target.join("sub/alias")).unwrap();
        set_mode(&target.join("sub"), 0o000);
        let meta = std::fs::metadata(&target).unwrap();
        let uid = rustix::process::geteuid().as_raw();
        let gid = meta.gid();

        let all = ReclaimScope::All;
        assert!(reclaim_tree(&target, (meta.dev(), meta.ino() + 1), uid, gid, all).is_err());
        assert_eq!(mode_of(&target.join("sub")), 0o000);

        let changed = reclaim_tree(&target, (meta.dev(), meta.ino()), uid, gid, all).unwrap();
        assert!(changed >= 1, "{changed}");
        assert_eq!(mode_of(&target.join("sub")), 0o700);
        assert_eq!(mode_of(&outside), 0o604);
        let link = std::fs::metadata(&outside).unwrap();
        assert_eq!((link.uid(), link.gid()), (uid, meta.gid()));
    }

    /// Every directory here belongs to the caller, so a foreign-only pass has
    /// nothing to do, while a full one would open the modes.
    #[test]
    fn a_foreign_only_pass_leaves_the_owners_directories_alone() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("agent");
        std::fs::create_dir_all(target.join("sub/deeper")).unwrap();
        set_mode(&target.join("sub/deeper"), 0o500);
        set_mode(&target.join("sub"), 0o510);
        let meta = std::fs::metadata(&target).unwrap();
        let identity = (meta.dev(), meta.ino());
        let uid = rustix::process::geteuid().as_raw();
        let pass = |scope| reclaim_tree(&target, identity, uid, meta.gid(), scope).unwrap();

        assert_eq!(pass(ReclaimScope::ForeignOnly), 0);
        assert_eq!(mode_of(&target.join("sub")), 0o510);
        assert_eq!(mode_of(&target.join("sub/deeper")), 0o500);
        assert_eq!(pass(ReclaimScope::All), 2);
        assert_eq!(mode_of(&target.join("sub/deeper")), 0o700);
    }

    /// Directory order is up to the filesystem, so the test checks which
    /// directories the scan identified instead of where it stopped.
    #[test]
    fn the_read_only_scan_passes_over_locked_directories_and_changes_nothing() {
        if running_as_root() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("agent");
        for (name, mode) in [("unsearchable", 0o400), ("closed", 0o000)] {
            std::fs::create_dir_all(target.join(name).join("inner")).unwrap();
            set_mode(&target.join(name), mode);
        }
        std::fs::create_dir_all(target.join("open/inner")).unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        let identity = pinned
            .directory_identity(Path::new("agent"))
            .unwrap()
            .unwrap();
        assert_eq!(
            find_foreign(&pinned, Path::new("agent"), identity).unwrap(),
            None
        );
        assert!(find_foreign(&pinned, Path::new("agent"), (0, 0)).is_err());
        assert_eq!(mode_of(&target.join("unsearchable")), 0o400);
        assert_eq!(mode_of(&target.join("closed")), 0o000);

        let visited = walk::inspected_directories(&target);
        assert!(visited.contains(&target.join("open/inner")), "{visited:?}");
        assert!(visited.contains(&target.join("unsearchable")));
        assert!(!visited.contains(&target.join("unsearchable/inner")));
        set_mode(&target.join("unsearchable"), 0o700);
        set_mode(&target.join("closed"), 0o700);
    }

    #[test]
    fn import_answers_parse_to_the_last_image_id() {
        assert_eq!(
            parse_import(b"{\"status\":\"Downloading\"}\r\n{\"status\":\"sha256:abc\"}\r\n")
                .unwrap(),
            "sha256:abc"
        );
        assert!(parse_import(b"{\"error\":\"nope\"}").is_err());
        assert!(parse_import(b"{}").is_err());
    }

    #[test]
    fn logs_are_demultiplexed() {
        let mut raw = vec![2, 0, 0, 0, 0, 0, 0, 5];
        raw.extend_from_slice(b"oops\n");
        assert_eq!(demux_logs(&raw), "oops");
    }

    fn ctx(daemon: &FakeDaemon, owned: bool) -> DockerContext {
        DockerContext {
            socket: daemon.socket().to_path_buf(),
            runtime_id: "rt1".into(),
            owned,
        }
    }

    fn reclaimer() -> Reclaimer {
        Reclaimer {
            exe: PathBuf::from("/opt/unc"),
            library_binds: vec![(PathBuf::from("/usr"), PathBuf::from("/usr"))],
            timeout: Duration::from_secs(5),
        }
    }

    #[tokio::test]
    async fn reclaim_runs_a_fresh_image_by_id_with_a_pinned_target() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond("/images/create", json!({"status": "sha256:fresh"}))
            .await;
        daemon
            .respond("/containers/create", json!({"Id": "c1"}))
            .await;
        daemon
            .respond("/containers/c1/wait", json!({"StatusCode": 0}))
            .await;
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("agent")).unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        let meta = std::fs::metadata(root.path().join("agent")).unwrap();

        let relative = Path::new("agent");
        let expected = pinned.directory_identity(relative).unwrap().unwrap();
        reclaim_if_identity(
            &ctx(&daemon, true),
            &reclaimer(),
            &pinned,
            relative,
            "a1",
            expected,
            ReclaimScope::All,
        )
        .await
        .unwrap();

        let requests = daemon.requests().await;
        let calls: Vec<String> = requests
            .iter()
            .map(|r| format!("{} {}", r.method, r.path))
            .collect();
        assert_eq!(
            calls,
            vec![
                "POST /images/create?fromSrc=-",
                "POST /containers/create",
                "POST /containers/c1/start",
                "POST /containers/c1/wait",
                "DELETE /containers/c1?force=true&v=true",
                "DELETE /images/sha256:fresh",
            ]
        );
        assert!(
            !calls.iter().any(|c| c.starts_with("GET /images/")),
            "no image is ever looked up by name: {calls:?}"
        );
        let create = requests[1].json();
        assert_eq!(create["Image"], "sha256:fresh");
        assert_eq!(create["Entrypoint"], json!([HELPER_EXE]));
        assert_eq!(create["Env"], json!([]));
        assert_eq!(create["User"], "0:0");
        assert_eq!(create["HostConfig"]["NetworkMode"], "none");
        assert_eq!(create["Labels"][LABEL_AGENT_ID], "reclaim/a1");
        assert_eq!(create["Labels"][LABEL_RUNTIME_ID], "rt1");
        let canonical = pinned.path().join("agent");
        assert_eq!(
            create["HostConfig"]["Binds"],
            json!([
                format!("{}:/target", canonical.display()),
                "/opt/unc:/.unc-reclaim:ro",
                "/usr:/usr:ro",
            ])
        );
        assert_eq!(
            create["Cmd"],
            json!([
                HELPER_ARG,
                "/target",
                meta.dev().to_string(),
                meta.ino().to_string(),
                rustix::process::geteuid().as_raw().to_string(),
                rustix::process::getegid().as_raw().to_string(),
                "all",
            ])
        );
    }

    #[tokio::test]
    async fn a_failed_helper_reports_its_logs_and_is_still_removed() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond("/images/create", json!({"status": "sha256:fresh"}))
            .await;
        daemon
            .respond("/containers/create", json!({"Id": "c1"}))
            .await;
        daemon
            .respond("/containers/c1/wait", json!({"StatusCode": 1}))
            .await;
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("agent")).unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();

        let relative = Path::new("agent");
        let expected = pinned.directory_identity(relative).unwrap().unwrap();
        let error = reclaim_if_identity(
            &ctx(&daemon, true),
            &reclaimer(),
            &pinned,
            relative,
            "a1",
            expected,
            ReclaimScope::All,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(error, ReclaimError::Helper { code: 1, .. }),
            "{error}"
        );
        assert_eq!(
            daemon
                .requests_to("/containers/c1")
                .await
                .iter()
                .filter(|r| r.method == "DELETE")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn reclaim_refuses_a_daemon_it_does_not_own_and_skips_a_missing_target() {
        let daemon = FakeDaemon::start().await;
        let root = tempfile::tempdir().unwrap();
        let pinned = PinnedRoot::admit(root.path(), false).unwrap();
        assert!(matches!(
            reclaim_if_identity(
                &ctx(&daemon, false),
                &reclaimer(),
                &pinned,
                Path::new("agent"),
                "a1",
                (0, 0),
                ReclaimScope::All,
            )
            .await,
            Err(ReclaimError::NotOwned)
        ));
        reclaim_if_identity(
            &ctx(&daemon, true),
            &reclaimer(),
            &pinned,
            Path::new("agent"),
            "a1",
            (0, 0),
            ReclaimScope::All,
        )
        .await
        .unwrap();

        // A different directory at the name than the caller pinned is refused
        // before any image or container is created.
        std::fs::create_dir_all(root.path().join("agent")).unwrap();
        let error = reclaim_if_identity(
            &ctx(&daemon, true),
            &reclaimer(),
            &pinned,
            Path::new("agent"),
            "a1",
            (0, 0),
            ReclaimScope::All,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("identity changed"), "{error}");
        assert!(daemon.requests().await.is_empty());
    }
}
