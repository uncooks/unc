//! Bare-clone management for git repositories.
//!
//! Repository stores use an opaque physical bucket bound to a verified forge
//! owner. Transport uses the exact verified URL, not the bucket's spelling.

mod endpoint;
mod ssh_host_pins;
mod store;

pub use ssh_host_pins::SshHostPins;

pub use endpoint::{effective_git_endpoint, RepoBinding, RepoOwner};
pub use store::{
    LegacyPreflightResult, PartialUnlinkProof, RepoLayout, RepoStore, ResolvedRepo,
    StoreOwnerMarker,
};

use crate::safe_remove::PassPinnedRoots;
use crate::timing::{DeadlineCommand, LOCAL_GIT_TIMEOUT};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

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

// Compatibility URL parser for legacy helpers; invalid endpoints never reach Git.
fn clean_url(repo_url: &str) -> String {
    effective_git_endpoint(repo_url).unwrap_or_default()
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

/// The `remote.origin.url` a bare clone records, `None` when it has none or
/// git cannot read it.
pub(crate) fn bare_origin_url(bare_path: &Path) -> Option<String> {
    git_config_get(bare_path, "remote.origin.url")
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
    ensure_bare_clone_at(
        repos_dir,
        None,
        repo_url,
        git_token,
        auth_scheme,
        policy,
        None,
    )
}

fn ensure_bare_clone_at(
    repos_dir: &Path,
    pinned: Option<&crate::safe_remove::PinnedRoot>,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    policy: git_transport::RetryPolicy,
    preparation: Option<&Preparation>,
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
    let operation = preparation.map(|p| p.operation(SpawnProgressPhase::Cloning));
    let clone_result = git_transport::clone_bare_controlled(
        &bare_path,
        &remote_url(repo_url, git_token),
        &credential,
        policy,
        operation.as_ref().map(|(control, _)| control),
    )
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
    //   * the persisted remote URL is the credential-free `clean_url` form
    //     every pre-existing clone is normalised to.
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
        None,
    )
}

/// Prepare a clone using the same path authority as the command's admitted root.
pub fn ensure_bare_clone_observed(
    repos_dir: &Path,
    pinned: Option<&crate::safe_remove::PinnedRoot>,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    policy: git_transport::RetryPolicy,
    preparation: &Preparation,
) -> Result<PathBuf, WorktreeCliError> {
    let descriptor = pinned.map(|root| root.descriptor_path());
    ensure_bare_clone_at(
        descriptor.as_deref().unwrap_or(repos_dir),
        pinned,
        repo_url,
        git_token,
        auth_scheme,
        policy,
        Some(preparation),
    )
}

pub fn fetch_bare_repo_observed(
    bare_path: &Path,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    policy: git_transport::RetryPolicy,
    preparation: &Preparation,
) -> Result<(), WorktreeCliError> {
    let (control, _guard) = preparation.operation(SpawnProgressPhase::Fetching);
    git_transport::fetch_controlled(
        bare_path,
        &remote_url(repo_url, git_token),
        &git_transport::Credential::from_token(git_token, auth_scheme),
        policy,
        Some(&control),
    )
    .result
}

/// Prove the requested creation commit is fetchable from this target remote.
pub fn fetch_start_point_observed(
    bare_path: &Path,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    sha: &str,
    preparation: &Preparation,
) -> Result<String, WorktreeCliError> {
    let (control, _guard) = preparation.operation(SpawnProgressPhase::Fetching);
    git_transport::fetch_start_point_controlled(
        bare_path,
        &remote_url(repo_url, git_token),
        &git_transport::Credential::from_token(git_token, auth_scheme),
        sha,
        git_transport::SPAWN_NETWORK_RETRY,
        Some(&control),
    )
}

/// The URL a network operation uses: credential-free, and with the `.git`
/// suffix forges expect when a token authenticates it. Local paths pass
/// through unchanged.
fn remote_url(repo_url: &str, git_token: &str) -> String {
    if !repo_url.contains("://") {
        return repo_url.to_string();
    }
    let mut url = clean_url(repo_url);
    if !git_token.is_empty() && !url.ends_with(".git") {
        url.push_str(".git");
    }
    url
}

/// Fetch latest refs from origin into `refs/remotes/origin/*`, pruning
/// deleted branches. The token stays in runtime memory: see
/// [`git_transport`]. Retries transient network failures; auth and
/// certificate errors return immediately.
pub fn fetch_bare_repo(
    bare_path: &Path,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    policy: git_transport::RetryPolicy,
) -> Result<(), WorktreeCliError> {
    if git_token.is_empty() {
        tracing::warn!(
            repo_url,
            "git_token is empty — fetch will use unauthenticated URL"
        );
    }
    git_transport::fetch(
        bare_path,
        &remote_url(repo_url, git_token),
        &git_transport::Credential::from_token(git_token, auth_scheme),
        policy,
    )
    .result
}

pub(crate) fn fetch_bare_with_warnings(
    bare_path: &Path,
    url: &str,
    token: &str,
    auth: Option<crate::types::GitAuthScheme>,
    branch: Option<&str>,
    deadline: Option<git_transport::FetchDeadline>,
) -> Result<Vec<git_transport::FetchWarning>, WorktreeCliError> {
    git_transport::fetch_with_warnings(
        bare_path,
        &remote_url(url, token),
        &git_transport::Credential::from_token(token, auth),
        branch,
        git_transport::NETWORK_RETRY,
        deadline,
    )
    .result
}

