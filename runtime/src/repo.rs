//! Bare-clone management for git repositories.
//!
//! Repository stores use an opaque physical bucket bound to a verified forge
//! owner. Transport uses the exact verified URL, not the bucket's spelling.

mod endpoint;
mod ssh_host_pins;
mod store;

pub use ssh_host_pins::SshHostPins;

pub use endpoint::{effective_git_endpoint, RepoBinding, RepoOwner};

/// Identity of a KEEP entry; it does not authorize network access or writes.
pub(crate) fn prune_endpoint_key(url: &str) -> std::io::Result<String> {
    endpoint::endpoint_key(&effective_git_endpoint(url)?)
}

pub(crate) use store::assigned_tip;
pub use store::{RepoLayout, RepoStore, ResolvedRepo, StoreOwnerMarker};

use crate::safe_remove::{PassPinnedRoots, PinnedRoot};
use crate::timing::{DeadlineCommand, LOCAL_GIT_TIMEOUT};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use crate::git_transport;
use crate::types::{TaskRefSource, WorktreeCliError};

/// Repository network operation visible to every spawn sharing its URL lock.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpawnProgressPhase {
    Cloning,
    Fetching,
    Launching,
}

#[derive(Clone, Debug, Default)]
pub struct RepoProgress {
    pub epoch: u64,
    pub active: bool,
    pub op: Option<SpawnProgressPhase>,
    pub percent: Option<u8>,
}

#[derive(Clone)]
pub struct Preparation {
    pub control: git_transport::OperationControl,
    pub progress: tokio::sync::watch::Sender<RepoProgress>,
}

struct ProgressGuard(tokio::sync::watch::Sender<RepoProgress>);
impl Drop for ProgressGuard {
    fn drop(&mut self) {
        self.0.send_modify(|p| {
            p.active = false;
            p.op = None;
            p.percent = None;
        });
    }
}
impl Preparation {
    fn operation(
        &self,
        op: SpawnProgressPhase,
    ) -> (git_transport::OperationControl, ProgressGuard) {
        let epoch = self.progress.borrow().epoch.wrapping_add(1);
        self.progress.send_replace(RepoProgress {
            epoch,
            active: true,
            op: Some(op),
            percent: None,
        });
        let progress = self.progress.clone();
        let mut control = self.control.clone();
        control.progress = Some(Arc::new(move |percent| {
            progress.send_if_modified(|p| {
                if !p.active || p.epoch != epoch || p.percent.is_some_and(|old| old >= percent) {
                    return false;
                }
                p.percent = Some(percent);
                true
            });
        }));
        (control, ProgressGuard(self.progress.clone()))
    }
}

// ---------------------------------------------------------------------------
// Retry / error classification helpers
// ---------------------------------------------------------------------------

/// Max bytes of captured stderr to fold into an error message. Keeps the
/// ack payload small while preserving the operator-relevant tail.
const STDERR_TAIL_BYTES: usize = 500;

/// Default clone policy for callers without the asynchronous spawn deadline.
const CLONE_ATTEMPTS: git_transport::RetryPolicy = git_transport::RetryPolicy {
    attempts: 1,
    backoffs: &[],
};

/// Classify a captured stderr blob as a transient network/TLS failure worth
/// retrying. Auth/permission failures are explicitly excluded — they require
/// user action.
pub(crate) fn classify_transient(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();

    // Explicit non-retry: auth / permission / not-found.
    let non_retry_markers = [
        "authentication failed",
        "permission denied",
        "could not read username",
        "fatal: repository",
        "fatal: not a git repository",
    ];
    if non_retry_markers.iter().any(|m| lower.contains(m)) {
        return false;
    }

    if let Some(status) = crate::types::error::git_http_status(&lower) {
        if matches!(status, 408 | 429 | 500..=599) {
            return true;
        }
        if (400..500).contains(&status) {
            return false;
        }
    }
    if ["401", "403"].iter().any(|marker| lower.contains(marker)) {
        return false;
    }
    let transient_markers = [
        "gnutls_handshake",
        "ssl_error",
        "ssl read",
        "ssl_read",
        "connection reset",
        "connection refused",
        "connection timed out",
        "could not resolve host",
        "early eof",
        "rpc failed",
        "operation timed out",
        "the remote end hung up",
        "unable to access",
        "http 5", // HTTP 5xx upstream
        "server hangup",
    ];
    transient_markers.iter().any(|m| lower.contains(m))
}

/// Return the trailing `STDERR_TAIL_BYTES` of a stderr blob (utf8-safe).
fn stderr_tail(stderr: &[u8]) -> String {
    let s = String::from_utf8_lossy(stderr);
    let trimmed = s.trim();
    if trimmed.len() <= STDERR_TAIL_BYTES {
        return trimmed.to_string();
    }
    // Skip to a char boundary close to the desired window.
    let start = trimmed.len() - STDERR_TAIL_BYTES;
    let mut idx = start;
    while idx < trimmed.len() && !trimmed.is_char_boundary(idx) {
        idx += 1;
    }
    format!("…{}", &trimmed[idx..])
}

/// Run a git command capturing stderr. On non-zero exit, returns a
/// `CommandFailed` with `<label>: <status>: <stderr-tail>` so the actual
/// error (TLS handshake, DNS, etc.) reaches the control plane in the
/// `CommandAck` rejection — not just `exit status 128`.
fn run_git_capturing(
    label: &str,
    args: &[&str],
    cwd: Option<&Path>,
) -> Result<(), WorktreeCliError> {
    let (status, stderr) = run_git_capturing_output(label, args, cwd)?;
    if status.success() {
        return Ok(());
    }
    let tail = stderr_tail(&stderr);
    Err(WorktreeCliError::CommandFailed(if tail.is_empty() {
        format!("{label} failed: {status}")
    } else {
        format!("{label} failed: {status}: {tail}")
    }))
}

/// Variant that returns raw stderr.
fn run_git_capturing_output(
    label: &str,
    args: &[&str],
    cwd: Option<&Path>,
) -> Result<(std::process::ExitStatus, Vec<u8>), WorktreeCliError> {
    let mut cmd = cwd.map_or_else(
        crate::sandbox::git_command,
        crate::sandbox::git_worktree_command,
    );
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    if let Some(dir) = cwd {
        cmd.arg("-C").arg(dir);
    }
    cmd.args(args);
    let out = cmd
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT)
        .map_err(|e| {
            WorktreeCliError::CommandFailed(format!("{label}: failed to spawn git: {e}"))
        })?;
    Ok((out.status, out.stderr))
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/// Normalise a repo URL into a filesystem-safe folder name.
///
/// `https://github.com/owner/repo.git` → `github.com-owner-repo`
///
/// This is a cache key, not repository identity: flattening `/` to `-` maps
/// distinct repositories (`org/a-b/c`, `org/a/b-c`) to one name.
pub fn normalize_repo_name(url: &str) -> String {
    repo_identity(url).replace('/', "-")
}

/// The linked-checkout reconcile's repository comparison key: `url` without
/// scheme, userinfo, trailing `.git` and trailing `/`, and without the `/`
/// flattening of [`normalize_repo_name`]. Not a provider-aware identity (it
/// keeps GitHub path case); use it only where linked checkouts are compared.
pub fn repo_identity(url: &str) -> String {
    let mut s = url.to_string();

    // Strip scheme.
    if let Some(idx) = s.find("://") {
        s = s[idx + 3..].to_string();
    }

    // Strip userinfo (e.g. `x-access-token:tok@`).
    if let Some(idx) = s.find('@') {
        s = s[idx + 1..].to_string();
    }

    // Strip trailing `.git`.
    if s.ends_with(".git") {
        s.truncate(s.len() - 4);
    }

    // Strip trailing `/`.
    while s.ends_with('/') {
        s.truncate(s.len() - 1);
    }

    s
}

// ---------------------------------------------------------------------------
// Clone / fetch / push
// ---------------------------------------------------------------------------

