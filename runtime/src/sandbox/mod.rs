//! Landlock boundary between agent-run code and the runtime's private state.
//!
//! Agents run as the runtime's own UID, so file modes and `/proc` checks do
//! not separate them from the runtime. Every child the runtime starts enters a
//! Landlock domain instead. Most enter it in `pre_exec`; git enters it in the
//! [`exec_helper`], which the runtime starts without a fork of itself:
//!
//! - The protected set is `<repos>/runtime` (per-agent MCP configs, proxy
//!   tokens, spawn snapshots), `<repos>/opencode-auth`, `<repos>/session-exports`
//!   and `<workdir>/.unc` (the durable signal outbox). Other mount paths that
//!   reach the same directories (a bind-mount source such as
//!   `/mnt/unc-store/home`) are protected too.
//! - `/` gets `READ_DIR`. Every entry of every ancestor of a protected path
//!   that is not itself protected or an ancestor gets all rights: directories
//!   the full mask, other files the file mask. Children therefore cannot
//!   create, remove or rename entries directly in those ancestors (`/`,
//!   `/home`, `$HOME`, the repos dir, the workdir), and images create the
//!   toolchain directories under `$HOME` before the runtime starts.
//! - The agent policy adds its own `<repos>/runtime/<id>` read-only and its
//!   `playwright-cache` read-write. The runtime-tool policy (git, model
//!   discovery, usage probe, auth helpers) adds nothing, so a git hook or an
//!   fsmonitor planted by an agent runs without access to the protected set.
//! - Every domain scopes ptrace, so a child cannot read `/proc/<pid>/environ`
//!   or memory of a process outside its domain. At ABI 6 and later signals are
//!   scoped the same way.
//!
//! The boundary needs Landlock ABI 3, the first one that can deny
//! `truncate(2)`. Older kernels and other systems run every child without a
//! domain, and [`install`] logs that once.
//!
//! Limits: unix-socket `connect` is not restricted (Docker sockets stay
//! reachable), `/tmp` and cmdlines are shared, and `no_new_privs` disables
//! setuid binaries inside a domain.

pub mod exec_helper;
#[cfg(target_os = "linux")]
mod sys;

use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::io;
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
use std::os::fd::OwnedFd;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

/// The first Landlock ABI that can deny `truncate(2)` on protected files.
pub const MIN_ABI: u32 = 3;

/// Directory names under the repos dir that only the runtime may touch.
pub const PROTECTED_REPOS_CHILDREN: [&str; 3] = ["runtime", "opencode-auth", "session-exports"];

/// Directory under the workdir that holds the signal outbox.
pub const PROTECTED_WORKDIR_CHILD: &str = ".unc";

/// One Landlock path rule.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Rule {
    pub path: PathBuf,
    pub kind: RuleKind,
}

/// The rights a [`Rule`] grants. The file mask replaces the directory mask on
/// non-directories when the ruleset is built.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum RuleKind {
    /// `READ_DIR` only.
    ListOnly,
    /// Read, list and execute.
    ReadOnly,
    /// Every handled right.
    Full,
}

/// The paths a policy is built from. Separate from [`Sandbox`] so tests can
/// build rules for a temporary tree.
#[derive(Debug, Clone)]
pub struct Layout {
    repos_dir: PathBuf,
    protected: Vec<PathBuf>,
}