/// Authenticated deadline-bound fetch, retaining full-fetch behavior when no branch is selected.
pub fn fetch_bare_bounded(
    bare_path: &Path,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    branch: Option<&str>,
    deadline: git_transport::FetchDeadline,
) -> Result<(), WorktreeCliError> {
    git_transport::fetch_bounded(
        bare_path,
        &remote_url(repo_url, git_token),
        &git_transport::Credential::from_token(git_token, auth_scheme),
        branch,
        git_transport::NETWORK_RETRY,
        deadline,
    )
    .result
}

/// Fetch one remote branch into its origin-tracking ref without tags or local-ref maintenance.
pub fn fetch_bare_branch(
    bare_path: &Path,
    repo_url: &str,
    git_token: &str,
    auth_scheme: Option<crate::types::GitAuthScheme>,
    branch: &str,
    policy: git_transport::RetryPolicy,
) -> Result<(), WorktreeCliError> {
    git_transport::fetch_branch(
        bare_path,
        &remote_url(repo_url, git_token),
        &git_transport::Credential::from_token(git_token, auth_scheme),
        branch,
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

impl PushTarget {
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
        normalize_bare_config(&path, &self.url)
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
    /// A token push to the project's https (or local/public) remote.
    pub fn token(
        repo_url: &str,
        git_token: &str,
        auth_scheme: Option<crate::types::GitAuthScheme>,
    ) -> Self {
        Self {
            url: remote_url(repo_url, git_token),
            credential: git_transport::Credential::from_token(git_token, auth_scheme),
        }
    }

    /// Keep the credential-free URL fixed while replacing a push token.
    pub fn with_token(
        &self,
        token: &str,
        auth_scheme: Option<crate::types::GitAuthScheme>,
    ) -> Self {
        Self {
            url: self.url.clone(),
            credential: git_transport::Credential::from_token(token, auth_scheme),
        }
    }

    /// An SSH push with a user-supplied private key held in memory, to the
    /// `git@host:path.git` form of the project's https URL.
    pub fn ssh(repo_url: &str, ssh_private_key: &str) -> Result<Self, WorktreeCliError> {
        Ok(Self::ssh_url(&https_to_ssh_url(repo_url)?, ssh_private_key))
    }

    /// An SSH push to an explicit `ssh://` or scp-style URL.
    pub fn ssh_url(ssh_url: &str, ssh_private_key: &str) -> Self {
        Self {
            url: ssh_url.to_string(),
            credential: git_transport::Credential::SshKey(ssh_private_key.into()),
        }
    }
}

/// Push `refs/heads/<branch>` to origin with a lease.
///
/// A best-effort pre-fetch (wildcard refspec + prune) brings tracking refs in
/// sync first. Unpinned, the lease is `refs/remotes/origin/<branch>`: the push
/// fails if the remote moved since. An absent tracking ref (branch new, or
/// deleted remotely, e.g. delete-on-merge) lets the push recreate it. Pinned,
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
    git_transport::push_branch(
        bare_path,
        &target.url,
        &target.credential,
        branch,
        pin,
        expected_remote_head_sha,
        already_landed_proof_sha,
        merge_check_base,
        git_transport::NETWORK_RETRY,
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
// [`PushTarget::ssh`].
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
/// One definition, because three separate invariants rest on the layout being
/// identical everywhere: the teardown containment guard
/// ([`crate::worktree::ensure_within_worktrees_root`]), `ListWorktrees`
/// enumeration (which is how the control plane's sweeper finds leaks), and the
/// producers below. A second hardcoded `"worktrees"` literal that drifts is a
/// directory that can be created but never enumerated or reclaimed.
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
/// Enforcement point, deliberately: the `SpawnAgent` **ack path**, which is
/// where a wire-supplied repo URL first becomes a directory. [`worktree_dir_for`]
/// itself still takes a raw URL — every other caller (`RemoveWorktree`,
/// `PurgeAgentSession`, `GitPush`) bounds its result some other way
/// (`ensure_within_worktrees_root`, the `<claude-config>/projects/` assert),
/// so this is not a universal gate and should not be read as one.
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
        let lock = {
            let mut map = self.inner.lock().await;
            map.entry(bucket.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        lock.lock_owned().await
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
    fn remote_url_is_credential_free_with_git_suffix_for_tokens() {
        assert_eq!(
            remote_url("https://old-user:old-tok@github.com/owner/repo", "tok"),
            "https://github.com/owner/repo.git"
        );
        assert_eq!(
            remote_url("https://github.com/owner/repo.git", "tok"),
            "https://github.com/owner/repo.git"
        );
        assert_eq!(
            remote_url("https://github.com/owner/repo", ""),
            "https://github.com/owner/repo"
        );
        assert_eq!(remote_url("/srv/repo.git", "tok"), "/srv/repo.git");
    }

    #[test]
    fn clean_url_strips_token() {
        assert_eq!(
            clean_url("https://x-access-token:tok@github.com/owner/repo.git"),
            "https://github.com/owner/repo.git"
        );
    }

    #[test]
    fn clean_url_passthrough() {
        assert_eq!(
            clean_url("https://github.com/owner/repo"),
            "https://github.com/owner/repo"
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

    /// The scratch workspace shares the `worktrees` root with real worktrees —
    /// that containment is what teardown (`ensure_within_worktrees_root`) and
    /// the orphan sweeper (`ListWorktrees`) both depend on.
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
    /// teardown guard and `ListWorktrees` use — a drifted literal is a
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