/// Read a config value from `repo_path`, or `None` when it is unset or git
/// cannot be run.
fn git_config_get(repo_path: &Path, key: &str) -> Option<String> {
    let out = crate::sandbox::git_worktree_command(repo_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .arg("-C")
        .arg(repo_path)
        .args(["config", "--get", key])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT)
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Write `key` only when it does not already hold `value`.
///
/// Every linked worktree shares the bare clone's `config`, so each write takes
/// `<bare>/config.lock` — an `O_EXCL` create that git fails outright, with no
/// retry, when another process holds it. Reading first keeps the steady state
/// write-free: once one agent has normalised the repo, later spawns touch
/// nothing and cannot lose the lock race.
pub(crate) fn set_git_config_if_changed(
    label: &str,
    repo_path: &Path,
    key: &str,
    value: &str,
) -> Result<(), WorktreeCliError> {
    if git_config_get(repo_path, key).as_deref() == Some(value) {
        return Ok(());
    }
    run_git_capturing(label, &["config", key, value], Some(repo_path))
}

/// Read a config value from a specific config file, or `None` when the file
/// has no such key (or does not exist).
///
/// Scoped on purpose: `git config --get` run inside the bare clone also reads
/// `config.worktree`, so it cannot tell "already moved" from "still shared",
/// which is exactly the question [`relocate_core_bare`] asks.
fn git_config_file_get(config_path: &Path, key: &str) -> Option<String> {
    let out = crate::sandbox::git_command()
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(["config", "--file"])
        .arg(config_path)
        .args(["--get", key])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT)
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Move `core.bare` out of the shared config and into the main worktree's
/// `config.worktree`.
///
/// `extensions.worktreeConfig` turns `core.bare` into a per-worktree key. Left
/// in the config every linked worktree inherits, `core.bare=true` makes each
/// agent worktree look bare: `git status`, `git diff` and `git ls-files` all
/// die with "fatal: this operation must be run in a work tree", change
/// monitoring goes silent, and the agent cannot run git in its own workspace.
/// Moving the key is git's documented requirement for enabling the extension.
///
/// The per-worktree copy is written before the shared key is dropped, so an
/// interrupted move never leaves the clone without a bare marker.
fn relocate_core_bare(bare_path: &Path) -> Result<(), WorktreeCliError> {
    let shared = bare_path.join("config");
    let Some(value) = git_config_file_get(&shared, "core.bare") else {
        return Ok(());
    };
    let per_worktree = bare_path.join("config.worktree");
    if git_config_file_get(&per_worktree, "core.bare").as_deref() != Some(value.as_str()) {
        let mut cmd = crate::sandbox::git_command();
        cmd.args(["config", "--file"])
            .arg(&per_worktree)
            .args(["core.bare", &value]);
        let out = cmd
            .pass_pinned_roots()
            .deadline_output(LOCAL_GIT_TIMEOUT)
            .map_err(|e| WorktreeCliError::CommandFailed(format!("git config core.bare: {e}")))?;
        if !out.status.success() {
            return Err(WorktreeCliError::CommandFailed(format!(
                "git config core.bare (config.worktree): {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )));
        }
    }
    // `--unset-all`, not `--unset`: a config that somehow lists `core.bare`
    // twice makes `--unset` fail outright and would leave the clone broken.
    run_git_capturing(
        "git config --unset-all core.bare (normalize)",
        &["config", "--unset-all", "core.bare"],
        Some(bare_path),
    )
}

/// Reset `remote.origin.url` to a credential-free URL and ensure the
/// fetch refspec is the bare-clone form we rely on. Idempotent.
fn normalize_bare_config(bare_path: &Path, repo_url: &str) -> Result<(), WorktreeCliError> {
    let clean = effective_git_endpoint(repo_url)
        .map_err(|_| WorktreeCliError::CommandFailed("invalid Git repository endpoint".into()))?;
    if git_config_get(bare_path, "remote.origin.url").as_deref() != Some(clean.as_str()) {
        run_git_capturing(
            "git remote set-url (normalize)",
            &["remote", "set-url", "origin", &clean],
            Some(bare_path),
        )?;
    }
    set_git_config_if_changed(
        "git config remote.origin.fetch (normalize)",
        bare_path,
        "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/origin/*",
    )?;
    // Per-worktree settings (the agent's git identity) belong in
    // `<bare>/worktrees/<name>/config.worktree`, not in the config every
    // worktree shares. Without this extension `git config --worktree` is
    // rejected and each agent's identity overwrites the previous agent's.
    set_git_config_if_changed(
        "git config extensions.worktreeConfig",
        bare_path,
        "extensions.worktreeConfig",
        "true",
    )?;
    // Shared by every linked worktree, so agents' own git runs pick these up.
    // git fsyncs only packs by default: a VM kill before writeback leaves a
    // renamed ref, loose object or index empty. `refs/heads/*` holds agent
    // commits that no fetch can restore.
    set_git_config_if_changed(
        "git config core.fsync",
        bare_path,
        "core.fsync",
        GIT_FSYNC_COMPONENTS,
    )?;
    // A bare repo writes no reflogs by default. Reflogs for branches created
    // from the bare clone are the source `ref_heal` restores a corrupt branch from.
    set_git_config_if_changed(
        "git config core.logAllRefUpdates",
        bare_path,
        "core.logAllRefUpdates",
        "true",
    )?;
    relocate_core_bare(bare_path)?;
    Ok(())
}

/// Configure a fresh private clone with no child writer that can outlive
/// the process holding its allocation flock.
fn configure_staged_clone(path: &Path, endpoint: &str) -> Result<(), git2::Error> {
    let mut shared = git2::Config::open(&path.join("config"))?;
    let is_bare = shared.get_bool("core.bare")?;
    let mut worktree = git2::Config::open(&path.join("config.worktree"))?;
    worktree.set_bool("core.bare", is_bare)?;
    shared.set_str("remote.origin.url", endpoint)?;
    shared.set_str("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")?;
    shared.set_bool("extensions.worktreeConfig", true)?;
    shared.set_str("core.fsync", GIT_FSYNC_COMPONENTS)?;
    shared.set_bool("core.logAllRefUpdates", true)?;
    shared.remove("core.bare")
}

/// `core.fsync` for runtime bare clones: refs, every object and the index.
pub(crate) const GIT_FSYNC_COMPONENTS: &str = "committed,index";

/// True when `<bare>/worktrees/` contains at least one registered worktree.
fn has_registered_worktrees(bare_path: &Path) -> bool {
    std::fs::read_dir(bare_path.join("worktrees"))
        .map(|mut entries| entries.next().is_some())
        .unwrap_or(false)
}

/// Where the shared bare clone of `repo_url` lives: `<repos_dir>/<normalised>.git`.
///
/// Exposed so a caller can ask the inverse question — "is this working tree a
/// checkout of THAT repo?" — without duplicating the naming rule.
pub fn bare_clone_dir_for(repos_dir: &Path, repo_url: &str) -> PathBuf {
    repos_dir.join(format!("{}.git", normalize_repo_name(repo_url)))
}

/// Ensure a bare clone exists at `<repos_dir>/<normalised>.git`.
///
/// Returns the path to the bare clone directory.
pub fn ensure_bare_clone(
    repos_dir: &Path,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
) -> Result<PathBuf, WorktreeCliError> {
    ensure_bare_clone_with_retry(repos_dir, repo_url, git_token, auth_scheme, CLONE_ATTEMPTS)
}

pub fn ensure_bare_clone_with_retry(
    repos_dir: &Path,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    policy: git_transport::RetryPolicy,
) -> Result<PathBuf, WorktreeCliError> {
    ensure_bare_clone_at(repos_dir, None, repo_url, git_token, auth_scheme, policy)
}

fn ensure_bare_clone_at(
    repos_dir: &Path,
    pinned: Option<&crate::safe_remove::PinnedRoot>,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    policy: git_transport::RetryPolicy,
) -> Result<PathBuf, WorktreeCliError> {
    std::fs::create_dir_all(repos_dir)
        .map_err(|e| WorktreeCliError::CommandFailed(format!("create repos dir: {e}")))?;
    let repos_dir = if pinned.is_some() {
        repos_dir.to_owned()
    } else {
        repos_dir.canonicalize().map_err(|e| {
            WorktreeCliError::CommandFailed(format!(
                "resolve repos dir {}: {e}",
                repos_dir.display()
            ))
        })?
    };
    let name = format!("{}.git", normalize_repo_name(repo_url));
    let bare_path = repos_dir.join(&name);

    // A valid bare clone has a HEAD file. If the directory exists but
    // isn't a valid repo (e.g. leftover from a previous failed clone),
    // remove it and re-clone.
    if std::fs::symlink_metadata(&bare_path).is_ok() {
        if std::fs::symlink_metadata(&bare_path)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(WorktreeCliError::CommandFailed(format!(
                "bare clone destination {} is a symlink; refusing to clone",
                bare_path.display()
            )));
        }
        if bare_path.join("HEAD").exists() {
            // Normalise persisted config so a pre-existing bare clone
            // (e.g. one manually cloned with credentials in its URL) holds
            // the credential-free URL and fetch refspec this module expects.
            normalize_bare_config(&bare_path, repo_url)?;
            // A VM kill can leave refs empty; a corrupt branch breaks its
            // worktree and push even though fetch never reads it.
            git_transport::ref_heal::heal_corrupt_refs(&bare_path, None);
            return Ok(bare_path);
        }
        // Defence in depth: never wipe a bare clone that still has registered
        // worktrees. Re-cloning discards every local `refs/heads/*` that was
        // never pushed (on a busy runtime that is hundreds of agent branches,
        // i.e. unrecoverable work) and orphans every worktree directory that
        // pointed into `<bare>/worktrees/`. If HEAD is missing while worktrees
        // are registered, the repo was damaged externally — surface that loudly
        // and let an operator look, rather than silently destroying the refs.
        if has_registered_worktrees(&bare_path) {
            return Err(WorktreeCliError::CommandFailed(format!(
                "bare clone {} looks invalid (no HEAD) but still has registered \
                 worktrees — refusing to wipe it; inspect the repo manually",
                bare_path.display()
            )));
        }
        tracing::warn!(path = %bare_path.display(), "removing invalid bare clone directory");
        // `bare_path` is a single normalized child of the runtime-owned repos
        // root. Keep deletion descriptor-relative even though the name is
        // derived locally, since repository URLs originate at the control plane.
        let cleanup = match pinned {
            Some(root) => root.remove_dir_all(Path::new(&name)),
            None => crate::safe_remove::remove_dir_all_beneath(&repos_dir, Path::new(&name)),
        };
        cleanup.map_err(|e| {
            WorktreeCliError::CommandFailed(format!(
                "failed to remove invalid bare clone {}: {e}",
                bare_path.display()
            ))
        })?;
    }

    let credential = git_transport::Credential::from_token(git_token, auth_scheme);
    let endpoint = effective_git_endpoint(repo_url)
        .map_err(|_| WorktreeCliError::CommandFailed("invalid Git repository endpoint".into()))?;
    let clone_result =
        git_transport::clone_bare_controlled(&bare_path, &endpoint, &credential, policy, None)
            .result;
    if let Err(e) = clone_result {
        // Clean up partial directory so next attempt can retry the clone.
        if let Some(name) = bare_path.file_name() {
            let cleanup = match pinned {
                Some(root) => root.remove_dir_all(Path::new(name)),
                None => crate::safe_remove::remove_dir_all_beneath(&repos_dir, Path::new(name)),
            };
            cleanup.map_err(|cleanup| {
                WorktreeCliError::CommandFailed(format!(
                    "{e}; also failed to clean partial clone {}: {cleanup}",
                    bare_path.display()
                ))
            })?;
        }
        return Err(e);
    }

    // A fresh clone needs the same shape as a pre-existing one:
    //
    //   * bare clones default to a `+refs/heads/*:refs/heads/*` fetch refspec,
    //     so `origin/<branch>` refs don't exist and worktree creation cannot
    //     use `origin/<branch>` as a start point;
    //   * the persisted remote URL is the credential-free effective endpoint.
    normalize_bare_config(&bare_path, repo_url)?;

    Ok(bare_path)
}

/// Descriptor-rooted variant used by the runtime command path. All clone I/O
/// and partial-clone cleanup stays attached to the admitted root inode.
pub fn ensure_bare_clone_pinned(
    root: &crate::safe_remove::PinnedRoot,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    policy: git_transport::RetryPolicy,
) -> Result<PathBuf, WorktreeCliError> {
    ensure_bare_clone_at(
        &root.descriptor_path(),
        Some(root),
        repo_url,
        git_token,
        auth_scheme,
        policy,
    )
}

#[cfg(test)]
pub(crate) fn fetch_bare_repo(
    bare_path: &Path,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    policy: git_transport::RetryPolicy,
) -> Result<(), WorktreeCliError> {
    git_transport::fetch(
        bare_path,
        &effective_git_endpoint(repo_url).map_err(|_| {
            WorktreeCliError::CommandFailed("invalid Git repository endpoint".into())
        })?,
        &git_transport::Credential::from_token(git_token, auth_scheme),
        policy,
    )
    .result
}

/// Where and with what a branch push authenticates: the credential-free URL
/// the transport connects to (also the URL a pre-push hook is given) and the
/// in-memory credential. `Debug` redacts the credential.
#[derive(Debug)]
pub struct PushTarget {
    pub url: String,
    credential: git_transport::Credential,
}

/// A Git target authorized by the immutable repository binding.
pub type RepoTransport = PushTarget;

/// A synchronous check executed under the caller's workspace claim and store
/// lock before every task-scoped SSH Git attempt.
pub type VerifyPushStore = Arc<dyn Fn() -> Result<(), WorktreeCliError> + Send + Sync>;

/// One bounded control-plane decision, called under the admitted checkout and store lock.
#[doc(hidden)]
pub type SshPushPermission<'a> =
    dyn Fn(Duration) -> Result<(), WorktreeCliError> + Send + Sync + 'a;

impl PushTarget {
    pub(crate) fn is_pinned_ssh(&self) -> bool {
        self.credential.is_pinned_ssh()
    }

    pub fn from_binding(
        binding: &RepoBinding,
        token: &str,
        auth: Option<crate::types::GitAuthScheme>,
        probe: Option<&crate::types::RepoProbeCredential>,
        ca: Option<&Path>,
    ) -> Result<Self, WorktreeCliError> {
        Ok(Self {
            url: binding.endpoint().to_owned(),
            credential: git_transport::Credential::for_repository(binding, token, auth, probe, ca)?,
        })
    }

    pub fn ssh_verified(
        binding: &RepoBinding,
        key: &str,
        pins: &SshHostPins,
        verify_store: VerifyPushStore,
    ) -> Result<Self, WorktreeCliError> {
        let url = https_to_ssh_url(binding.endpoint())?;
        Self::ssh_pinned_url(&url, key, pins, verify_store)
    }

    /// The non-wire integration harness can supply an ephemeral loopback SSH port.
    #[doc(hidden)]
    pub fn ssh_pinned_url(
        url: &str,
        key: &str,
        pins: &SshHostPins,
        verify_store: VerifyPushStore,
    ) -> Result<Self, WorktreeCliError> {
        Ok(Self {
            url: url.to_owned(),
            credential: git_transport::Credential::ssh_pinned(url, key, pins, verify_store)?,
        })
    }

    pub fn clone_into(
        &self,
        staged: &crate::safe_remove::PinnedRoot,
        policy: git_transport::RetryPolicy,
        preparation: Option<&Preparation>,
    ) -> Result<(), WorktreeCliError> {
        let path = staged.descriptor_path();
        let operation = preparation.map(|p| p.operation(SpawnProgressPhase::Cloning));
        git_transport::clone_bare_controlled(
            &path,
            &self.url,
            &self.credential,
            policy,
            operation.as_ref().map(|(control, _)| control),
        )
        .result?;
        configure_staged_clone(&path, &self.url)
            .map_err(|error| WorktreeCliError::CommandFailed(format!("staged Git config: {error}")))
    }

    pub fn fetch_observed(
        &self,
        bare_path: &Path,
        policy: git_transport::RetryPolicy,
        preparation: &Preparation,
    ) -> Result<(), WorktreeCliError> {
        let (control, _guard) = preparation.operation(SpawnProgressPhase::Fetching);
        git_transport::fetch_controlled(
            bare_path,
            &self.url,
            &self.credential,
            policy,
            Some(&control),
        )
        .result
    }

    pub fn fetch_start_point_observed(
        &self,
        bare_path: &Path,
        sha: &str,
        preparation: &Preparation,
    ) -> Result<String, WorktreeCliError> {
        let (control, _guard) = preparation.operation(SpawnProgressPhase::Fetching);
        git_transport::fetch_start_point_controlled(
            bare_path,
            &self.url,
            &self.credential,
            sha,
            git_transport::SPAWN_NETWORK_RETRY,
            Some(&control),
        )
    }

    pub fn ensure_request_head(
        &self,
        bare: &Path,
        provider: crate::types::GitProviderKind,
        number: u64,
        sha: &str,
        deadline: Option<git_transport::FetchDeadline>,
    ) -> Result<(), WorktreeCliError> {
        git_transport::ensure_request_head(
            bare,
            &self.url,
            &self.credential,
            provider,
            number,
            sha,
            deadline,
        )
    }

    pub fn fetch(
        &self,
        bare_path: &Path,
        branch: Option<&str>,
        deadline: Option<git_transport::FetchDeadline>,
    ) -> Result<Vec<git_transport::FetchWarning>, WorktreeCliError> {
        git_transport::fetch_with_warnings(
            bare_path,
            &self.url,
            &self.credential,
            branch,
            git_transport::NETWORK_RETRY,
            deadline,
        )
        .result
    }
}

impl PushTarget {
    /// Unbound transport fixture. Production callers pass a verified binding.
    #[cfg(test)]
    pub(crate) fn token(
        repo_url: &str,
        git_token: &str,
        auth_scheme: Option<crate::types::GitAuthScheme>,
    ) -> Self {
        Self {
            url: effective_git_endpoint(repo_url).expect("fixture endpoint"),
            credential: git_transport::Credential::from_token(git_token, auth_scheme),
        }
    }
}

/// Push `refs/heads/<branch>` to origin with a lease.
///
/// A best-effort pre-fetch (wildcard refspec + prune) brings tracking refs in
/// sync first for HTTPS/local; SSH requires [`push_branch_with_permission`]
/// and uses only a non-mutating ref advertisement.
/// Unpinned, the lease is the observed branch head. An absent SSH branch must
/// stay absent up to negotiation so a concurrent creation is not overwritten. Pinned,
/// the push sends exactly the commit a pre-push hook checked and leases on the
/// remote value the hook was given. Only that one ref can change on the forge.
/// With `merge_check_base`, the pre-fetch must succeed, the head must merge
/// cleanly into the fetched `origin/<base>`, and only that checked head is
/// sent. Returns the pushed head SHA.
pub fn push_branch(
    bare_path: &Path,
    target: &PushTarget,
    branch: &str,
    pin: Option<git_transport::PushPin>,
    expected_remote_head_sha: Option<&str>,
    already_landed_proof_sha: Option<&str>,
    merge_check_base: Option<&str>,
) -> Result<String, WorktreeCliError> {
    push_branch_with_permission(
        bare_path,
        target,
        branch,
        pin,
        expected_remote_head_sha,
        already_landed_proof_sha,
        merge_check_base,
        None,
    )
}

#[doc(hidden)]
#[allow(clippy::too_many_arguments)]
pub fn push_branch_with_permission(
    bare_path: &Path,
    target: &PushTarget,
    branch: &str,
    pin: Option<git_transport::PushPin>,
    expected_remote_head_sha: Option<&str>,
    already_landed_proof_sha: Option<&str>,
    merge_check_base: Option<&str>,
    permission: Option<&SshPushPermission<'_>>,
) -> Result<String, WorktreeCliError> {
    git_transport::push_branch_with_permission(
        bare_path,
        &target.url,
        &target.credential,
        branch,
        pin,
        expected_remote_head_sha,
        already_landed_proof_sha,
        merge_check_base,
        git_transport::NETWORK_RETRY,
        permission,
    )
    .result
}

/// Fetch origin with the push credential and require the local head of
/// `branch` to merge cleanly into `origin/<base>`. See
/// [`git_transport::check_mergeable`].
pub fn check_mergeable(
    bare_path: &Path,
    target: &PushTarget,
    branch: &str,
    base: &str,
    expected_remote_head_sha: Option<&str>,
) -> Result<(), WorktreeCliError> {
    git_transport::check_mergeable(
        bare_path,
        &target.url,
        &target.credential,
        branch,
        base,
        expected_remote_head_sha,
        git_transport::NETWORK_RETRY,
    )
    .result
}

/// The remote's current `refs/heads/<branch>`, `None` when absent. Lists the
/// remote's refs in-process with the push credential; writes nothing.
pub fn remote_branch_head(
    bare_path: &Path,
    target: &PushTarget,
    branch: &str,
) -> Result<Option<git2::Oid>, WorktreeCliError> {
    git_transport::remote_branch_head(
        bare_path,
        &target.url,
        &target.credential,
        branch,
        git_transport::NETWORK_RETRY,
    )
    .result
}

// ---------------------------------------------------------------------------
// SSH-key push (UI credential override)
// ---------------------------------------------------------------------------
//
// The SSH private key supplied by the user (via the right-sidebar dialog) is
// NEVER written to disk and never leaves this process: libgit2 authenticates
// with it from memory (no ssh-agent, no socket, no ssh config). See
// [`PushTarget::ssh_verified`].
//
// SECURITY: the key must NEVER appear in logs or be persisted. Match the
// existing redaction on `Command::GitPushSsh::to_log`.

/// Convert an `https://HOST/PATH[.git]` URL into the scp-style SSH form
/// `git@HOST:PATH.git`. Returns an error for non-HTTPS URLs or URLs with an
/// explicit port (scp form does not support ports).
pub(crate) fn https_to_ssh_url(repo_url: &str) -> Result<String, WorktreeCliError> {
    let invalid = || {
        WorktreeCliError::CommandFailed("verified Git endpoint has no supported SSH mapping".into())
    };
    if !repo_url
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        return Err(invalid());
    }
    let tokenless = effective_git_endpoint(repo_url).map_err(|_| invalid())?;
    let parsed = url::Url::parse(&tokenless).map_err(|_| invalid())?;
    let host = parsed.host_str().ok_or_else(invalid)?;
    let path = parsed.path().trim_matches('/');
    // The scp form is a provider-relative path, not shell syntax or an
    // ambiguous percent-encoded name. A custom HTTPS port does not name SSH.
    if parsed.port().is_some()
        || host.contains(':')
        || path.split('/').count() < 2
        || !path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'@'))
    {
        return Err(invalid());
    }
    let suffix = if path.ends_with(".git") { "" } else { ".git" };
    Ok(format!("git@{host}:{path}{suffix}"))
}

/// Absolutise `repos_dir`, so a relative `--repos-dir` still yields paths that
/// git commands (which run with `-C <bare_repo>`) and agent processes resolve
/// the same way this process does.
fn absolute_repos_dir(repos_dir: &Path) -> PathBuf {
    if repos_dir.is_relative() {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(repos_dir)
    } else {
        repos_dir.to_path_buf()
    }
}

/// The single directory every agent working tree lives under:
/// `<repos_dir>/worktrees/`.
///
/// All Git checkout producers and removal must use this root.
pub fn worktrees_root(repos_dir: &Path) -> PathBuf {
    absolute_repos_dir(repos_dir).join("worktrees")
}

/// The directory-name form of a repo URL, or `None` when it isn't usable as
/// one.
///
/// [`normalize_repo_name`] is a pure string mangle with no notion of safety;
/// this is the checked form — it must be a single safe component (no
/// separators, not `.` or `..`).
///
/// Use before deriving an on-disk bucket from a repository URL.
pub fn repo_dir_name(repo_url: &str) -> Option<String> {
    let name = normalize_repo_name(repo_url);
    if crate::engine::is_safe_filename(&name) {
        Some(name)
    } else {
        None
    }
}

/// Compute the worktree directory for an agent.
///
/// Layout: `<repos_dir>/worktrees/<normalised>/<agent_id>/`
///
/// Always returns an absolute path so that git commands (which run with
/// `-C <bare_repo>`) don't resolve relative paths from the bare repo.
pub fn worktree_dir_for(repos_dir: &Path, repo_url: &str, agent_id: &str) -> PathBuf {
    worktrees_root(repos_dir)
        .join(normalize_repo_name(repo_url))
        .join(agent_id)
}

/// Compute the cwd of a repo-less agent at `<repos_dir>/agents/<agent_id>/scratch`.
/// The path is absolute and stable across wakes. The agent id is validated by
/// the spawn admission path before this path is created.
pub fn scratch_workspace_dir_for(repos_dir: &Path, agent_id: &str) -> PathBuf {
    crate::agent_paths::agent_dir_for(repos_dir, agent_id).join("scratch")
}