impl Layout {
    /// Create the repos dir, the workdir and missing protected directories
    /// (mode 0700), then resolve every protected path, including other mount
    /// paths onto the same directories.
    pub fn prepare(repos_dir: &Path, workdir: &Path) -> io::Result<Self> {
        std::fs::create_dir_all(repos_dir)?;
        std::fs::create_dir_all(workdir)?;
        let repos_dir = std::fs::canonicalize(repos_dir)?;
        let workdir = std::fs::canonicalize(workdir)?;
        let mut wanted: Vec<PathBuf> = PROTECTED_REPOS_CHILDREN
            .iter()
            .map(|name| repos_dir.join(name))
            .collect();
        wanted.push(workdir.join(PROTECTED_WORKDIR_CHILD));
        let mut protected = Vec::new();
        for path in wanted {
            if std::fs::symlink_metadata(&path).is_err() {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&path)?;
            }
            protected.push(std::fs::canonicalize(&path)?);
        }
        let aliases = mount_aliases(&protected);
        protected.extend(aliases);
        Ok(Self::from_protected(repos_dir, protected))
    }

    /// A layout from already-canonical paths. Nested protected paths collapse
    /// into their outermost ancestor.
    pub fn from_protected(repos_dir: PathBuf, protected: Vec<PathBuf>) -> Self {
        let mut sorted: Vec<PathBuf> = protected
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        sorted.retain(|path| path.parent().is_some());
        let mut outermost: Vec<PathBuf> = Vec::new();
        for path in sorted {
            if !outermost.iter().any(|kept| path.starts_with(kept)) {
                outermost.push(path);
            }
        }
        Self {
            repos_dir,
            protected: outermost,
        }
    }

    pub fn protected(&self) -> &[PathBuf] {
        &self.protected
    }

    pub fn repos_dir(&self) -> &Path {
        &self.repos_dir
    }

    /// The private runtime directory of `agent_id`.
    pub fn agent_runtime_dir(&self, agent_id: &str) -> io::Result<PathBuf> {
        let mut components = Path::new(agent_id).components();
        match (components.next(), components.next()) {
            (Some(Component::Normal(_)), None) => Ok(self.repos_dir.join("runtime").join(agent_id)),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "agent id is not a single path component",
            )),
        }
    }

    /// Every proper ancestor of a protected path, `/` included.
    pub fn ancestors(&self) -> BTreeSet<PathBuf> {
        self.protected
            .iter()
            .flat_map(|path| path.ancestors().skip(1).map(Path::to_path_buf))
            .collect()
    }

    /// Rules shared by every policy: `/` listable, and every entry beside the
    /// path from `/` to a protected directory fully accessible.
    pub fn base_rules(&self) -> io::Result<Vec<Rule>> {
        let ancestors = self.ancestors();
        let protected: BTreeSet<&Path> = self.protected.iter().map(PathBuf::as_path).collect();
        let mut rules = vec![Rule {
            path: PathBuf::from("/"),
            kind: RuleKind::ListOnly,
        }];
        for ancestor in &ancestors {
            let entries = match std::fs::read_dir(ancestor) {
                Ok(entries) => entries,
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => continue,
                Err(error) => return Err(error),
            };
            for entry in entries {
                let entry = entry?;
                let path = entry.path();
                if protected.contains(path.as_path()) || ancestors.contains(&path) {
                    continue;
                }
                match entry.file_type() {
                    Ok(kind) if kind.is_symlink() => continue,
                    Ok(_) => {}
                    Err(_) => continue,
                }
                rules.push(Rule {
                    path,
                    kind: RuleKind::Full,
                });
            }
        }
        Ok(rules)
    }

    /// The agent policy: base rules, its own runtime directory read-only and
    /// its Playwright cache read-write.
    pub fn agent_rules(&self, agent_id: &str) -> io::Result<Vec<Rule>> {
        let own = self.agent_runtime_dir(agent_id)?;
        let mut rules = self.base_rules()?;
        rules.push(Rule {
            path: own.join("playwright-cache"),
            kind: RuleKind::Full,
        });
        rules.push(Rule {
            path: own,
            kind: RuleKind::ReadOnly,
        });
        Ok(rules)
    }

    /// The mtime of every ancestor directory. A changed key means an entry
    /// was created, removed or renamed beside a protected path.
    fn ancestor_key(&self) -> Vec<(PathBuf, Option<std::time::SystemTime>)> {
        self.ancestors()
            .into_iter()
            .map(|path| {
                let mtime = std::fs::metadata(&path)
                    .and_then(|meta| meta.modified())
                    .ok();
                (path, mtime)
            })
            .collect()
    }
}