/// Create or reuse an agent's scratch cwd through pinned, no-follow roots.
/// The returned boolean is true when the scratch directory already exists.
pub fn ensure_scratch_workspace(
    repos_dir: &Path,
    agent_id: &str,
) -> std::io::Result<(PathBuf, bool)> {
    crate::agent_paths::validate_project_slug(agent_id)?;
    let repos = crate::safe_remove::PinnedRoot::admit(repos_dir, true)?;
    let agents = repos.child(Path::new("agents"), true)?;
    let agent = agents.child(Path::new(agent_id), true)?;
    let reused = agent.is_directory(Path::new("scratch"))?;
    let scratch = agent.child(Path::new("scratch"), true)?;
    Ok((scratch.path().to_path_buf(), reused))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CanonicalTaskRef {
    pub project_slug: String,
    pub number: u32,
}

fn is_canonical_slug(value: &str) -> bool {
    if value.is_empty() || value.len() > 128 {
        return false;
    }
    let mut segments = value.split('-');
    let Some(first) = segments.next() else {
        return false;
    };
    if first.is_empty()
        || !first.as_bytes()[0].is_ascii_lowercase()
        || !first
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    {
        return false;
    }
    segments.all(|segment| {
        !segment.is_empty()
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    })
}

fn parse_positive_integer(value: &str) -> Option<u32> {
    if value.is_empty()
        || value.starts_with('0')
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    value
        .parse::<u32>()
        .ok()
        .filter(|number| *number <= i32::MAX as u32)
}

fn parse_ref_parts(value: &str) -> Option<Vec<&str>> {
    let parts: Vec<_> = value.strip_prefix("unc://")?.split('/').collect();
    is_canonical_slug(parts.first().copied().unwrap_or_default()).then_some(parts)
}

/// Parse and re-render one canonical task ref.
pub(crate) fn parse_canonical_task_ref(value: &str) -> Option<CanonicalTaskRef> {
    let parts = parse_ref_parts(value)?;
    let [project_slug, "task", number] = parts.as_slice() else {
        return None;
    };
    let number = parse_positive_integer(number)?;
    let parsed = CanonicalTaskRef {
        project_slug: (*project_slug).to_owned(),
        number,
    };
    (format!("unc://{}/task/{}", parsed.project_slug, parsed.number) == value).then_some(parsed)
}

fn parse_artifact_ref(value: &str) -> Option<(String, u32)> {
    let parts = parse_ref_parts(value)?;
    let [project_slug, "artifact", sequence] = parts.as_slice() else {
        return None;
    };
    let sequence = parse_positive_integer(sequence)?;
    (format!("unc://{project_slug}/artifact/{sequence}") == value)
        .then(|| ((*project_slug).to_owned(), sequence))
}

/// Parse an exact canonical wireframe revision ref. Bare refs cannot name a
/// download because their head may advance between JSON and PNG requests.
pub(crate) fn parse_exact_wireframe_ref(value: &str) -> Option<(String, u32, u32)> {
    let parts = parse_ref_parts(value)?;
    let [project_slug, "wireframe", version] = parts.as_slice() else {
        return None;
    };
    let (sequence, revision) = version.split_once('-')?;
    let sequence = parse_positive_integer(sequence)?;
    let revision = parse_positive_integer(revision)?;
    (format!("unc://{project_slug}/wireframe/{sequence}-{revision}") == value)
        .then(|| ((*project_slug).to_owned(), sequence, revision))
}

pub(crate) fn artifact_agent_relative_path(source: &TaskRefSource) -> Result<String, String> {
    let TaskRefSource::Artifact { r#ref, filename } = source;
    let (project_slug, sequence) = parse_artifact_ref(r#ref)
        .ok_or_else(|| format!("invalid exact artifact ref {:?}", r#ref))?;
    if !crate::engine::is_safe_filename(filename) {
        return Err(format!("unsafe artifact filename {filename:?}"));
    }
    Ok(format!("{project_slug}/artifact/{sequence}/{filename}"))
}

/// Runtime-owned record of linked-repo checkouts inside an agent's scratch
/// workspace. Deletion also requires corroboration from git; see
/// `crate::linked_repos`.
pub fn linked_repos_manifest_for(repos_dir: &Path, agent_id: &str) -> PathBuf {
    crate::agent_paths::runtime_dir_for(repos_dir, agent_id).join("linked-repos.json")
}

// ---------------------------------------------------------------------------
// Per-repo mutex map
// ---------------------------------------------------------------------------

/// Serialises clone/fetch/push operations per repo URL.
#[derive(Default)]
pub struct RepoLockMap {
    inner: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    progress: Mutex<HashMap<String, tokio::sync::watch::Sender<RepoProgress>>>,
    spawned: SpawnedBranches,
}

impl RepoLockMap {
    /// Mutex identity matches the shared bare-clone directory, including URL aliases.
    fn key(repo_url: &str) -> String {
        normalize_repo_name(repo_url)
    }

    pub async fn progress(&self, url: &str) -> tokio::sync::watch::Sender<RepoProgress> {
        self.progress
            .lock()
            .await
            .entry(url.to_owned())
            .or_insert_with(|| tokio::sync::watch::channel(RepoProgress::default()).0)
            .clone()
    }

    pub fn new() -> Self {
        Self::default()
    }

    /// Acquire a per-repo lock, then run `f` while holding it.
    pub async fn with_lock<F, T>(&self, repo_url: &str, f: F) -> T
    where
        F: FnOnce() -> T,
    {
        let lock = {
            let mut map = self.inner.lock().await;
            map.entry(Self::key(repo_url))
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _guard = lock.lock().await;
        f()
    }

    /// Acquire the per-repo lock, then run the blocking `f` on the blocking
    /// thread pool while holding the guard.
    ///
    /// The git operations this serialises (`fetch`/`push`) are synchronous and
    /// long — they shell out via `std::process::Command` and even `thread::sleep`
    /// through their retry backoffs. Running them on a tokio worker thread would
    /// block it (starving other agents) and, when awaited inline on the WS
    /// session loop, freeze signal forwarding and the liveness ping. Offloading
    /// to the bounded executor keeps async workers available. The owned repo
    /// guard lives inside the job until it exits, including after caller cancellation.
    ///
    /// A wait for the repo guard at or above [`crate::timing::SLOW_OP`] logs
    /// "repo lock wait slow" with the caller's file:line; the executor reports
    /// its own queueing and run time.
    #[track_caller]
    pub fn with_lock_blocking<'a, F, T>(
        &'a self,
        repo_url: &'a str,
        f: F,
    ) -> impl std::future::Future<Output = T> + 'a
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let bucket = Self::key(repo_url);
        self.run_with_bucket_lock(bucket, f)
    }

    /// The bucket is the resolved on-disk leaf, not a Git URL.
    #[track_caller]
    pub(crate) fn with_bucket_lock_blocking<'a, F, T>(
        &'a self,
        bucket: &str,
        f: F,
    ) -> impl std::future::Future<Output = T> + 'a
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        self.run_with_bucket_lock(bucket.to_owned(), f)
    }

    #[track_caller]
    fn run_with_bucket_lock<F, T>(
        &self,
        bucket: String,
        f: F,
    ) -> impl std::future::Future<Output = T> + '_
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let caller = std::panic::Location::caller();
        async move {
            let lock = {
                let mut map = self.inner.lock().await;
                map.entry(bucket)
                    .or_insert_with(|| Arc::new(Mutex::new(())))
                    .clone()
            };
            let waited = std::time::Instant::now();
            let guard = lock.lock_owned().await;
            let waited = waited.elapsed();
            if waited >= crate::timing::SLOW_OP {
                tracing::warn!(
                    caller = %format_args!("{}:{}", caller.file(), caller.line()),
                    lock_wait_ms = crate::timing::ms(waited),
                    "repo lock wait slow"
                );
            }
            crate::blocking::global_executor()
                .run_at(caller, move || {
                    let _guard = guard;
                    f()
                })
                .await
                .expect("repo git op task panicked")
        }
    }

    /// Acquire the per-repo lock and hand back the guard, for callers that must
    /// hold it across several awaits rather than one closure.
    ///
    /// Worktree creation and identity config write the same `<bare>/config`
    /// that the clone path's `normalize_bare_config` does, so they belong under
    /// one guard; a closure per step would let a second spawn interleave
    /// between them and lose the `config.lock` race.
    pub async fn acquire(&self, repo_url: &str) -> tokio::sync::OwnedMutexGuard<()> {
        self.acquire_normalized(&Self::key(repo_url)).await
    }

    pub(crate) async fn acquire_normalized(
        &self,
        bucket: &str,
    ) -> tokio::sync::OwnedMutexGuard<()> {
        self.try_lock_normalized(bucket).await.lock_owned().await
    }

    /// The per-repo mutex of a normalized repo name, for a blocking job that
    /// takes it with `try_lock_owned` once it runs. Nothing is locked here.
    pub async fn try_lock_normalized(&self, bucket: &str) -> Arc<Mutex<()>> {
        let mut map = self.inner.lock().await;
        map.entry(bucket.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// Branches recent spawns used, per bare clone.
    pub fn spawned(&self) -> &SpawnedBranches {
        &self.spawned
    }

    /// Refreshes never reserve a repo guard while waiting for blocking capacity,
    /// or wait behind a push/checkout. A busy repository serves its cached base.
    pub async fn with_idle_lock_blocking<F, T>(
        &self,
        repo_url: &str,
        deadline: git_transport::FetchDeadline,
        f: F,
    ) -> Result<T, WorktreeCliError>
    where
        F: FnOnce() -> Result<T, WorktreeCliError> + Send + 'static,
        T: Send + 'static,
    {
        self.with_idle_bucket_lock_blocking(&Self::key(repo_url), deadline, f)
            .await
    }

    pub(crate) async fn try_acquire_bucket(
        &self,
        bucket: &str,
    ) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        let lock = {
            let mut map = self.inner.lock().await;
            map.entry(bucket.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        lock.try_lock_owned().ok()
    }

    pub(crate) async fn with_idle_bucket_lock_blocking<F, T>(
        &self,
        bucket: &str,
        deadline: git_transport::FetchDeadline,
        f: F,
    ) -> Result<T, WorktreeCliError>
    where
        F: FnOnce() -> Result<T, WorktreeCliError> + Send + 'static,
        T: Send + 'static,
    {
        let lock = {
            let mut map = self.inner.lock().await;
            map.entry(bucket.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        crate::blocking::global_executor()
            .run(move || {
                deadline.check()?;
                let _guard = lock
                    .try_lock_owned()
                    .map_err(|_| WorktreeCliError::Transport {
                        message: "FetchRepo repository is busy; using cached base".into(),
                        transient: true,
                    })?;
                deadline.check()?;
                f()
            })
            .await
            .map_err(|_| WorktreeCliError::CommandFailed("bounded fetch worker panicked".into()))?
    }

    #[cfg(test)]
    pub async fn hold_for_test(&self, repo_url: &str) -> tokio::sync::OwnedMutexGuard<()> {
        self.acquire(repo_url).await
    }

    /// Attempt the repo mutex directly, without entering the blocking executor.
    #[cfg(test)]
    pub async fn try_acquire_for_test(
        &self,
        repo_url: &str,
    ) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        let lock = {
            let mut map = self.inner.lock().await;
            map.entry(Self::key(repo_url))
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        lock.try_lock_owned().ok()
    }
}

// ---------------------------------------------------------------------------
// Local branch pruning
// ---------------------------------------------------------------------------

/// Wall-clock budget of one `PruneBranches` command. No read-only git child
/// outlives it and no deletion starts after it; a deletion already started
/// runs under its own [`LOCAL_GIT_TIMEOUT`].
pub const PRUNE_BRANCHES_BUDGET: Duration = Duration::from_secs(90);
/// Candidate branches one prune chunk examines.
pub const PRUNE_BRANCHES_CHUNK: usize = 1000;
/// How long a branch stays out of pruning after the last spawn that used it
/// finished its git phase.
pub const PRUNE_SPAWN_QUARANTINE: Duration = Duration::from_secs(60 * 60);
/// Bound on re-reading a chunk's refs after its deletion transaction. With the
/// budget and one full deletion phase it keeps the command's worst case at
/// 130 s, inside the control plane's 150 s acknowledgement timeout.
pub const PRUNE_REREAD_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Default)]
struct SpawnedBranch {
    active: usize,
    last_finished: Option<Instant>,
}

#[derive(Default)]
struct CloneSpawns {
    branches: std::sync::Mutex<HashMap<String, SpawnedBranch>>,
    /// Read half: a spawn registering a branch. Write half: a prune chunk's
    /// deletion phase, from its look at the registry through its final ref read.
    fence: Arc<tokio::sync::RwLock<()>>,
}

/// Destination branches of running and recent spawns, per physical store bucket.
///
/// A spawn registers its branch before it waits for the repo lock and keeps
/// the registration through its git phase. The prune deletion phase reads
/// [`Self::excluded`] under the clone's fence, so a registration either lands
/// before that read or waits until the deletion has finished.
#[derive(Clone, Default)]
pub struct SpawnedBranches {
    clones: Arc<std::sync::Mutex<HashMap<String, Arc<CloneSpawns>>>>,
}

/// One spawn's hold on a branch. Dropping it records the finish time, which
/// starts the branch's [`PRUNE_SPAWN_QUARANTINE`].
pub struct SpawnRegistration {
    spawns: Arc<CloneSpawns>,
    branch: String,
}

impl Drop for SpawnRegistration {
    fn drop(&mut self) {
        let mut branches = self
            .spawns
            .branches
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(entry) = branches.get_mut(&self.branch) {
            entry.active = entry.active.saturating_sub(1);
            entry.last_finished = Some(Instant::now());
        }
    }
}

impl SpawnedBranches {
    fn clone_spawns(&self, clone: &str) -> Arc<CloneSpawns> {
        self.clones
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(clone.to_owned())
            .or_default()
            .clone()
    }

    /// Mark `branch` of `clone` as in use by a spawn until the returned
    /// registration drops. Waits while a prune chunk of the clone is deleting.
    pub async fn register(&self, clone: &str, branch: &str) -> SpawnRegistration {
        let spawns = self.clone_spawns(clone);
        {
            let _fence = spawns.fence.read().await;
            let now = Instant::now();
            let mut branches = spawns
                .branches
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            // Forget names whose quarantine has passed, so the map stays bounded.
            branches.retain(|_, entry| quarantined(entry, now));
            branches.entry(branch.to_owned()).or_default().active += 1;
        }
        SpawnRegistration {
            spawns,
            branch: branch.to_owned(),
        }
    }

    /// Names of `clone` that a spawn holds now, or released less than
    /// [`PRUNE_SPAWN_QUARANTINE`] before `now`.
    pub fn excluded(&self, clone: &str, now: Instant) -> HashSet<String> {
        let spawns = self
            .clones
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(clone)
            .cloned();
        let Some(spawns) = spawns else {
            return HashSet::new();
        };
        let branches = spawns
            .branches
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        branches
            .iter()
            .filter(|(_, entry)| quarantined(entry, now))
            .map(|(name, _)| name.clone())
            .collect()
    }

    /// The clone's fence, whose write half a prune chunk takes for its
    /// deletion phase.
    pub fn fence(&self, clone: &str) -> Arc<tokio::sync::RwLock<()>> {
        self.clone_spawns(clone).fence.clone()
    }
}

fn quarantined(entry: &SpawnedBranch, now: Instant) -> bool {
    entry.active > 0
        || entry.last_finished.is_some_and(|finished| {
            now.saturating_duration_since(finished) < PRUNE_SPAWN_QUARANTINE
        })
}

/// The deadline of one `PruneBranches` command.
#[derive(Clone)]
pub struct PruneBudget {
    deadline: Instant,
    #[cfg(test)]
    forced: Arc<tokio::sync::watch::Sender<bool>>,
    #[cfg(test)]
    before_deletion: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(test)]
    during_proof: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(test)]
    deletion_admitted: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl PruneBudget {
    pub fn new(budget: Duration) -> Self {
        Self {
            deadline: Instant::now() + budget,
            #[cfg(test)]
            forced: Arc::new(tokio::sync::watch::channel(false).0),
            #[cfg(test)]
            before_deletion: None,
            #[cfg(test)]
            during_proof: None,
            #[cfg(test)]
            deletion_admitted: None,
        }
    }

    /// Time left; zero once the deadline has passed.
    pub fn remaining(&self) -> Duration {
        #[cfg(test)]
        if *self.forced.borrow() {
            return Duration::ZERO;
        }
        self.deadline.saturating_duration_since(Instant::now())
    }

    pub fn spent(&self) -> bool {
        self.remaining().is_zero()
    }

    pub(super) fn check(&self) -> std::io::Result<()> {
        self.read_time().map(|_| ())
    }

    pub(super) fn read_time(&self) -> std::io::Result<Duration> {
        let remaining = self.remaining();
        if remaining.is_zero() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "branch prune budget expired",
            ));
        }
        Ok(remaining.min(LOCAL_GIT_TIMEOUT))
    }

    #[cfg(test)]
    pub(crate) fn during_proof(mut self, hook: impl Fn() + Send + Sync + 'static) -> Self {
        self.during_proof = Some(Arc::new(hook));
        self
    }

    fn entering_proof(&self) {
        #[cfg(test)]
        if let Some(hook) = &self.during_proof {
            hook();
        }
    }

    /// Resolves at the deadline.
    pub async fn expired(&self) {
        let deadline = tokio::time::sleep_until(tokio::time::Instant::from_std(self.deadline));
        #[cfg(test)]
        {
            let mut forced = self.forced.subscribe();
            tokio::select! {
                () = deadline => {}
                _ = forced.wait_for(|forced| *forced) => {}
            }
        }
        #[cfg(not(test))]
        deadline.await;
    }

    /// Spend the budget now: [`Self::remaining`] reads zero and
    /// [`Self::expired`] resolves.
    #[cfg(test)]
    pub fn force_expiry(&self) {
        self.forced.send_replace(true);
    }

    /// Run `hook` in the chunk worker as each deletion phase begins: after the
    /// budget check that precedes the phase and before it takes the clone's
    /// fence, so the hook can register a spawn.
    #[cfg(test)]
    pub fn before_deletion(mut self, hook: impl Fn() + Send + Sync + 'static) -> Self {
        self.before_deletion = Some(Arc::new(hook));
        self
    }

    /// Run `hook` in the chunk worker when a deletion is admitted: after the
    /// last budget check passed, with the clone's fence held, right before
    /// `update-ref` starts. A spawn registration from the hook would wait for
    /// the fence forever.
    #[cfg(test)]
    pub fn on_deletion_admitted(mut self, hook: impl Fn() + Send + Sync + 'static) -> Self {
        self.deletion_admitted = Some(Arc::new(hook));
        self
    }

    fn entering_deletion(&self) {
        #[cfg(test)]
        if let Some(hook) = &self.before_deletion {
            hook();
        }
    }

    fn admitting_deletion(&self) {
        #[cfg(test)]
        if let Some(hook) = &self.deletion_admitted {
            hook();
        }
    }
}

/// What one prune chunk did to a clone it was allowed to touch.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PruneChunk {
    pub deleted: u64,
    pub failed: u64,
    /// Deletions that did not happen; the rest of the pass leaves them alone.
    pub failed_names: Vec<String>,
    /// Candidates this chunk examined and kept: not merged, or used by a
    /// recent spawn. The rest of the pass leaves them alone.
    pub kept_names: Vec<String>,
    /// More candidates remain beyond this chunk.
    pub more: bool,
}

/// Why a prune chunk left a clone untouched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PruneSkip {
    /// A safety rule holds for the whole clone.
    Rule(String),
    /// The command's budget ran out before a deletion started.
    Budget,
}

/// One ref of a clone, as `git for-each-ref` reports it. Git permits ref
/// names that are not UTF-8.
struct ListedRef {
    /// `None` when the name is not UTF-8. The prune names refs as UTF-8, so
    /// such a ref is never a candidate.
    name: Option<String>,
    oid: String,
    object_type: String,
    /// The final target of a symbolic ref, decoded lossily: a target that is
    /// not UTF-8 holds no branch the prune could delete. Empty for a direct
    /// ref.
    symref: String,
}

#[derive(Clone, Copy)]
enum PruneGitDeadline<'a> {
    BeforeDeletion(&'a PruneBudget),
    Admitted(Duration),
}

/// A git child of the prune worker, with hooks and replace refs disabled and
/// `bare` named as the git dir, so git never discovers an enclosing repo.
fn prune_git(
    bare: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    deadline: PruneGitDeadline<'_>,
) -> std::io::Result<std::process::Output> {
    use std::io::{Seek, Write};
    use std::process::Stdio;
    let mut git_dir = std::ffi::OsString::from("--git-dir=");
    git_dir.push(bare);
    let mut cmd = crate::sandbox::git_command();
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .arg(git_dir)
        .args(["-c", "core.hooksPath=/dev/null"])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match input {
        // A file, not a pipe: a stalled child cannot block the writer.
        Some(input) => {
            let mut file = tempfile::tempfile()?;
            file.write_all(input)?;
            file.rewind()?;
            cmd.stdin(file);
        }
        None => {
            cmd.stdin(Stdio::null());
        }
    }
    cmd.pass_pinned_roots();
    let timeout = match deadline {
        PruneGitDeadline::BeforeDeletion(budget) => budget.read_time()?,
        PruneGitDeadline::Admitted(timeout) => timeout,
    };
    crate::timing::run_with_deadline(&mut cmd, timeout)
}

/// A read-only child that failed skips the clone, attributed to the budget
/// when that is what ran out.
fn read_failed(budget: &PruneBudget, what: &str, detail: impl std::fmt::Display) -> PruneSkip {
    if budget.spent() {
        PruneSkip::Budget
    } else {
        PruneSkip::Rule(format!("{what}: {detail}"))
    }
}

/// The child's stdout as bytes: ref names in it need not be UTF-8.
fn git_stdout(
    bare: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    deadline: PruneGitDeadline<'_>,
) -> Result<Vec<u8>, String> {
    let out = prune_git(bare, args, input, deadline).map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("{}: {}", out.status, stderr_tail(&out.stderr)));
    }
    Ok(out.stdout)
}

fn stdout_lines(out: &[u8]) -> impl Iterator<Item = &[u8]> {
    out.split(|&byte| byte == b'\n')
        .filter(|line| !line.is_empty())
}

fn list_refs(bare: &Path, budget: &PruneBudget) -> Result<Vec<ListedRef>, String> {
    let out = git_stdout(
        bare,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)",
        ],
        None,
        PruneGitDeadline::BeforeDeletion(budget),
    )?;
    stdout_lines(&out)
        .map(|line| {
            let mut fields = line.split(|&byte| byte == 0);
            let lossy = |field: &[u8]| String::from_utf8_lossy(field).into_owned();
            match (fields.next(), fields.next(), fields.next(), fields.next()) {
                (Some(name), Some(oid), Some(object_type), Some(symref)) => Ok(ListedRef {
                    name: std::str::from_utf8(name).ok().map(str::to_owned),
                    oid: lossy(oid),
                    object_type: lossy(object_type),
                    symref: lossy(symref),
                }),
                _ => Err(format!("unexpected for-each-ref line {:?}", lossy(line))),
            }
        })
        .collect()
}

/// Every UTF-8 `refs/heads/*` name present, symbolic or not.
fn present_heads(bare: &Path, timeout: Duration) -> Result<HashSet<String>, String> {
    let out = git_stdout(
        bare,
        &["for-each-ref", "--format=%(refname)", "refs/heads/"],
        None,
        PruneGitDeadline::Admitted(timeout),
    )?;
    Ok(stdout_lines(&out)
        .filter_map(|name| std::str::from_utf8(name).ok())
        .filter_map(|name| name.strip_prefix("refs/heads/"))
        .map(str::to_owned)
        .collect())
}

/// A hold file's content, decoded lossily: a branch name that is not UTF-8
/// is never a candidate, and a lossy name only holds more.
fn read_hold_file(path: &Path) -> std::io::Result<String> {
    std::fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// Hold the branch a `HEAD` file names. A detached `HEAD` holds nothing; an
/// absent or unreadable one, or one that is neither form, is an error. Only
/// ASCII whitespace delimits: a branch name can end in any other.
fn hold_head(path: &Path, holds: &mut HashSet<String>) -> Result<(), String> {
    let head = read_hold_file(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let head = head.trim_ascii();
    let valid = match head.strip_prefix("ref:").map(str::trim_ascii_start) {
        Some(target) => {
            if let Some(branch) = target.strip_prefix("refs/heads/") {
                holds.insert(branch.to_owned());
            }
            git2::Reference::is_valid_name(target)
        }
        // libgit2 opens SHA-1 stores only.
        None => head.len() == 40 && head.bytes().all(|b| b.is_ascii_hexdigit()),
    };
    if valid {
        Ok(())
    } else {
        Err(format!("{}: unrecognised HEAD", path.display()))
    }
}

/// A state file that is absent when no operation is in progress.
fn read_state_file(path: &Path) -> Result<Option<String>, String> {
    match read_hold_file(path) {
        Ok(content) => Ok(Some(content)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

/// Whether the worktree registration `dir` is stale by git's own rule for an
/// unlocked registration: its `gitdir` backlink, an absolute
/// `<checkout>/.git`, names a `<checkout>` that does not exist. A missing,
/// relative or malformed backlink, or an unreadable path, is not stale.
fn checkout_is_gone(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let absent = |path: &Path| matches!(std::fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound);
    if !absent(&dir.join("locked")) {
        return false;
    }
    let Ok(backlink) = std::fs::read(dir.join("gitdir")) else {
        return false;
    };
    let Some(backlink) = backlink.strip_suffix(b"\n") else {
        return false;
    };
    let backlink = Path::new(std::ffi::OsStr::from_bytes(backlink));
    if !backlink.is_absolute() || backlink.file_name() != Some(std::ffi::OsStr::new(".git")) {
        return false;
    }
    backlink.parent().is_some_and(absent)
}

/// What a caller does with a branch: check it out as it is, or move its ref.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum BranchUse {
    Attach,
    Write,
}

/// A rebase or bisect can hold a branch even with a detached HEAD.
/// A queued rebase update prevents a ref write, but not attachment.
fn operation_branch_holds(dir: &Path, usage: BranchUse) -> Result<HashSet<String>, String> {
    let mut holds = HashSet::new();
    for state in ["rebase-merge/head-name", "rebase-apply/head-name"] {
        if let Some(name) = read_state_file(&dir.join(state))? {
            if let Some(branch) = name.trim_ascii().strip_prefix("refs/heads/") {
                holds.insert(branch.to_owned());
            }
        }
    }
    if let Some(start) = read_state_file(&dir.join("BISECT_START"))? {
        let start = start.trim_ascii();
        if !start.is_empty() {
            holds.insert(
                start
                    .strip_prefix("refs/heads/")
                    .unwrap_or(start)
                    .to_owned(),
            );
        }
    }
    if usage == BranchUse::Write {
        if let Some(updates) = read_state_file(&dir.join("rebase-merge/update-refs"))? {
            holds.extend(
                updates
                    .lines()
                    .filter_map(|line| line.trim_ascii().strip_prefix("refs/heads/"))
                    .map(str::to_owned),
            );
        }
    }
    Ok(holds)
}

/// Whether `name` is the folder name of an agent's workdir: its id.
fn is_agent_dir_name(name: &std::ffi::OsStr) -> bool {
    name.to_str().is_some_and(|name| {
        name.parse::<i64>()
            .is_ok_and(|id| id > 0 && id.to_string() == name)
    })
}

/// The Git registration of one agent's workdir.
struct AgentRegistration {
    /// `<bare>/worktrees/<name>`.
    dir: PathBuf,
    checkout: PathBuf,
    /// The workdir's own `.git` file names `dir`.
    linked: bool,
}

/// The registrations of agent workdirs, `<repos>/worktrees/<bucket>/<agent id>`.
///
/// Only an agent's workdir can hold a branch. Agents also register worktrees of
/// their own in the shared store: in `/tmp`, in a scratch folder, or next to the
/// workdirs under another name. Those must never affect a start, a fetch or the
/// branch pruning, so they are left out here, whatever state they are in.
///
/// Either link ties a registration to a workdir: the path it records, or the
/// workdir's own `.git` file. A live workdir keeps working in Git when its
/// registration has lost the path. Checkouts are never opened as repositories:
/// that parses the store's whole config once per worktree.
fn agent_registrations(bare: &Path) -> Result<Vec<AgentRegistration>, String> {
    use std::os::unix::ffi::OsStrExt;
    let failed = |path: &Path, e: std::io::Error| format!("{}: {e}", path.display());
    let list = |path: &Path| match std::fs::read_dir(path) {
        Ok(entries) => entries
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(|e| failed(path, e)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(failed(path, e)),
    };
    // A symlink leads to a checkout that lives elsewhere. An absent path is a
    // deleted checkout.
    let is_symlink = |path: &Path| {
        path.symlink_metadata()
            .is_ok_and(|metadata| metadata.file_type().is_symlink())
    };
    // The path a link file names, relative to the folder the file is in. A
    // deleted target still has a name, so this never resolves it on disk.
    let named = |folder: &Path, link: &[u8]| {
        lexically_normalized(&folder.join(std::ffi::OsStr::from_bytes(link.trim_ascii_end())))
    };

    let bare = bare.canonicalize().map_err(|e| failed(bare, e))?;
    let (Some(repos), Some(bucket)) = (
        bare.parent(),
        bare.file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".git"))
            .filter(|bucket| !bucket.is_empty()),
    ) else {
        // Not a store, so no agent has a workdir on it.
        return Ok(Vec::new());
    };
    let root = worktrees_root(repos);
    let workdirs = root.canonicalize().unwrap_or(root).join(bucket);
    if is_symlink(&workdirs) {
        return Ok(Vec::new());
    }

    let mut links = HashMap::new();
    for entry in list(&workdirs)? {
        if !is_agent_dir_name(&entry.file_name()) || !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let checkout = entry.path();
        if let Ok(link) = std::fs::read(checkout.join(".git")) {
            if let Some(link) = link.strip_prefix(b"gitdir: ") {
                links.insert(named(&checkout, link), checkout);
            }
        }
    }
    let recorded = |dir: &Path| {
        let link = std::fs::read(dir.join("gitdir")).ok()?;
        let link = named(dir, &link);
        let checkout = link.parent()?;
        (link.file_name()? == ".git"
            && checkout.parent()? == workdirs
            && is_agent_dir_name(checkout.file_name()?)
            && !is_symlink(checkout))
        .then(|| checkout.to_path_buf())
    };
    Ok(list(&bare.join("worktrees"))?
        .into_iter()
        .filter_map(|entry| {
            let dir = entry.path();
            let link = links.get(&dir);
            Some(AgentRegistration {
                checkout: recorded(&dir).or_else(|| link.cloned())?,
                linked: link.is_some(),
                dir,
            })
        })
        .collect())
}

/// `path` without `.` and `..`, resolved by name only.
fn lexically_normalized(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Branches a registration holds: its `HEAD`, the branch a rebase or bisect
/// will return to and, against a ref write, the branches a rebase updates.
fn registration_branch_holds(dir: &Path, usage: BranchUse) -> Result<HashSet<String>, String> {
    let mut holds = operation_branch_holds(dir, usage)?;
    hold_head(&dir.join("HEAD"), &mut holds)?;
    Ok(holds)
}

fn registration_parent(root: &PinnedRoot, name: &Path) -> std::io::Result<Option<PinnedRoot>> {
    match root.child(name, false) {
        Ok(dir) => Ok(Some(dir)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn registration_link(
    directory: &PinnedRoot,
    file: &str,
    prefix: &[u8],
) -> std::io::Result<PathBuf> {
    use std::{
        ffi::OsStr,
        io::{self, Read},
        os::unix::ffi::OsStrExt,
    };
    const MAX_LINK: u64 = 4096;
    let mut bytes = Vec::new();
    directory
        .open_regular(Path::new(file))?
        .take(MAX_LINK + 1)
        .read_to_end(&mut bytes)?;
    let link = bytes
        .strip_prefix(prefix)
        .unwrap_or_default()
        .trim_ascii_end();
    if bytes.len() as u64 > MAX_LINK
        || link.is_empty()
        || link.contains(&0)
        || link.contains(&b'\n')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid Git backlink",
        ));
    }
    Ok(lexically_normalized(
        &directory.path().join(OsStr::from_bytes(link)),
    ))
}

fn scan_registrations(
    root: &PinnedRoot,
    mut visit: impl FnMut(&Path, &PinnedRoot) -> std::io::Result<()>,
) -> std::io::Result<()> {
    for entry in std::fs::read_dir(root.descriptor_path())? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            let name = entry.file_name();
            let name = Path::new(&name);
            if let Some(dir) = registration_parent(root, name)? {
                visit(name, &dir)?;
            }
        }
    }
    Ok(())
}

/// Find registrations whose backlink names this checkout or a checkout in its scratch.
pub(crate) fn scan_agent_registrations(
    bare: &PinnedRoot,
    worktrees: &Path,
    scratch: &Path,
    agent: &str,
    check: impl Fn() -> std::io::Result<()>,
    mut visit: impl FnMut(&PinnedRoot, &Path) -> std::io::Result<()>,
    warned: &mut bool,
) -> std::io::Result<()> {
    use std::{ffi::OsStr, io};
    let Some(root) = registration_parent(bare, Path::new("worktrees"))? else {
        return Ok(());
    };
    scan_registrations(&root, |name, dir| {
        check()?;
        let link = match registration_link(dir, "gitdir", b"") {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if !*warned && name == Path::new(agent) {
                    tracing::warn!(agent_id = agent, path = %dir.path().display(), "Git registration has no backlink");
                    *warned = true;
                }
                return Ok(());
            }
            Err(error) => {
                return Err(io::Error::new(
                    error.kind(),
                    format!("Git registration {}: {error}", dir.path().display()),
                ))
            }
            Ok(link) => link,
        };
        let Some(checkout) = link
            .parent()
            .filter(|_| link.file_name() == Some(OsStr::new(".git")))
        else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("invalid Git registration link: {}", dir.path().display()),
            ));
        };
        if checkout.starts_with(scratch)
            || checkout.strip_prefix(worktrees).is_ok_and(|relative| {
                let mut parts = relative.iter();
                parts.next().is_some()
                    && parts.next() == Some(OsStr::new(agent))
                    && parts.next().is_none()
            })
        {
            visit(&root, name)?;
        }
        Ok(())
    })?;
    root.sync_directory()
}