/// How a child is confined.
#[derive(Clone, Default)]
pub enum Restriction {
    /// No domain: the sandbox is not installed or the kernel lacks Landlock.
    #[default]
    None,
    /// Enter this ruleset before `exec`.
    Ruleset(Arc<OwnedFd>),
    /// Building the ruleset failed. The child refuses to start.
    Failed,
}

impl std::fmt::Debug for Restriction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::None => f.write_str("Restriction::None"),
            Self::Ruleset(_) => f.write_str("Restriction::Ruleset"),
            Self::Failed => f.write_str("Restriction::Failed"),
        }
    }
}

type PreExecHook = Box<dyn FnMut() -> io::Result<()> + Send + Sync + 'static>;

impl Restriction {
    pub fn is_enforced(&self) -> bool {
        !matches!(self, Self::None)
    }

    /// The `pre_exec` closure that enters the domain, or `None` when the
    /// child runs unconfined. It only makes syscalls, which is all a forked
    /// child of a multithreaded process may do.
    pub fn hook(&self) -> Option<PreExecHook> {
        match self {
            // Even unconfined children get the docker group fence and
            // `no_new_privs`. Off Linux there is nothing to do.
            Self::None => {
                #[cfg(target_os = "linux")]
                {
                    Some(Box::new(
                        crate::process_hardening::apply_docker_fence_in_child,
                    ))
                }
                #[cfg(not(target_os = "linux"))]
                {
                    None
                }
            }
            Self::Failed => Some(Box::new(|| Err(io::Error::from_raw_os_error(libc::EACCES)))),
            Self::Ruleset(fd) => {
                let fd = Arc::clone(fd);
                Some(Box::new(move || {
                    #[cfg(target_os = "linux")]
                    {
                        // The fence runs first: `setgroups` needs the capability
                        // the Landlock step is about to drop with everything
                        // else, and `restrict_self` re-sets `no_new_privs`.
                        crate::process_hardening::apply_docker_fence_in_child()?;
                        sys::restrict_self(fd.as_raw_fd())
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        let _ = &fd;
                        Err(io::Error::from_raw_os_error(libc::ENOSYS))
                    }
                }))
            }
        }
    }

    pub fn apply_std<'a>(
        &self,
        cmd: &'a mut std::process::Command,
    ) -> &'a mut std::process::Command {
        if let Some(hook) = self.hook() {
            use std::os::unix::process::CommandExt;
            // SAFETY: the hook makes only async-signal-safe syscalls.
            unsafe {
                cmd.pre_exec(hook);
            }
        }
        cmd
    }

    pub fn apply_tokio<'a>(
        &self,
        cmd: &'a mut tokio::process::Command,
    ) -> &'a mut tokio::process::Command {
        if let Some(hook) = self.hook() {
            // SAFETY: the hook makes only async-signal-safe syscalls.
            unsafe {
                cmd.pre_exec(hook);
            }
        }
        cmd
    }
}

/// Runtime-wide sandbox state.
pub struct Sandbox {
    layout: Layout,
    abi: Option<u32>,
    tool_cache: Mutex<Option<ToolCache>>,
}

struct ToolCache {
    key: Vec<(PathBuf, Option<std::time::SystemTime>)>,
    ruleset: Arc<OwnedFd>,
}