/// Remove only registrations whose exact managed checkout has disappeared.
pub(crate) fn recover_missing_registrations(
    bare: &PinnedRoot,
    worktrees: &PinnedRoot,
    bucket: &str,
) -> std::io::Result<()> {
    use std::ffi::OsStr;
    let Some(registrations) = registration_parent(bare, Path::new("worktrees"))? else {
        return Ok(());
    };
    let mut live_backlinks = HashSet::new();
    if let Some(bucket_dir) = registration_parent(worktrees, Path::new(bucket))? {
        for entry in std::fs::read_dir(bucket_dir.descriptor_path())? {
            let entry = entry?;
            let name = entry.file_name();
            if entry.file_type()?.is_dir() && is_agent_dir_name(&name) {
                if let Some(checkout) = registration_parent(&bucket_dir, Path::new(&name))? {
                    if let Ok(registration) = registration_link(&checkout, ".git", b"gitdir: ") {
                        live_backlinks.insert(registration);
                    }
                }
            }
        }
    }
    scan_registrations(&registrations, |name, registration| {
        if live_backlinks.contains(registration.path()) {
            return Ok(());
        }
        let Ok(link) = registration_link(registration, "gitdir", b"") else {
            return Ok(());
        };
        let Some(checkout) = link.parent() else {
            return Ok(());
        };
        let Ok(relative) = checkout.strip_prefix(worktrees.path()) else {
            return Ok(());
        };
        let [std::path::Component::Normal(repo), std::path::Component::Normal(id)] =
            relative.components().collect::<Vec<_>>()[..]
        else {
            return Ok(());
        };
        if repo != bucket || !is_agent_dir_name(id) || link.file_name() != Some(OsStr::new(".git"))
        {
            return Ok(());
        }
        if !matches!(worktrees.directory_identity(relative), Ok(None)) {
            return Ok(());
        }
        let removed = registration
            .identity()
            .and_then(|(device, inode)| {
                registrations.remove_dir_all_if_identity(name, device, inode)
            })
            .and_then(|_| registrations.sync_directory());
        if let Err(error) = removed {
            tracing::warn!(bucket, name = %name.display(), %error, "could not unregister missing managed checkout");
        }
        Ok(())
    })
}

/// `path` as registrations name it: under the real path of its folder. The
/// last part stays, since the path may not exist yet.
fn registered_name(path: &Path) -> PathBuf {
    match (path.parent().map(Path::canonicalize), path.file_name()) {
        (Some(Ok(parent)), Some(name)) => parent.join(name),
        _ => path.to_path_buf(),
    }
}

/// Whether `path` is already registered as an agent's workdir.
#[cfg(target_os = "linux")]
pub(crate) fn is_registered_workdir(bare: &Path, path: &Path) -> Result<bool, String> {
    let path = registered_name(path);
    Ok(agent_registrations(bare)?
        .iter()
        .any(|registration| registration.checkout == path))
}

/// The agent workdir, other than `own`, that holds `branch` against `usage`.
pub(crate) fn branch_holder(
    bare: &Path,
    own: Option<&Path>,
    branch: &str,
    usage: BranchUse,
) -> Result<Option<PathBuf>, String> {
    let own = own.map(registered_name);
    for AgentRegistration { dir, checkout, .. } in agent_registrations(bare)? {
        // Without a `HEAD` it is a `git worktree add` that never finished.
        let unfinished = matches!(
            dir.join("HEAD").symlink_metadata(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound
        );
        if unfinished || own.as_ref() == Some(&checkout) {
            continue;
        }
        let holds = registration_branch_holds(&dir, usage)
            .map_err(|e| format!("cannot inspect {}: {e}", checkout.display()))?;
        if holds.contains(branch) {
            return Ok(Some(checkout));
        }
    }
    Ok(None)
}

/// Branches the bare `HEAD` and every agent workdir hold against a ref write.
/// A stale registration (see [`checkout_is_gone`]) holds nothing. Anything
/// unreadable is an error, so the caller leaves the clone alone.
fn read_branch_holds(bare: &Path, budget: &PruneBudget) -> Result<HashSet<String>, String> {
    budget.check().map_err(|e| e.to_string())?;
    let mut holds = HashSet::new();
    hold_head(&bare.join("HEAD"), &mut holds)?;
    for AgentRegistration { dir, linked, .. } in agent_registrations(bare)? {
        budget.check().map_err(|e| e.to_string())?;
        if !linked && checkout_is_gone(&dir) {
            continue;
        }
        holds.extend(registration_branch_holds(&dir, BranchUse::Write)?);
    }
    Ok(holds)
}

/// The object id of the default tracking ref as last fetched:
/// `refs/remotes/origin/HEAD` must be a symbolic ref naming a direct
/// `refs/remotes/origin/<branch>` commit ref.
fn default_tracking_oid(bare: &Path, refs: &[ListedRef]) -> Result<String, PruneSkip> {
    let rule = |reason: &str| PruneSkip::Rule(format!("default tracking ref: {reason}"));
    // A symbolic ref is always a loose file; a packed or absent one is not
    // symbolic.
    let head = match std::fs::read_to_string(bare.join("refs/remotes/origin/HEAD")) {
        Ok(head) => head,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(rule("refs/remotes/origin/HEAD is not a symbolic ref"))
        }
        Err(e) => return Err(rule(&e.to_string())),
    };
    let Some(target) = head
        .trim_ascii()
        .strip_prefix("ref:")
        .map(str::trim_ascii_start)
    else {
        return Err(rule("refs/remotes/origin/HEAD is not a symbolic ref"));
    };
    if !target
        .strip_prefix("refs/remotes/origin/")
        .is_some_and(|branch| branch != "HEAD" && crate::wire::valid_branch_name(branch))
    {
        return Err(rule(&format!("origin/HEAD names {target:?}")));
    }
    match refs
        .iter()
        .find(|listed| listed.name.as_deref() == Some(target))
    {
        Some(listed) if listed.symref.is_empty() && listed.object_type == "commit" => {
            Ok(listed.oid.clone())
        }
        Some(_) => Err(rule(&format!("{target} is not a direct commit ref"))),
        None => Err(rule(&format!("{target} is missing"))),
    }
}

pub(crate) fn prune_verified_branches_chunk(
    stores: &RepoStore,
    bucket: &str,
    keep: &HashMap<String, HashSet<String>>,
    spawned: &SpawnedBranches,
    excluded_names: &HashSet<String>,
    budget: &PruneBudget,
    chunk: usize,
) -> Result<PruneChunk, PruneSkip> {
    budget.entering_proof();
    // The KEEP list is per repository, so an unrecorded store has none.
    let store = stores
        .lookup_bucket(bucket)
        .map_err(|e| read_failed(budget, "Git store", e))?
        .ok_or_else(|| PruneSkip::Rule("Git store has no recorded repository".into()))?;
    let bare = store.bare().descriptor_path();
    let empty = HashSet::new();
    let keep = keep.get(&store.marker().endpoint_key).unwrap_or(&empty);
    prune_branches_chunk_at(
        &bare,
        bucket,
        keep,
        spawned,
        excluded_names,
        budget,
        chunk,
        || match stores.lookup_bucket(bucket)? {
            Some(current) if current.marker() == store.marker() => Ok(()),
            _ => Err(std::io::Error::other("Git store was replaced")),
        },
    )
}

/// Delete up to `chunk` merged local branches of one bare clone. Runs in a
/// blocking worker while the caller holds the clone's repo lock.
///
/// A direct `refs/heads/*` ref is deleted only when its name is not in
/// `keep` or `excluded_names`, no `HEAD`, worktree operation or symbolic ref
/// holds it, its tip is reachable from the default tracking ref, and no
/// running or recent spawn used it. Symbolic refs, tags and remote-tracking
/// refs are never touched. Every deletion carries its old value, and the
/// chunk's deletions are one transaction.
///
/// The reads run inside `budget`. The transaction starts only while budget
/// remains, checked last with the fence held, and then runs under its own
/// [`LOCAL_GIT_TIMEOUT`]; a chunk whose budget ran out before that deletes
/// nothing and returns [`PruneSkip::Budget`].
#[cfg(test)]
fn prune_branches_chunk(
    bare: &Path,
    keep: &HashSet<String>,
    spawned: &SpawnedBranches,
    excluded_names: &HashSet<String>,
    budget: &PruneBudget,
    chunk: usize,
) -> Result<PruneChunk, PruneSkip> {
    let Some(clone) = bare
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_suffix(".git"))
        .filter(|name| !name.is_empty())
    else {
        return Err(PruneSkip::Rule(format!(
            "{} is not named like a bare clone",
            bare.display()
        )));
    };
    prune_branches_chunk_at(
        bare,
        clone,
        keep,
        spawned,
        excluded_names,
        budget,
        chunk,
        || Ok(()),
    )
}

#[allow(clippy::too_many_arguments)]
fn prune_branches_chunk_at(
    bare: &Path,
    clone: &str,
    keep: &HashSet<String>,
    spawned: &SpawnedBranches,
    excluded_names: &HashSet<String>,
    budget: &PruneBudget,
    chunk: usize,
    revalidate: impl FnOnce() -> std::io::Result<()>,
) -> Result<PruneChunk, PruneSkip> {
    if budget.spent() {
        return Err(PruneSkip::Budget);
    }
    // Reftable keeps `HEAD` files as placeholders; the hold rules read files.
    if std::fs::symlink_metadata(bare.join("reftable")).is_ok() {
        return Err(PruneSkip::Rule("reftable ref storage".into()));
    }
    let mut holds =
        read_branch_holds(bare, budget).map_err(|e| read_failed(budget, "branch holds", e))?;
    let refs = list_refs(bare, budget).map_err(|e| read_failed(budget, "for-each-ref", e))?;
    let default_oid = default_tracking_oid(bare, &refs)?;
    holds.extend(
        refs.iter()
            .filter_map(|listed| listed.symref.strip_prefix("refs/heads/"))
            .map(str::to_owned),
    );
    let mut candidates: Vec<(String, String)> = refs
        .into_iter()
        .filter(|listed| listed.symref.is_empty() && listed.object_type == "commit")
        .filter_map(|listed| {
            let name = listed.name?.strip_prefix("refs/heads/")?.to_owned();
            Some((name, listed.oid))
        })
        .filter(|(name, _)| {
            !keep.contains(name) && !holds.contains(name) && !excluded_names.contains(name)
        })
        .collect();
    candidates.sort();
    let more = candidates.len() > chunk;
    candidates.truncate(chunk);
    let mut result = PruneChunk {
        more,
        ..PruneChunk::default()
    };
    if candidates.is_empty() {
        return Ok(result);
    }

    // rev-list prints every commit reachable from a candidate tip but not from
    // the default branch, so a printed tip is not merged. Only these object
    // ids are walked: no other ref counts as proof.
    let mut input = format!("^{default_oid}\n");
    for (_, oid) in &candidates {
        input.push_str(oid);
        input.push('\n');
    }
    let unmerged: HashSet<String> = stdout_lines(
        &git_stdout(
            bare,
            &["rev-list", "--stdin"],
            Some(input.as_bytes()),
            PruneGitDeadline::BeforeDeletion(budget),
        )
        .map_err(|e| read_failed(budget, "rev-list", e))?,
    )
    .map(|line| String::from_utf8_lossy(line).into_owned())
    .collect();
    let (merged, unmerged): (Vec<_>, Vec<_>) = candidates
        .into_iter()
        .partition(|(_, oid)| !unmerged.contains(oid));
    result
        .kept_names
        .extend(unmerged.into_iter().map(|(name, _)| name));
    if merged.is_empty() {
        return Ok(result);
    }

    if budget.spent() {
        return Err(PruneSkip::Budget);
    }
    budget.entering_deletion();
    let fence = spawned.fence(clone);
    // A concurrent registration must not force a wait past the deadline.
    let _fence = fence
        .try_write()
        .map_err(|e| read_failed(budget, "spawn registration in progress", e))?;
    let recent = spawned.excluded(clone, Instant::now());
    let holds =
        read_branch_holds(bare, budget).map_err(|e| read_failed(budget, "branch holds", e))?;
    let (doomed, spared): (Vec<_>, Vec<_>) = merged
        .into_iter()
        .partition(|(name, _)| !recent.contains(name) && !holds.contains(name));
    result
        .kept_names
        .extend(spared.into_iter().map(|(name, _)| name));
    if doomed.is_empty() {
        return Ok(result);
    }
    let input: String = doomed
        .iter()
        .map(|(name, oid)| format!("delete refs/heads/{name} {oid}\n"))
        .collect();
    revalidate().map_err(|e| read_failed(budget, "Git store changed before prune", e))?;
    // A deletion starts only inside its budget, even after the final reads.
    if budget.spent() {
        return Err(PruneSkip::Budget);
    }
    budget.admitting_deletion();
    // The full local timeout, whatever is left of the budget: a deletion that
    // has started is not cut short.
    match prune_git(
        bare,
        &["update-ref", "--no-deref", "--stdin"],
        Some(input.as_bytes()),
        PruneGitDeadline::Admitted(LOCAL_GIT_TIMEOUT),
    ) {
        Ok(out) if out.status.success() => {}
        Ok(out) => tracing::warn!(
            bare = %bare.display(),
            status = %out.status,
            stderr = %stderr_tail(&out.stderr),
            "branch prune transaction failed"
        ),
        Err(error) => tracing::warn!(
            bare = %bare.display(),
            %error,
            "branch prune transaction did not complete"
        ),
    }
    // Whatever the child reported, the refs say what happened. An unreadable
    // result counts every deletion of the chunk as failed.
    let present = present_heads(bare, PRUNE_REREAD_TIMEOUT)
        .inspect_err(|error| {
            tracing::warn!(bare = %bare.display(), %error, "branch prune result unreadable")
        })
        .ok();
    for (name, _) in doomed {
        if present
            .as_ref()
            .is_none_or(|present| present.contains(&name))
        {
            result.failed += 1;
            result.failed_names.push(name);
        } else {
            result.deleted += 1;
        }
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    #[test]
    fn repo_identity_equates_spellings_but_not_colliding_cache_keys() {
        let id = super::repo_identity;
        assert_eq!(
            id("https://x-access-token:tok@gitlab.com/acme/api.git"),
            id("https://gitlab.com/acme/api/")
        );
        let a = "https://gitlab.com/acme/platform-tools/api.git";
        let b = "https://gitlab.com/acme/platform/tools-api.git";
        assert_eq!(super::normalize_repo_name(a), super::normalize_repo_name(b));
        assert_ne!(id(a), id(b));
    }

    #[test]
    fn normalize_repo_name_matches_shared_fixture() {
        #[derive(serde::Deserialize)]
        struct Case {
            url: String,
            key: String,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../tests/fixtures/repo-names.json")).unwrap();
        for Case { url, key } in cases {
            assert_eq!(super::normalize_repo_name(&url), key, "{url:?}");
        }
    }

    #[tokio::test]
    async fn repo_mutex_identity_matches_bare_directory_for_url_aliases() {
        let locks = super::RepoLockMap::new();
        let url = "https://example.com/org/repo.git";
        let alias = "https://example.com/org/repo";
        let guard = locks.acquire(url).await;
        assert!(locks.try_acquire_for_test(alias).await.is_none());
        let result = locks
            .with_idle_lock_blocking(
                alias,
                crate::git_transport::FetchDeadline::from_unix_ms(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_millis() as u64
                        + 10_000,
                ),
                || Ok(()),
            )
            .await;
        assert!(result.is_err());
        drop(guard);
        assert!(locks.try_acquire_for_test(alias).await.is_some());
    }

    #[tokio::test]
    async fn bounded_fetch_busy_expired_and_failure_release_repository() {
        let locks = super::RepoLockMap::new();
        let future_deadline = || crate::git_transport::FetchDeadline::from_unix_ms(u64::MAX);
        let held = locks.hold_for_test("repo").await;
        let busy = locks
            .with_idle_lock_blocking("repo", future_deadline(), || Ok(()))
            .await
            .unwrap_err();
        assert!(busy.to_string().contains("busy"));
        drop(held);
        let expired = crate::git_transport::FetchDeadline::from_unix_ms(1);
        let error = locks
            .with_idle_lock_blocking("repo", expired, || -> Result<(), _> {
                panic!("expired work ran")
            })
            .await
            .unwrap_err();
        assert!(error.to_string().contains("deadline elapsed"));
        let error = locks
            .with_idle_lock_blocking("repo", future_deadline(), || {
                Err::<(), _>(crate::git_transport::FetchDeadline::error())
            })
            .await
            .unwrap_err();
        assert!(error.to_string().contains("deadline elapsed"));
        assert!(locks.try_acquire_for_test("repo").await.is_some());
    }

    #[tokio::test]
    async fn bounded_fetch_expiring_behind_executor_capacity_never_locks_or_runs() {
        let _executors = crate::blocking::isolate_test_executors(1, 1);
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let held = tokio::spawn(crate::blocking::global_executor().run({
            let gate = gate.clone();
            move || gate.wait()
        }));
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        let locks = RepoLockMap::new();
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let mut waiting = Box::pin(locks.with_idle_lock_blocking(
            "repo",
            git_transport::FetchDeadline::from_unix_ms(now_ms + 20),
            || -> Result<(), _> { panic!("expired queued network work ran") },
        ));
        assert!(futures_util::poll!(waiting.as_mut()).is_pending());
        // Waiting for executor capacity cannot reserve the mutation lock.
        assert!(locks.try_acquire_for_test("repo").await.is_some());
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        gate.release();
        held.await.unwrap().unwrap();
        assert!(waiting
            .await
            .unwrap_err()
            .to_string()
            .contains("deadline elapsed"));
        assert!(locks.try_acquire_for_test("repo").await.is_some());
    }

    #[tokio::test]
    async fn blocking_repo_guard_survives_caller_cancellation() {
        let locks = std::sync::Arc::new(super::RepoLockMap::new());
        let gate = std::sync::Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let first = tokio::spawn({
            let locks = locks.clone();
            let gate = gate.clone();
            async move { locks.with_lock_blocking("repo", move || gate.wait()).await }
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        first.abort();
        let _ = first.await;
        // Probe before the second job can acquire a guard of its own.
        assert!(
            locks.try_acquire_for_test("repo").await.is_none(),
            "cancelled caller released the repo mutex while its job was held"
        );
        let started = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut second = Box::pin({
            let locks = locks.clone();
            let started = started.clone();
            async move {
                locks
                    .with_lock_blocking("repo", move || {
                        started.store(true, std::sync::atomic::Ordering::SeqCst);
                    })
                    .await;
            }
        });
        assert!(futures_util::poll!(tokio::task::unconstrained(second.as_mut())).is_pending());
        let overlapped = started.load(std::sync::atomic::Ordering::SeqCst);
        gate.release();
        second.await;
        assert!(
            !overlapped,
            "same-repo job started before cancelled job exited"
        );
    }

    use super::*;
    use std::process::Command;

    #[tokio::test]
    async fn cancelled_mutex_wait_never_arms_a_filesystem_operation() {
        let locks = Arc::new(RepoLockMap::new());
        let repo = "https://example.com/o/repo";
        let held = {
            let mut map = locks.inner.lock().await;
            map.entry(RepoLockMap::key(repo))
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let guard = held.lock().await;
        let armed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let armed_for_waiter = armed.clone();
        let locks_for_waiter = locks.clone();
        // The spawn path arms its filesystem-operation counter only once
        // `acquire` has returned, so a spawn cancelled while queued behind
        // another agent's clone must leave the counter untouched.
        let waiter = tokio::spawn(async move {
            let guard = locks_for_waiter.acquire(repo).await;
            armed_for_waiter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            guard
        });
        tokio::task::yield_now().await;
        waiter.abort();
        let _ = waiter.await;
        assert_eq!(armed.load(std::sync::atomic::Ordering::SeqCst), 0);
        drop(guard);
        // The aborted waiter must not have left the repo locked.
        drop(locks.acquire(repo).await);
    }

    /// Create a bare repo at `bare` with `origin` pointing at `url`.
    fn bare_repo_with_origin(bare: &Path, url: &str) {
        let bare_str = bare.to_string_lossy().to_string();
        run_git_capturing("git init --bare", &["init", "--bare", &bare_str], None).unwrap();
        run_git_capturing(
            "git remote add origin",
            &["remote", "add", "origin", url],
            Some(bare),
        )
        .unwrap();
    }

    /// Every linked worktree shares the bare clone's `config`, so a spawn that
    /// writes it races every other spawn on that repo: git creates
    /// `config.lock` with `O_EXCL` and fails outright rather than waiting.
    /// Normalising an already-normalised repo must therefore write nothing at
    /// all, which is what lets a second agent start while a first one holds the
    /// lock to set its own identity.
    #[test]
    fn normalize_bare_config_writes_nothing_when_already_normalised() {
        let dir = tempfile::tempdir().unwrap();
        let bare = dir.path().join("repo.git");
        let url = dir.path().join("origin").to_string_lossy().to_string();
        bare_repo_with_origin(&bare, &url);

        normalize_bare_config(&bare, &url).unwrap();

        // Exactly what a concurrent `git config` in a sibling worktree holds.
        let lock = bare.join("config.lock");
        std::fs::write(&lock, b"").unwrap();
        normalize_bare_config(&bare, &url)
            .expect("a normalised repo must need no write, so the held lock cannot matter");
    }

    /// `extensions.worktreeConfig` makes `core.bare` per-worktree, so leaving
    /// `core.bare=true` in the shared config marks every linked worktree bare:
    /// git refuses every command that needs a work tree, and the supervisor's
    /// change monitoring reads an empty diff forever instead of an error.
    #[test]
    fn normalised_clone_leaves_its_worktrees_usable() {
        let dir = tempfile::tempdir().unwrap();
        let origin = dir.path().join("origin");
        std::fs::create_dir_all(&origin).unwrap();
        let origin_str = origin.to_string_lossy().to_string();
        run_git_capturing("git init", &["init", &origin_str], None).unwrap();
        run_git_capturing(
            "git config",
            &["config", "user.email", "t@t.c"],
            Some(&origin),
        )
        .unwrap();
        run_git_capturing("git config", &["config", "user.name", "t"], Some(&origin)).unwrap();
        std::fs::write(origin.join("seed.txt"), "seed\n").unwrap();
        run_git_capturing("git add", &["add", "seed.txt"], Some(&origin)).unwrap();
        run_git_capturing("git commit", &["commit", "-m", "init"], Some(&origin)).unwrap();

        let bare = dir.path().join("repo.git");
        let bare_str = bare.to_string_lossy().to_string();
        run_git_capturing(
            "git clone --bare",
            &["clone", "--bare", &origin_str, &bare_str],
            None,
        )
        .unwrap();

        normalize_bare_config(&bare, &origin_str).unwrap();

        let wt = dir.path().join("wt");
        let wt_str = wt.to_string_lossy().to_string();
        run_git_capturing(
            "git worktree add",
            &["worktree", "add", "--detach", &wt_str, "HEAD"],
            Some(&bare),
        )
        .unwrap();

        std::fs::write(wt.join("agent-notes.txt"), "notes\n").unwrap();
        let status = Command::new("git")
            .arg("-C")
            .arg(&wt)
            .args(["status", "--porcelain"])
            .output()
            .unwrap();
        assert!(
            status.status.success(),
            "git in a worktree of a normalised clone must work: {}",
            String::from_utf8_lossy(&status.stderr).trim()
        );
        assert!(
            String::from_utf8_lossy(&status.stdout).contains("agent-notes.txt"),
            "the untracked file must be visible, got: {:?}",
            String::from_utf8_lossy(&status.stdout)
        );
        // The clone itself is still bare, and per-worktree identity still works.
        assert_eq!(
            git_config_get(&bare, "core.bare").as_deref(),
            Some("true"),
            "the clone must still know it is bare"
        );
        run_git_capturing(
            "git config --worktree",
            &["config", "--worktree", "user.name", "agent"],
            Some(&wt),
        )
        .unwrap();
        assert_eq!(
            git_config_get(&wt, "user.name").as_deref(),
            Some("agent"),
            "per-worktree identity must still be writable"
        );
        // Agents' own git runs in the worktree inherit the durability settings.
        assert_eq!(
            git_config_get(&wt, "core.fsync").as_deref(),
            Some(GIT_FSYNC_COMPONENTS),
            "agent commits and ref updates must be fsynced"
        );
        assert_eq!(
            git_config_get(&wt, "core.logAllRefUpdates").as_deref(),
            Some("true")
        );
    }

    /// Guards the test above: with the same lock held, a repo that genuinely
    /// needs normalising still fails. Without this, a `normalize_bare_config`
    /// that silently stopped writing anything would keep the test above green.
    #[test]
    fn normalize_bare_config_still_fails_on_a_held_lock_when_a_write_is_due() {
        let dir = tempfile::tempdir().unwrap();
        let bare = dir.path().join("repo.git");
        let url = dir.path().join("origin").to_string_lossy().to_string();
        bare_repo_with_origin(&bare, &url);

        std::fs::write(bare.join("config.lock"), b"").unwrap();
        let err = normalize_bare_config(&bare, &url)
            .expect_err("an un-normalised repo must still attempt the write");
        assert!(
            err.to_string().contains("could not lock config file"),
            "error should name the config lock, got: {err}"
        );
    }

    /// A bare clone missing `HEAD` but still holding registered worktrees must
    /// NOT be wiped and re-cloned: that would discard every unpushed local
    /// branch and orphan every worktree directory pointing into it. The failure
    /// is surfaced instead.
    #[test]
    fn ensure_bare_clone_refuses_to_wipe_repo_with_registered_worktrees() {
        let repos = tempfile::tempdir().unwrap();
        let bare = repos.path().join("git.example.com-o-repo.git");
        // Damaged repo: no HEAD, but worktree metadata + a local ref present.
        std::fs::create_dir_all(bare.join("worktrees").join("agent-7")).unwrap();
        std::fs::create_dir_all(bare.join("refs").join("heads")).unwrap();
        std::fs::write(bare.join("refs").join("heads").join("wip"), "deadbeef").unwrap();
        assert!(!bare.join("HEAD").exists());

        let err = ensure_bare_clone(
            repos.path(),
            "https://git.example.com/o/repo",
            "tok",
            Some(crate::types::GitAuthScheme::GithubToken),
        )
        .expect_err("must refuse to wipe a repo with registered worktrees");
        assert!(
            err.to_string().contains("refusing to wipe"),
            "error should explain the refusal, got: {err}"
        );
        assert!(
            bare.join("refs").join("heads").join("wip").exists(),
            "local refs must survive the refusal"
        );
        assert!(
            bare.join("worktrees").join("agent-7").exists(),
            "worktree metadata must survive the refusal"
        );
    }

    /// With no registered worktrees there is nothing to lose, so a HEAD-less
    /// directory is still cleared out of the way (it then fails on the clone,
    /// which is expected for an unreachable test URL).
    #[test]
    fn ensure_bare_clone_still_clears_invalid_repo_without_worktrees() {
        let repos = tempfile::tempdir().unwrap();
        let bare = repos.path().join("git.example.com-o-repo.git");
        std::fs::create_dir_all(&bare).unwrap();
        std::fs::write(bare.join("junk"), "leftover").unwrap();

        let err = ensure_bare_clone(
            repos.path(),
            "https://git.example.com/o/repo",
            "tok",
            Some(crate::types::GitAuthScheme::GithubToken),
        )
        .expect_err("clone of an unreachable URL must fail");
        assert!(
            !err.to_string().contains("refusing to wipe"),
            "guard must not fire when no worktrees are registered, got: {err}"
        );
        assert!(
            !bare.join("junk").exists(),
            "invalid repo without worktrees should still be cleared"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_bare_clone_refuses_symlink_destination_without_touching_target() {
        let repos = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let marker = external.path().join("marker");
        std::fs::write(&marker, b"keep").unwrap();
        let destination = repos.path().join("git.example.com-o-repo.git");
        std::os::unix::fs::symlink(external.path(), &destination).unwrap();

        let error = ensure_bare_clone(
            repos.path(),
            "https://git.example.com/o/repo",
            "token",
            Some(crate::types::GitAuthScheme::GithubToken),
        )
        .expect_err("a symlink clone destination must be fatal before git runs");
        assert!(error.to_string().contains("symlink"));
        assert_eq!(std::fs::read(marker).unwrap(), b"keep");
        assert!(destination.is_symlink());
    }

    /// A corrupt branch never fails a fetch, but breaks its worktree and push;
    /// reusing the clone at spawn heals it from the reflog normalisation enables.
    #[test]
    fn ensure_bare_clone_heals_a_corrupt_branch_of_an_existing_clone() {
        let dir = tempfile::tempdir().unwrap();
        let origin = dir.path().join("origin");
        let origin_str = origin.to_string_lossy().to_string();
        run_git_capturing("git init", &["init", "-b", "main", &origin_str], None).unwrap();
        run_git_capturing(
            "git commit",
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t.c",
                "commit",
                "--allow-empty",
                "-m",
                "init",
            ],
            Some(&origin),
        )
        .unwrap();
        let repos = dir.path().join("repos");
        std::fs::create_dir_all(&repos).unwrap();
        let url = "https://git.example.com/o/repo";
        let bare = bare_clone_dir_for(&repos.canonicalize().unwrap(), url);
        let bare_str = bare.to_string_lossy().to_string();
        run_git_capturing(
            "git clone --bare",
            &["clone", "--bare", &origin_str, &bare_str],
            None,
        )
        .unwrap();
        ensure_bare_clone(&repos, url, "", None).unwrap();
        run_git_capturing("git branch", &["branch", "agent-work", "main"], Some(&bare)).unwrap();
        assert_eq!(
            git_config_get(&bare, "core.logAllRefUpdates").as_deref(),
            Some("true")
        );
        let expected = run_git_capturing_output(&bare, &["rev-parse", "refs/heads/agent-work"]);
        std::fs::write(bare.join("refs/heads/agent-work"), b"").unwrap();

        ensure_bare_clone(&repos, url, "", None).unwrap();

        assert_eq!(
            run_git_capturing_output(&bare, &["rev-parse", "refs/heads/agent-work"]),
            expected
        );
    }

    fn run_git_capturing_output(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn normalize_github_https() {
        assert_eq!(
            normalize_repo_name("https://github.com/owner/repo.git"),
            "github.com-owner-repo"
        );
    }

    #[test]
    fn normalize_github_no_git_suffix() {
        assert_eq!(
            normalize_repo_name("https://github.com/owner/repo"),
            "github.com-owner-repo"
        );
    }

    #[test]
    fn normalize_gitlab_https() {
        assert_eq!(
            normalize_repo_name("https://gitlab.com/org/sub/repo.git"),
            "gitlab.com-org-sub-repo"
        );
    }

    #[test]
    fn normalize_strips_userinfo() {
        assert_eq!(
            normalize_repo_name("https://x-access-token:tok@github.com/owner/repo.git"),
            "github.com-owner-repo"
        );
    }

    #[test]
    fn normalize_strips_trailing_slash() {
        assert_eq!(
            normalize_repo_name("https://github.com/owner/repo/"),
            "github.com-owner-repo"
        );
    }

    #[test]
    fn worktree_dir_for_layout() {
        let p = worktree_dir_for(Path::new("/repos"), "https://github.com/owner/repo", "42");
        assert_eq!(
            p,
            PathBuf::from("/repos/worktrees/github.com-owner-repo/42")
        );
    }

    #[test]
    fn scratch_workspace_dir_for_layout() {
        let p = scratch_workspace_dir_for(Path::new("/repos"), "42");
        assert_eq!(p, PathBuf::from("/repos/agents/42/scratch"));
        assert!(p.starts_with(Path::new("/repos").join("agents")));
    }

    /// A relative `--repos-dir` must still yield an absolute path: the spawn
    /// path hands this straight to the agent process as its cwd.
    #[test]
    fn scratch_workspace_dir_for_absolutizes_relative_repos_dir() {
        let p = scratch_workspace_dir_for(Path::new("rel-repos"), "7");
        assert!(
            p.is_absolute(),
            "expected absolute path, got {}",
            p.display()
        );
        assert!(p.ends_with(PathBuf::from("rel-repos/agents/7/scratch")));
    }

    /// Two agents never share a directory — the collision this bucket exists
    /// to prevent.
    #[test]
    fn scratch_workspace_dir_is_per_agent() {
        let a = scratch_workspace_dir_for(Path::new("/repos"), "1");
        let b = scratch_workspace_dir_for(Path::new("/repos"), "2");
        assert_ne!(a, b);
    }

    /// The create-vs-reuse distinction is what the cancelled-spawn cleanup
    /// keys off: a directory this spawn made may be removed, one it inherited
    /// from a dormant agent may not. Reuse must also be reported for a
    /// NON-EMPTY directory — that is the whole point.
    #[test]
    fn ensure_scratch_workspace_reports_creation_then_reuse() {
        let repos = tempfile::tempdir().unwrap();

        let (path, reused) = ensure_scratch_workspace(repos.path(), "42").unwrap();
        assert!(!reused, "first call creates");
        assert_eq!(path, scratch_workspace_dir_for(repos.path(), "42"));
        assert!(path.is_dir());
        std::fs::write(path.join("draft.md"), b"work").unwrap();

        let (again, reused) = ensure_scratch_workspace(repos.path(), "42").unwrap();
        assert!(reused, "second call must report reuse, not creation");
        assert_eq!(again, path);
        assert_eq!(
            std::fs::read(path.join("draft.md")).unwrap(),
            b"work",
            "reuse must not disturb the contents"
        );

        // A different agent is a different directory, freshly created.
        let (other, reused) = ensure_scratch_workspace(repos.path(), "43").unwrap();
        assert!(!reused);
        assert_ne!(other, path);
    }

    /// A non-directory squatting on the path must be an error, not a silent
    /// "reused". A symlink is the dangerous case: following it would put the
    /// agent's cwd outside the worktrees root, where teardown can't reach.
    #[cfg(unix)]
    #[test]
    fn ensure_scratch_workspace_rejects_a_non_directory() {
        let repos = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();

        let link = scratch_workspace_dir_for(repos.path(), "42");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        let err = ensure_scratch_workspace(repos.path(), "42")
            .expect_err("a symlink must not be adopted as the agent's cwd");
        assert!(
            err.to_string().to_lowercase().contains("not a directory"),
            "got: {err}"
        );

        let file = scratch_workspace_dir_for(repos.path(), "43");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"squat").unwrap();
        ensure_scratch_workspace(repos.path(), "43").expect_err("a file is not a workspace");
    }

    /// The bucket one level up matters just as much: `create_dir_all` traverses
    /// a symlinked `agents` root, which would relocate repo-less cwd paths
    /// outside the pinned root.
    #[cfg(unix)]
    #[test]
    fn ensure_scratch_workspace_rejects_a_symlinked_bucket() {
        let repos = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let bucket = repos.path().join("agents");
        std::fs::create_dir_all(bucket.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(outside.path(), &bucket).unwrap();

        let err = ensure_scratch_workspace(repos.path(), "42")
            .expect_err("a symlinked bucket must not host agent workspaces");
        assert!(
            err.to_string().to_lowercase().contains("not a directory"),
            "got: {err}"
        );
        assert!(
            !outside.path().join("42").exists(),
            "nothing may be created through the link"
        );
    }

    /// Every producer of an agent directory must agree on the root the
    /// checkout removal and path probes use — a drifted literal is a
    /// directory that can be created but never enumerated or reclaimed.
    #[test]
    fn every_agent_dir_shares_one_worktrees_root() {
        let root = worktrees_root(Path::new("/repos"));
        assert_eq!(root, PathBuf::from("/repos/worktrees"));
        assert!(worktree_dir_for(Path::new("/repos"), "https://h/o/r", "1").starts_with(&root));
        assert!(scratch_workspace_dir_for(Path::new("/repos"), "1")
            .starts_with(Path::new("/repos/agents")));
    }

    /// `repo_dir_name` is the checked form of `normalize_repo_name` for uses
    /// that turn it into a path component.
    #[test]
    fn repo_dir_name_rejects_unusable_names() {
        assert_eq!(
            repo_dir_name("https://github.com/owner/repo.git").as_deref(),
            Some("github.com-owner-repo")
        );
        assert_eq!(repo_dir_name(".."), None);
        assert_eq!(repo_dir_name(""), None);
        assert_eq!(repo_dir_name("."), None);
    }

    #[test]
    fn classify_transient_exact_http_status() {
        for status in [400, 401, 403, 404, 408, 409, 425, 429, 503] {
            for wording in [
                "unexpected http status code:",
                "The requested URL returned error:",
            ] {
                let message = format!("fatal: unable to access repo: {wording} {status}");
                assert_eq!(
                    classify_transient(&message),
                    matches!(status, 408 | 429 | 500..=599),
                    "{message}"
                );
            }
        }
        assert!(classify_transient(
            "unable to access https://example.com:14013: The requested URL returned error: 429"
        ));
        assert!(!classify_transient("unexpected http status code: 4080"));
        assert!(!classify_transient(
            "authentication failed: unexpected http status code: 429"
        ));
    }

    #[test]
    fn classify_transient_tls() {
        assert!(classify_transient(
            "fatal: unable to access 'https://github.com/foo/bar.git/': gnutls_handshake() failed: The TLS connection was non-properly terminated."
        ));
    }

    #[test]
    fn classify_transient_dns_and_resets() {
        assert!(classify_transient(
            "fatal: unable to access 'https://example.com/foo.git/': Could not resolve host: example.com"
        ));
        assert!(classify_transient("error: RPC failed; curl 92 HTTP/2 stream 0 was not closed cleanly: PROTOCOL_ERROR (err 1)\nfatal: the remote end hung up unexpectedly"));
        assert!(classify_transient(
            "fatal: unable to access 'https://github.com/foo/bar.git/': Connection reset by peer"
        ));
        assert!(classify_transient(
            "fatal: unable to access 'https://github.com/foo/bar.git/': Operation timed out after 30000 milliseconds"
        ));
        assert!(classify_transient(
            "fatal: early EOF\nfatal: index-pack failed"
        ));
    }

    #[test]
    fn classify_transient_skips_auth_and_404() {
        assert!(!classify_transient(
            "remote: Permission denied to user/repo.\nfatal: unable to access 'https://github.com/foo/bar.git/': The requested URL returned error: 403"
        ));
        assert!(!classify_transient(
            "fatal: Authentication failed for 'https://github.com/foo/bar.git/'"
        ));
        assert!(!classify_transient(
            "fatal: repository 'https://github.com/foo/bar.git/' not found"
        ));
    }

    #[test]
    fn classify_transient_passes_through_empty() {
        assert!(!classify_transient(""));
    }

    // ----------------------------------------------------------------------
    // SSH push helpers
    // ----------------------------------------------------------------------

    #[test]
    fn https_to_ssh_url_github_no_suffix() {
        assert_eq!(
            https_to_ssh_url("https://github.com/owner/repo").unwrap(),
            "git@github.com:owner/repo.git"
        );
    }

    #[test]
    fn https_to_ssh_url_github_with_suffix() {
        assert_eq!(
            https_to_ssh_url("https://github.com/owner/repo.git").unwrap(),
            "git@github.com:owner/repo.git"
        );
    }

    #[test]
    fn https_to_ssh_url_gitlab_nested_groups() {
        assert_eq!(
            https_to_ssh_url("https://gitlab.com/group/subgroup/repo.git").unwrap(),
            "git@gitlab.com:group/subgroup/repo.git"
        );
    }

    #[test]
    fn https_to_ssh_url_strips_userinfo() {
        assert_eq!(
            https_to_ssh_url("https://x-access-token:tok@github.com/owner/repo").unwrap(),
            "git@github.com:owner/repo.git"
        );
    }

    #[test]
    fn https_to_ssh_url_preserves_at_in_repository_path() {
        assert_eq!(
            https_to_ssh_url("https://forge.example/team/@repo").unwrap(),
            "git@forge.example:team/@repo.git"
        );
        assert_eq!(
            crate::kbs::envelope::ssh_origin("https://forge.example/team/@repo").unwrap(),
            "ssh://forge.example"
        );
    }

    #[test]
    fn https_to_ssh_url_strips_trailing_slash() {
        assert_eq!(
            https_to_ssh_url("https://github.com/owner/repo/").unwrap(),
            "git@github.com:owner/repo.git"
        );
    }

    #[test]
    fn https_to_ssh_url_rejects_non_https() {
        assert!(https_to_ssh_url("http://github.com/owner/repo").is_err());
        assert!(https_to_ssh_url("git@github.com:owner/repo.git").is_err());
        assert!(https_to_ssh_url("ssh://git@github.com/owner/repo.git").is_err());
        assert!(https_to_ssh_url("/local/path/repo").is_err());
    }

    #[test]
    fn https_to_ssh_url_rejects_explicit_port() {
        assert!(https_to_ssh_url("https://example.com:8443/owner/repo.git").is_err());
    }

    #[test]
    fn https_to_ssh_url_rejects_empty_path() {
        assert!(https_to_ssh_url("https://github.com/").is_err());
        assert!(https_to_ssh_url("https://github.com").is_err());
    }

    // --- Local branch pruning ---------------------------------------------

    use super::prune_fixture::PruneRepo;

    fn full_budget() -> PruneBudget {
        PruneBudget::new(PRUNE_BRANCHES_BUDGET)
    }

    fn names(list: &[&str]) -> HashSet<String> {
        list.iter().map(|name| (*name).to_owned()).collect()
    }

    fn prune(repo: &PruneRepo, keep: &[&str]) -> Result<PruneChunk, PruneSkip> {
        prune_branches_chunk(
            &repo.bare,
            &names(keep),
            &SpawnedBranches::default(),
            &HashSet::new(),
            &full_budget(),
            PRUNE_BRANCHES_CHUNK,
        )
    }

    fn deleted(count: u64) -> PruneChunk {
        PruneChunk {
            deleted: count,
            ..PruneChunk::default()
        }
    }

    #[test]
    fn prune_deletes_only_unkept_merged_branches() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("done", &repo.base);
        repo.branch("at-tip", &repo.tip);
        repo.branch("kept", &repo.base);
        let ahead = repo.commit(Some(&repo.tip), "ahead");
        repo.branch("ahead", &ahead);
        let side = repo.commit(Some(&repo.base), "side");
        repo.branch("side", &side);

        let result = prune(&repo, &["kept"]).unwrap();

        assert_eq!(
            result,
            PruneChunk {
                deleted: 2,
                kept_names: vec!["ahead".into(), "side".into()],
                ..PruneChunk::default()
            }
        );
        assert!(!repo.has_branch("done"));
        assert!(!repo.has_branch("at-tip"));
        for name in ["kept", "ahead", "side", "main"] {
            assert!(repo.has_branch(name), "{name} must survive");
        }
    }

    #[test]
    fn prune_deletes_packed_merged_branches_and_keeps_packed_unmerged_ones() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("packed-done", &repo.base);
        let ahead = repo.commit(Some(&repo.tip), "ahead");
        repo.branch("packed-ahead", &ahead);
        repo.git(&["pack-refs", "--all"]);
        assert!(!repo.bare.join("refs/heads/packed-done").exists());
        assert!(!repo.bare.join("refs/remotes/origin/main").exists());

        assert_eq!(prune(&repo, &[]).unwrap().deleted, 1);
        assert!(!repo.has_branch("packed-done"));
        assert!(repo.has_branch("packed-ahead"));
        assert!(repo.has_branch("main"));
    }

    #[test]
    fn rejecting_reference_transaction_hooks_do_not_stop_deletion() {
        let rejecting = |dir: &Path| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::create_dir_all(dir).unwrap();
            let hook = dir.join("reference-transaction");
            std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let dir = tempfile::tempdir().unwrap();

        let in_repo = PruneRepo::init(&dir.path().join("in-repo.git"));
        in_repo.branch("done", &in_repo.base);
        rejecting(&in_repo.bare.join("hooks"));
        // The hook does reject an ordinary deletion.
        assert!(!in_repo.try_git(&["update-ref", "-d", "refs/heads/done"]));
        assert_eq!(prune(&in_repo, &[]).unwrap(), deleted(1));
        assert!(!in_repo.has_branch("done"));

        let configured = PruneRepo::init(&dir.path().join("configured.git"));
        configured.branch("done", &configured.base);
        let hooks = dir.path().join("shared-hooks");
        rejecting(&hooks);
        configured.git(&["config", "core.hooksPath", hooks.to_str().unwrap()]);
        assert!(!configured.try_git(&["update-ref", "-d", "refs/heads/done"]));
        assert_eq!(prune(&configured, &[]).unwrap(), deleted(1));
        assert!(!configured.has_branch("done"));
    }

    #[test]
    fn moved_branch_fails_its_whole_chunk_and_only_that_chunk() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        for name in ["a", "b", "c"] {
            repo.branch(name, &repo.base);
        }
        let mover = PruneRepo {
            bare: repo.bare.clone(),
            base: repo.base.clone(),
            tip: repo.tip.clone(),
        };
        // Still merged, but no longer the value the chunk read: the branch
        // moves after the chunk's last read, as its deletion is admitted.
        let budget = full_budget().on_deletion_admitted(move || mover.branch("b", &mover.tip));
        let spawned = SpawnedBranches::default();

        let first = prune_branches_chunk(
            &repo.bare,
            &HashSet::new(),
            &spawned,
            &HashSet::new(),
            &budget,
            2,
        )
        .unwrap();

        assert_eq!(
            first,
            PruneChunk {
                failed: 2,
                failed_names: vec!["a".into(), "b".into()],
                more: true,
                ..PruneChunk::default()
            }
        );
        assert!(repo.has_branch("a") && repo.has_branch("b") && repo.has_branch("c"));

        let excluded: HashSet<String> = first.failed_names.into_iter().collect();
        let second = prune_branches_chunk(
            &repo.bare,
            &HashSet::new(),
            &spawned,
            &excluded,
            &full_budget(),
            2,
        )
        .unwrap();

        assert_eq!(second, deleted(1));
        assert!(repo.has_branch("a") && repo.has_branch("b"));
        assert!(!repo.has_branch("c"));
    }

    #[test]
    fn unreadable_worktree_metadata_skips_the_whole_clone() {
        type Case = (&'static str, fn(&Path));
        let cases: [Case; 5] = [
            ("absent HEAD", |_| {}),
            ("unreadable HEAD", |wt| {
                std::fs::create_dir(wt.join("HEAD")).unwrap();
            }),
            ("unreadable rebase-merge", |wt| {
                std::fs::create_dir_all(wt.join("rebase-merge/head-name")).unwrap();
            }),
            ("unreadable rebase-apply", |wt| {
                std::fs::create_dir_all(wt.join("rebase-apply/head-name")).unwrap();
            }),
            ("unreadable BISECT_START", |wt| {
                std::fs::create_dir(wt.join("BISECT_START")).unwrap();
            }),
        ];
        for (label, damage) in cases {
            let dir = tempfile::tempdir().unwrap();
            let repo = PruneRepo::init(&dir.path().join("repo.git"));
            repo.branch("done", &repo.base);
            let wt = repo.registration("7");
            // The same damage to a worktree that is not an agent's workdir.
            damage(&repo.registration("feature"));
            if label != "absent HEAD" && label != "unreadable HEAD" {
                std::fs::write(wt.join("HEAD"), format!("{}\n", repo.tip)).unwrap();
            }
            damage(&wt);

            let result = prune(&repo, &[]);

            assert!(
                matches!(&result, Err(PruneSkip::Rule(reason)) if reason.contains("worktrees/7")),
                "{label}: {result:?}"
            );
            assert!(repo.has_branch("done"), "{label}");
        }
    }

    #[test]
    fn spent_budget_deletes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("done", &repo.base);
        let budget = full_budget();
        budget.force_expiry();

        let result = prune_branches_chunk(
            &repo.bare,
            &HashSet::new(),
            &SpawnedBranches::default(),
            &HashSet::new(),
            &budget,
            PRUNE_BRANCHES_CHUNK,
        );

        assert_eq!(result, Err(PruneSkip::Budget));
        assert!(repo.has_branch("done"));
    }

    #[test]
    fn budget_spent_before_deletion_admission_deletes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("done", &repo.base);
        let spawned = SpawnedBranches::default();
        let admitted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        // The budget runs out after the read-only work, before the deletion
        // phase takes the fence and re-reads the holds.
        let budget = full_budget();
        let budget = budget
            .clone()
            .before_deletion(move || budget.force_expiry())
            .on_deletion_admitted({
                let admitted = admitted.clone();
                move || {
                    admitted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
            });

        let result = prune_branches_chunk(
            &repo.bare,
            &HashSet::new(),
            &spawned,
            &HashSet::new(),
            &budget,
            PRUNE_BRANCHES_CHUNK,
        );

        assert_eq!(result, Err(PruneSkip::Budget));
        assert_eq!(admitted.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(repo.has_branch("done"));
        assert!(
            spawned.fence("repo").try_write().is_ok(),
            "the chunk released the fence"
        );
    }

    #[test]
    fn budget_spent_after_deletion_admission_lets_the_deletion_finish() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("done", &repo.base);
        let budget = full_budget();
        let budget = budget
            .clone()
            .on_deletion_admitted(move || budget.force_expiry());

        let result = prune_branches_chunk(
            &repo.bare,
            &HashSet::new(),
            &SpawnedBranches::default(),
            &HashSet::new(),
            &budget,
            PRUNE_BRANCHES_CHUNK,
        )
        .unwrap();

        assert!(budget.spent());
        assert_eq!(result, deleted(1));
        assert!(!repo.has_branch("done"));
    }

    #[test]
    fn branch_reachable_only_from_a_stale_feature_tracking_ref_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        let feature = repo.commit(Some(&repo.tip), "feature");
        repo.git(&["update-ref", "refs/remotes/origin/feature", &feature]);
        repo.branch("feature-copy", &feature);

        let result = prune(&repo, &[]).unwrap();

        assert_eq!(
            result,
            PruneChunk {
                kept_names: vec!["feature-copy".into()],
                ..PruneChunk::default()
            }
        );
        assert!(repo.has_branch("feature-copy"));
    }

    #[test]
    fn unusable_default_tracking_ref_makes_nothing_deletable() {
        type Case = (&'static str, fn(&PruneRepo));
        let cases: [Case; 6] = [
            ("origin/HEAD aimed at a local-only branch", |repo| {
                repo.branch("local-only", &repo.tip);
                repo.git(&[
                    "symbolic-ref",
                    "refs/remotes/origin/HEAD",
                    "refs/heads/local-only",
                ]);
            }),
            ("origin/HEAD aimed at a symbolic tracking ref", |repo| {
                repo.git(&[
                    "symbolic-ref",
                    "refs/remotes/origin/alias",
                    "refs/remotes/origin/main",
                ]);
                repo.git(&[
                    "symbolic-ref",
                    "refs/remotes/origin/HEAD",
                    "refs/remotes/origin/alias",
                ]);
            }),
            ("origin/HEAD missing", |repo| {
                repo.git(&["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
            }),
            ("origin/HEAD not symbolic", |repo| {
                repo.git(&[
                    "update-ref",
                    "--no-deref",
                    "refs/remotes/origin/HEAD",
                    &repo.tip,
                ]);
            }),
            ("origin/HEAD aimed at a missing ref", |repo| {
                repo.git(&[
                    "symbolic-ref",
                    "refs/remotes/origin/HEAD",
                    "refs/remotes/origin/gone",
                ]);
            }),
            // A default whose name is not UTF-8 (`é` as the byte 0xE9).
            ("origin/HEAD aimed at a non-UTF-8 ref", |repo| {
                let target: &[u8] = b"refs/remotes/origin/caf\xe9";
                assert!(repo.try_git_bytes(&[b"update-ref", target, repo.base.as_bytes()]));
                assert!(repo.try_git_bytes(&[
                    b"symbolic-ref",
                    b"refs/remotes/origin/HEAD",
                    target
                ]));
            }),
        ];
        for (label, setup) in cases {
            let dir = tempfile::tempdir().unwrap();
            let repo = PruneRepo::init(&dir.path().join("repo.git"));
            repo.branch("done", &repo.base);
            setup(&repo);

            let result = prune(&repo, &[]);

            assert!(
                matches!(&result, Err(PruneSkip::Rule(reason)) if reason.starts_with("default tracking ref")),
                "{label}: {result:?}"
            );
            assert!(repo.has_branch("done"), "{label}");
        }
    }

    #[test]
    fn checked_out_rebasing_bisecting_and_aliased_branches_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        let held = [
            "checked-out",
            "rebasing",
            "rebase-updating",
            "applying",
            "bisecting",
            "target",
        ];
        for name in held.iter().chain(&["done"]) {
            repo.branch(name, &repo.base);
        }
        let checkout = repo.workdir("1");
        repo.git(&["worktree", "add", checkout.to_str().unwrap(), "checked-out"]);
        assert!(repo.bare.join("worktrees/1/HEAD").is_file());
        let registration = |name: &str, head: &str, files: &[(&str, String)]| {
            let wt = repo.registration(name);
            std::fs::write(wt.join("HEAD"), head).unwrap();
            for (path, content) in files {
                std::fs::create_dir_all(wt.join(path).parent().unwrap()).unwrap();
                std::fs::write(wt.join(path), content).unwrap();
            }
        };
        let detached = format!("{}\n", repo.tip);
        registration(
            "2",
            &detached,
            &[
                ("rebase-merge/head-name", "refs/heads/rebasing\n".into()),
                (
                    "rebase-merge/update-refs",
                    format!("refs/heads/rebase-updating\n{0}\n{0}\n", repo.base),
                ),
            ],
        );
        registration(
            "3",
            &detached,
            &[("rebase-apply/head-name", "refs/heads/applying\n".into())],
        );
        registration("4", &detached, &[("BISECT_START", "bisecting\n".into())]);
        repo.git(&["symbolic-ref", "refs/heads/alias", "refs/heads/target"]);

        assert_eq!(prune(&repo, &[]).unwrap(), deleted(1));

        assert!(!repo.has_branch("done"));
        for name in held.iter().chain(&["alias", "main"]) {
            assert!(repo.has_branch(name), "{name} must survive");
        }
    }

    #[test]
    fn refs_named_in_other_encodings_do_not_stop_the_prune() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("done", &repo.base);
        repo.branch("target", &repo.base);
        // Names migrated from a Latin-1 repository: `é` as the byte 0xE9.
        let raw: [&[u8]; 3] = [
            b"refs/tags/caf\xe9",
            b"refs/heads/caf\xe9",
            b"refs/heads/al\xe9as",
        ];
        assert!(repo.try_git_bytes(&[b"update-ref", raw[0], repo.base.as_bytes()]));
        assert!(repo.try_git_bytes(&[b"update-ref", raw[1], repo.base.as_bytes()]));
        assert!(repo.try_git_bytes(&[b"symbolic-ref", raw[2], b"refs/heads/target"]));

        assert_eq!(prune(&repo, &[]).unwrap(), deleted(1));

        assert!(!repo.has_branch("done"));
        assert!(repo.has_branch("target"), "a symbolic ref holds its target");
        for name in raw {
            assert!(
                repo.try_git_bytes(&[b"rev-parse", b"--verify", b"--quiet", name]),
                "{} must survive",
                String::from_utf8_lossy(name)
            );
        }
    }

    #[test]
    fn only_a_registration_whose_checkout_is_provably_gone_stops_holding() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        let registration = |id: &str| repo.bare.join("worktrees").join(id);
        let agents = [
            ("1", "orphaned"),
            ("2", "locked"),
            ("3", "live"),
            ("4", "no-backlink"),
            ("5", "bad-backlink"),
            ("6", "relative-orphan"),
        ];
        for (id, name) in agents {
            repo.branch(name, &repo.base);
            repo.git(&["worktree", "add", repo.workdir(id).to_str().unwrap(), name]);
        }
        repo.git(&["worktree", "lock", repo.workdir("2").to_str().unwrap()]);
        // An orphan's removal unlinks the checkout and leaves its registration.
        for id in ["1", "2", "6"] {
            std::fs::remove_dir_all(repo.workdir(id)).unwrap();
        }
        // A live workdir whose backlink is missing or malformed keeps its branch
        // and its metadata.
        std::fs::remove_file(registration("4").join("gitdir")).unwrap();
        std::fs::write(registration("5").join("gitdir"), "").unwrap();
        // Only an absolute backlink proves that the checkout is gone.
        std::fs::write(
            registration("6").join("gitdir"),
            "../../../worktrees/repo/6/.git\n",
        )
        .unwrap();

        assert_eq!(prune(&repo, &[]).unwrap(), deleted(1));

        assert!(!repo.has_branch("orphaned"));
        for (_, name) in &agents[1..] {
            assert!(repo.has_branch(name), "{name} must survive");
        }
        for (id, name) in agents {
            assert!(registration(id).join("HEAD").is_file(), "{name}");
        }
        assert!(registration("5").join("index").is_file());
    }

    #[test]
    fn only_agent_workdirs_hold_branches() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        let elsewhere = dir.path().join("elsewhere");
        let others = [
            ("outside", elsewhere.join("7")),
            ("in-the-store", repo.bare.join("8")),
            ("other-bucket", dir.path().join("worktrees/other/9")),
            ("beside-the-workdirs", repo.workdir("feature")),
            ("padded-id", repo.workdir("010")),
            ("zero", repo.workdir("0")),
        ];
        for (name, path) in &others {
            repo.branch(name, &repo.base);
            repo.git(&["worktree", "add", path.to_str().unwrap(), name]);
        }
        // A symlink named like an agent's workdir leads to one of them.
        std::os::unix::fs::symlink(&elsewhere.join("7"), repo.workdir("11")).unwrap();
        // Untied to any workdir: no backlink, and none names it.
        repo.branch("untied", &repo.base);
        let untied = repo.bare.join("worktrees/12");
        std::fs::create_dir_all(&untied).unwrap();
        std::fs::write(untied.join("HEAD"), "ref: refs/heads/untied\n").unwrap();
        std::fs::create_dir_all(repo.bare.join("worktrees/no-head")).unwrap();
        repo.branch("agent", &repo.base);
        repo.git(&[
            "worktree",
            "add",
            repo.workdir("1").to_str().unwrap(),
            "agent",
        ]);

        assert_eq!(prune(&repo, &[]).unwrap(), deleted(7));

        assert!(repo.has_branch("agent"));
        for (name, path) in &others {
            assert!(!repo.has_branch(name), "{name}");
            assert!(path.join(".git").is_file(), "{name}");
        }

        // The whole bucket folder leads elsewhere.
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        let real = dir.path().join("real");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::create_dir_all(dir.path().join("worktrees")).unwrap();
        std::os::unix::fs::symlink(&real, dir.path().join("worktrees/repo")).unwrap();
        repo.branch("done", &repo.base);
        repo.git(&[
            "worktree",
            "add",
            repo.workdir("1").to_str().unwrap(),
            "done",
        ]);
        assert_eq!(prune(&repo, &[]).unwrap(), deleted(1));
    }

    #[test]
    fn tags_and_remote_tracking_refs_are_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("done", &repo.base);
        repo.git(&["update-ref", "refs/tags/v1", &repo.base]);
        repo.git(&["update-ref", "refs/remotes/origin/old", &repo.base]);
        repo.git(&["update-ref", "refs/remotes/upstream/done", &repo.base]);

        assert_eq!(prune(&repo, &[]).unwrap(), deleted(1));

        for name in [
            "refs/tags/v1",
            "refs/remotes/origin/old",
            "refs/remotes/upstream/done",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ] {
            assert!(repo.has_ref(name), "{name} must survive");
        }
    }

    #[test]
    fn active_spawn_registration_keeps_its_branch_through_the_quarantine() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("spawning", &repo.base);
        repo.branch("done", &repo.base);
        let spawned = SpawnedBranches::default();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let registration = runtime.block_on(spawned.register("repo", "spawning"));
        let run = || {
            prune_branches_chunk(
                &repo.bare,
                &HashSet::new(),
                &spawned,
                &HashSet::new(),
                &full_budget(),
                PRUNE_BRANCHES_CHUNK,
            )
            .unwrap()
        };

        assert_eq!(
            run(),
            PruneChunk {
                deleted: 1,
                kept_names: vec!["spawning".into()],
                ..PruneChunk::default()
            }
        );
        drop(registration);
        assert_eq!(
            run(),
            PruneChunk {
                kept_names: vec!["spawning".into()],
                ..PruneChunk::default()
            }
        );
        assert!(repo.has_branch("spawning"));
    }

    #[test]
    fn spawn_registered_from_the_pre_deletion_hook_keeps_its_branch() {
        let dir = tempfile::tempdir().unwrap();
        let repo = PruneRepo::init(&dir.path().join("repo.git"));
        repo.branch("late", &repo.base);
        repo.branch("done", &repo.base);
        let spawned = SpawnedBranches::default();
        let held = Arc::new(std::sync::Mutex::new(None));
        let budget = full_budget().before_deletion({
            let spawned = spawned.clone();
            let held = held.clone();
            move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .build()
                    .unwrap();
                *held.lock().unwrap() = Some(runtime.block_on(spawned.register("repo", "late")));
            }
        });

        let result = prune_branches_chunk(
            &repo.bare,
            &HashSet::new(),
            &spawned,
            &HashSet::new(),
            &budget,
            PRUNE_BRANCHES_CHUNK,
        )
        .unwrap();

        assert!(held.lock().unwrap().is_some());
        assert_eq!(
            result,
            PruneChunk {
                deleted: 1,
                kept_names: vec!["late".into()],
                ..PruneChunk::default()
            }
        );
        assert!(repo.has_branch("late"));
        assert!(!repo.has_branch("done"));
    }

    #[tokio::test]
    async fn spawn_quarantine_ends_an_hour_after_the_last_registration_drops() {
        let minutes = |n: u64| Duration::from_secs(60 * n);
        let spawned = SpawnedBranches::default();
        let first = spawned.register("repo", "b").await;
        let second = spawned.register("repo", "b").await;
        let now = Instant::now();
        assert!(spawned.excluded("repo", now + minutes(120)).contains("b"));
        assert!(spawned.excluded("other", now).is_empty());
        drop(first);
        assert!(
            spawned.excluded("repo", now + minutes(120)).contains("b"),
            "a second registration still holds the branch"
        );

        let before = Instant::now();
        drop(second);
        let after = Instant::now();

        assert!(spawned.excluded("repo", before + minutes(59)).contains("b"));
        assert!(!spawned.excluded("repo", after + minutes(61)).contains("b"));
    }

    #[tokio::test]
    async fn spawn_registration_waits_for_a_running_deletion_phase() {
        let spawned = SpawnedBranches::default();
        let fence = spawned.fence("repo");
        let deleting = fence.write().await;
        let mut registering = Box::pin(spawned.register("repo", "b"));
        assert!(futures_util::poll!(registering.as_mut()).is_pending());
        assert!(spawned.excluded("repo", Instant::now()).is_empty());
        drop(deleting);
        let _registration = registering.await;
        assert!(spawned.excluded("repo", Instant::now()).contains("b"));
    }
}