impl Sandbox {
    /// A sandbox over `layout`, enforced when the kernel reports at least
    /// [`MIN_ABI`].
    pub fn new(layout: Layout) -> Self {
        let abi = kernel_abi().filter(|abi| *abi >= MIN_ABI);
        Self {
            layout,
            abi,
            tool_cache: Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub(crate) fn unenforced(layout: Layout) -> Self {
        Self {
            layout,
            abi: None,
            tool_cache: Mutex::new(None),
        }
    }

    pub fn layout(&self) -> &Layout {
        &self.layout
    }

    /// The enforced ABI, or `None` when children run unconfined.
    pub fn abi(&self) -> Option<u32> {
        self.abi
    }

    /// The domain for agent `agent_id` and everything it starts: the agent
    /// CLI, its HTTP server, its dev server and its Playwright dashboard.
    pub fn agent(&self, agent_id: &str) -> Restriction {
        let Some(abi) = self.abi else {
            return Restriction::None;
        };
        match self
            .layout
            .agent_rules(agent_id)
            .and_then(|rules| build_ruleset(abi, &rules))
        {
            Ok(fd) => Restriction::Ruleset(Arc::new(fd)),
            Err(error) => {
                tracing::error!(agent = agent_id, %error, "sandbox: agent ruleset failed");
                Restriction::Failed
            }
        }
    }

    /// The domain for runtime-launched tools. Cached until an entry beside a
    /// protected path changes.
    pub fn tool(&self) -> Restriction {
        let Some(abi) = self.abi else {
            return Restriction::None;
        };
        let key = self.layout.ancestor_key();
        let mut cache = self
            .tool_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cached) = cache.as_ref() {
            if cached.key == key {
                return Restriction::Ruleset(Arc::clone(&cached.ruleset));
            }
        }
        match self
            .layout
            .base_rules()
            .and_then(|rules| build_ruleset(abi, &rules))
        {
            Ok(fd) => {
                let ruleset = Arc::new(fd);
                *cache = Some(ToolCache {
                    key,
                    ruleset: Arc::clone(&ruleset),
                });
                Restriction::Ruleset(ruleset)
            }
            Err(error) => {
                tracing::error!(%error, "sandbox: tool ruleset failed");
                Restriction::Failed
            }
        }
    }

    /// The tool domain plus read-write access to `private`, a directory
    /// inside the protected set that one helper owns.
    pub fn tool_with_private(&self, private: &Path) -> Restriction {
        let Some(abi) = self.abi else {
            return Restriction::None;
        };
        let rules = self.layout.base_rules().map(|mut rules| {
            rules.push(Rule {
                path: private.to_path_buf(),
                kind: RuleKind::Full,
            });
            rules
        });
        match rules.and_then(|rules| build_ruleset(abi, &rules)) {
            Ok(fd) => Restriction::Ruleset(Arc::new(fd)),
            Err(error) => {
                tracing::error!(%error, "sandbox: helper ruleset failed");
                Restriction::Failed
            }
        }
    }
}

static INSTALLED: RwLock<Option<Arc<Sandbox>>> = RwLock::new(None);

/// Install the process-wide sandbox for `repos_dir` and `workdir`. Logs once
/// when the kernel cannot enforce it.
pub fn install(repos_dir: &Path, workdir: &Path) -> io::Result<Arc<Sandbox>> {
    let sandbox = Arc::new(Sandbox::new(Layout::prepare(repos_dir, workdir)?));
    match sandbox.abi() {
        Some(abi) => tracing::info!(
            abi,
            protected = ?sandbox.layout().protected(),
            "sandbox: Landlock enforced for agents and runtime tools"
        ),
        None => tracing::warn!(
            kernel_abi = ?kernel_abi(),
            min_abi = MIN_ABI,
            "sandbox: Landlock unavailable, agents run unsandboxed with the runtime's \
             file access and can read its private state"
        ),
    }
    set(Some(Arc::clone(&sandbox)));
    Ok(sandbox)
}

/// Replace the process-wide sandbox. Tests use this to install a layout over a
/// temporary tree.
pub fn set(sandbox: Option<Arc<Sandbox>>) {
    *INSTALLED
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = sandbox;
}

pub fn current() -> Option<Arc<Sandbox>> {
    INSTALLED
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// The installed agent domain for `agent_id`.
pub fn agent(agent_id: &str) -> Restriction {
    current()
        .map(|sandbox| sandbox.agent(agent_id))
        .unwrap_or_default()
}

/// The installed runtime-tool domain.
pub fn tool() -> Restriction {
    current().map(|sandbox| sandbox.tool()).unwrap_or_default()
}

/// The installed runtime-tool domain plus `private`.
pub fn tool_with_private(private: &Path) -> Restriction {
    current()
        .map(|sandbox| sandbox.tool_with_private(private))
        .unwrap_or_default()
}

/// `program` under the runtime-tool domain.
pub fn tool_command(program: impl AsRef<OsStr>) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    tool().apply_std(&mut cmd);
    cmd
}

/// `program` under the runtime-tool domain, for tokio.
pub fn tokio_tool_command(program: impl AsRef<OsStr>) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    tool().apply_tokio(&mut cmd);
    cmd
}

/// `git` under the runtime-tool domain. Every runtime-launched git goes
/// through here: hooks, fsmonitor and filters in an agent-writable repo run
/// as part of that git. With an [`exec_helper::helper`] set, git starts
/// through the helper with no `pre_exec`, so the spawn does not fork the
/// runtime. [`crate::safe_remove::PassPinnedRoots`] still adds a `pre_exec`
/// when the command names a pinned descriptor.
pub fn git_command() -> std::process::Command {
    git_command_with(
        exec_helper::helper().as_deref(),
        current().as_deref(),
        crate::process_hardening::docker_fence_plan(),
    )
}

/// Git touching an agent working tree, including creation from a bare clone.
pub(crate) fn git_worktree_command(worktree: &Path) -> std::process::Command {
    let mut cmd = git_command();
    if let Some(sandbox) = current() {
        let root = sandbox.layout().repos_dir();
        let in_worktrees = |path: &Path| path.starts_with(root.join("worktrees"));
        // A checkout may not exist yet, or its parent may be addressed via
        // a pinned descriptor. Resolve that prefix without inventing a root.
        let mut ancestors = worktree.ancestors();
        let inside = in_worktrees(worktree)
            || (worktree.starts_with("/proc/self/fd")
                && ancestors.any(|p| p.canonicalize().is_ok_and(|real| in_worktrees(&real))));
        if inside {
            cmd.env(crate::agent_env::MISE_TRUSTED_CONFIG_PATHS, root);
        }
    }
    cmd
}

/// [`git_command`] for tokio.
pub fn tokio_git_command() -> tokio::process::Command {
    tokio::process::Command::from(git_command())
}

/// [`git_command`] over explicit inputs. Without a helper, git gets the
/// tool domain's `pre_exec` hook. A fence that refuses every spawn keeps
/// the failing hook, so spawn errors with EACCES as it does without a helper.
pub fn git_command_with(
    helper: Option<&Path>,
    sandbox: Option<&Sandbox>,
    fence: crate::process_hardening::FencePlan,
) -> std::process::Command {
    let mut cmd = match helper {
        None => {
            let mut cmd = std::process::Command::new("git");
            sandbox
                .map(Sandbox::tool)
                .unwrap_or_default()
                .apply_std(&mut cmd);
            cmd
        }
        Some(helper) => match exec_helper::spec_for(sandbox, fence) {
            Some(spec) => exec_helper::command(helper, &spec, "git"),
            None => {
                let mut cmd = std::process::Command::new("git");
                Restriction::Failed.apply_std(&mut cmd);
                cmd
            }
        },
    };
    // Runtime git runs beside an agent committing in the same worktree. `git
    // status` otherwise holds `index.lock` while it writes back refreshed stat
    // data, and an agent `git add`/`commit` landing then fails with
    // "index.lock: File exists". Mandatory locks are unaffected.
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd
}