#[cfg(test)]
mod preparation_tests {
    use super::*;
    #[test]
    fn progress_is_monotonic_and_resets_even_on_unwind() {
        let (progress, rx) = tokio::sync::watch::channel(RepoProgress::default());
        let p = Preparation {
            control: git_transport::OperationControl {
                deadline: std::time::Instant::now() + std::time::Duration::from_secs(10),
                cancelled: vec![],
                progress: None,
            },
            progress,
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let (control, _guard) = p.operation(SpawnProgressPhase::Cloning);
            assert!(rx.borrow().active);
            assert_eq!(rx.borrow().percent, None);
            let sink = control.progress.unwrap();
            sink(50);
            sink(20);
            assert_eq!(rx.borrow().percent, Some(50));
            panic!("exercise guard cleanup");
        }));
        assert!(result.is_err());
        assert!(!rx.borrow().active);
        assert_eq!(rx.borrow().percent, None);
    }
}

/// Bare clones for branch-prune tests.
#[cfg(test)]
pub(crate) mod prune_fixture {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// A bare clone whose `refs/remotes/origin/HEAD` names
    /// `refs/remotes/origin/main` at `tip`, a child of `base`. `HEAD` names
    /// `refs/heads/main`, also at `tip`.
    pub(crate) struct PruneRepo {
        pub bare: PathBuf,
        pub base: String,
        pub tip: String,
    }