/// The kernel's Landlock ABI, or `None` when Landlock is missing or disabled.
pub fn kernel_abi() -> Option<u32> {
    #[cfg(target_os = "linux")]
    {
        sys::abi_version().ok()
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

#[cfg(target_os = "linux")]
fn build_ruleset(abi: u32, rules: &[Rule]) -> io::Result<OwnedFd> {
    use rustix::fs::{FileType, Mode, OFlags};
    let handled = sys::handled_fs(abi);
    let ruleset = sys::create_ruleset(handled, sys::handled_scopes(abi))?;
    for rule in rules {
        let fd = match rustix::fs::open(
            &rule.path,
            OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            // Entries come and go between listing and opening.
            Err(rustix::io::Errno::NOENT | rustix::io::Errno::ACCESS) => continue,
            Err(error) => return Err(error.into()),
        };
        let file_type = FileType::from_raw_mode(rustix::fs::fstat(&fd)?.st_mode);
        if file_type == FileType::Symlink {
            continue;
        }
        let wanted = match rule.kind {
            RuleKind::ListOnly => sys::ACCESS_READ_DIR,
            RuleKind::ReadOnly => sys::READ_ONLY_ACCESS,
            RuleKind::Full => handled,
        };
        let allowed = if file_type == FileType::Directory {
            wanted & handled
        } else {
            wanted & handled & sys::FILE_ACCESS
        };
        if allowed == 0 {
            continue;
        }
        sys::add_path_rule(&ruleset, allowed, &fd)?;
    }
    Ok(ruleset)
}

#[cfg(not(target_os = "linux"))]
fn build_ruleset(_abi: u32, _rules: &[Rule]) -> io::Result<OwnedFd> {
    Err(io::Error::from_raw_os_error(libc::ENOSYS))
}

/// One `/proc/self/mountinfo` line.
#[derive(Debug, Clone, PartialEq, Eq)]
struct MountEntry {
    device: String,
    root: PathBuf,
    mount_point: PathBuf,
}

fn unescape_mountinfo(field: &str) -> PathBuf {
    use std::os::unix::ffi::OsStringExt;
    let bytes = field.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\\' && index + 4 <= bytes.len() {
            let octal = &bytes[index + 1..index + 4];
            if octal.iter().all(|digit| (b'0'..=b'7').contains(digit)) {
                let value = octal
                    .iter()
                    .fold(0u32, |acc, digit| acc * 8 + u32::from(digit - b'0'));
                if let Ok(value) = u8::try_from(value) {
                    out.push(value);
                    index += 4;
                    continue;
                }
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    PathBuf::from(std::ffi::OsString::from_vec(out))
}

fn parse_mountinfo(text: &str) -> Vec<MountEntry> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.split(' ');
            let _id = fields.next()?;
            let _parent = fields.next()?;
            let device = fields.next()?.to_string();
            let root = unescape_mountinfo(fields.next()?);
            let mount_point = unescape_mountinfo(fields.next()?);
            Some(MountEntry {
                device,
                root,
                mount_point,
            })
        })
        .collect()
}

/// Other mount paths that reach the same directories as `protected`. A bind
/// mount of `/mnt/store/home` onto `/home` leaves the source mount reachable,
/// and Landlock rules follow the path walked, so the source path has to be
/// protected as well.
fn mount_aliases(protected: &[PathBuf]) -> Vec<PathBuf> {
    let Ok(text) = std::fs::read_to_string("/proc/self/mountinfo") else {
        return Vec::new();
    };
    aliases_in(&parse_mountinfo(&text), protected)
        .into_iter()
        .filter(|alias| std::fs::symlink_metadata(alias).is_ok())
        .collect()
}

fn aliases_in(mounts: &[MountEntry], protected: &[PathBuf]) -> Vec<PathBuf> {
    let mut aliases = BTreeSet::new();
    for path in protected {
        // The mount a path resolves through is the last listed one whose
        // mount point is its longest prefix: later mounts stack on earlier.
        let Some(owner) = mounts
            .iter()
            .rev()
            .filter(|mount| path.starts_with(&mount.mount_point))
            .max_by_key(|mount| mount.mount_point.components().count())
        else {
            continue;
        };
        let Ok(inside) = path.strip_prefix(&owner.mount_point) else {
            continue;
        };
        let fs_path = owner.root.join(inside);
        for mount in mounts {
            if mount.device != owner.device || mount.mount_point == owner.mount_point {
                continue;
            }
            let Ok(rest) = fs_path.strip_prefix(&mount.root) else {
                continue;
            };
            let alias = mount.mount_point.join(rest);
            if &alias != path {
                aliases.insert(alias);
            }
        }
    }
    aliases.into_iter().collect()
}

#[cfg(test)]
mod tests;