    fn git_command(bare: Option<&Path>) -> Command {
        let mut cmd = Command::new("git");
        if let Some(bare) = bare {
            let mut git_dir = std::ffi::OsString::from("--git-dir=");
            git_dir.push(bare);
            cmd.arg(git_dir);
        }
        cmd.env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_AUTHOR_DATE", "1700000000 +0000")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_DATE", "1700000000 +0000");
        cmd
    }

    impl PruneRepo {
        pub(crate) fn init(bare: &Path) -> Self {
            let out = git_command(None)
                .args(["init", "--bare", "-q"])
                .arg(bare)
                .output()
                .unwrap();
            assert!(out.status.success(), "{out:?}");
            let mut repo = Self {
                bare: bare.to_owned(),
                base: String::new(),
                tip: String::new(),
            };
            repo.git(&["symbolic-ref", "HEAD", "refs/heads/main"]);
            repo.base = repo.commit(None, "base");
            repo.tip = repo.commit(Some(&repo.base.clone()), "tip");
            repo.branch("main", &repo.tip);
            repo.git(&["update-ref", "refs/remotes/origin/main", &repo.tip]);
            repo.git(&[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ]);
            repo
        }

        pub(crate) fn try_git(&self, args: &[&str]) -> bool {
            git_command(Some(&self.bare))
                .args(args)
                .output()
                .unwrap()
                .status
                .success()
        }

        /// `args` may hold ref names that are not UTF-8.
        pub(crate) fn try_git_bytes(&self, args: &[&[u8]]) -> bool {
            use std::os::unix::ffi::OsStrExt;
            git_command(Some(&self.bare))
                .args(args.iter().map(|arg| std::ffi::OsStr::from_bytes(arg)))
                .output()
                .unwrap()
                .status
                .success()
        }

        pub(crate) fn git(&self, args: &[&str]) -> String {
            let out = git_command(Some(&self.bare)).args(args).output().unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        }

        /// A commit with an empty tree, distinct by `message`.
        pub(crate) fn commit(&self, parent: Option<&str>, message: &str) -> String {
            let tree = self.git(&["mktree"]);
            let mut args = vec!["commit-tree", tree.as_str(), "-m", message];
            if let Some(parent) = parent {
                args.extend(["-p", parent]);
            }
            self.git(&args)
        }

        pub(crate) fn branch(&self, name: &str, oid: &str) {
            self.git(&["update-ref", &format!("refs/heads/{name}"), oid]);
        }

        /// Where agent `id`'s workdir on this store goes.
        pub(crate) fn workdir(&self, id: &str) -> PathBuf {
            super::worktrees_root(self.bare.parent().unwrap())
                .join(self.bare.file_stem().unwrap())
                .join(id)
        }

        /// A workdir folder and its registration, each naming the other.
        /// Returns the registration, which has no `HEAD` yet.
        pub(crate) fn registration(&self, id: &str) -> PathBuf {
            let (dir, link) = (
                self.bare.join("worktrees").join(id),
                self.workdir(id).join(".git"),
            );
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::fs::write(&link, format!("gitdir: {}\n", dir.display())).unwrap();
            std::fs::write(dir.join("gitdir"), format!("{}\n", link.display())).unwrap();
            dir
        }

        /// Whether `name` exists, symbolic or direct, loose or packed.
        pub(crate) fn has_ref(&self, name: &str) -> bool {
            self.git(&["for-each-ref", "--format=%(refname)", name])
                .lines()
                .any(|listed| listed == name)
        }

        pub(crate) fn has_branch(&self, name: &str) -> bool {
            self.has_ref(&format!("refs/heads/{name}"))
        }
    }
}
