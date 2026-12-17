//! Credentialed git network operations: clone, fetch and push.
//!
//! This module is the only runtime code that hands a forge credential to git.
//! It runs every network operation in-process through libgit2, so:
//!
//! - no `git`, `ssh` or `ssh-agent` child process exists while a credential is
//!   in use, and nothing credential-bearing reaches any argv or environ;
//! - libgit2 runs no hooks, no credential helpers and reads no ssh config, so
//!   the agent-writable bare clone config and `~/.gitconfig`/`~/.ssh/config`
//!   cannot execute code inside the operation;
//! - the proxy comes from the runtime's own environment, never from git
//!   config, and TLS verification is libgit2's own (`http.sslVerify` is not
//!   read);
//! - verified HTTPS uses a no-redirect smart subtransport bound to the exact
//!   Git route; libgit2's SSH credential callback requires a matching host key
//!   and hands the private key to libssh2 at most once per attempt;
//! - an anonymous remote whose URL comes back rewritten (agent-planted
//!   `url.*.insteadOf` / `pushInsteadOf`) fails the operation;
//! - a push updates exactly `refs/heads/<branch>`, with the remote's current
//!   value checked against the lease in `push_negotiation`.
//!
//! The credential lives in runtime memory; [`crate::process_hardening`] keeps
//! that memory away from same-UID processes. A same-UID process can still
//! rewrite any object or ref in the shared bare clone, including another
//! agent's branch, and a later push of that branch publishes the result.

use std::cell::{Cell, RefCell};
use std::path::Path;
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use git2::{
    AutotagOption, CertificateCheckStatus, Cred, CredentialType, ErrorClass, ErrorCode,
    FetchOptions, FetchPrune, Oid, ProxyOptions, PushOptions, RemoteCallbacks, RemoteRedirect,
    Repository,
};

use crate::types::WorktreeCliError;

mod https;
pub mod ref_heal;

/// Cooperative bounds and observation for a repository preparation operation.
#[derive(Clone)]
pub struct OperationControl {
    pub deadline: std::time::Instant,
    pub cancelled: Vec<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    pub progress: Option<std::sync::Arc<dyn Fn(u8) + Send + Sync>>,
}

impl OperationControl {
    /// True once any cancellation flag (stop, spawn abort) is set. The
    /// deadline plays no part.
    fn cancelled(&self) -> bool {
        self.cancelled
            .iter()
            .any(|cancel| cancel.load(std::sync::atomic::Ordering::SeqCst))
    }
    pub(crate) fn active(&self) -> bool {
        !self.cancelled() && !deadline_forced_expired() && std::time::Instant::now() < self.deadline
    }
    fn check(&self) -> Result<(), git2::Error> {
        if self.active() {
            Ok(())
        } else {
            Err(git2::Error::from_str(
                "repository preparation cancelled or deadline elapsed",
            ))
        }
    }
}

/// Whether a fetch callback lets libgit2 go on. Until the indexer resolves
/// deltas, the deadline and the control (cancellation and its deadline) bound
/// the attempt; from then on only cancellation stops it.
fn may_continue(
    indexing: bool,
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
) -> bool {
    if indexing {
        !control.is_some_and(OperationControl::cancelled)
    } else {
        deadline.is_none_or(FetchDeadline::active) && control.is_none_or(OperationControl::active)
    }
}

/// Test seams for the fetch callbacks. libgit2 runs callbacks on the thread
/// that called the fetch, so a test that calls a fetch directly controls them
/// through these thread-locals.
#[cfg(test)]
pub(crate) mod seams {
    use std::cell::{Cell, RefCell};

    pub(crate) type TransferHook = Box<dyn FnMut(&git2::Progress<'_>)>;

    thread_local! {
        /// Every `FetchDeadline` and `OperationControl` deadline reads as
        /// elapsed while set.
        pub(crate) static DEADLINE_EXPIRED: Cell<bool> = const { Cell::new(false) };
        /// Called with the stats at the start of each fetch transfer-progress
        /// callback.
        pub(crate) static TRANSFER_PROGRESS: RefCell<Option<TransferHook>> =
            const { RefCell::new(None) };
        /// Runtime environment variables `env_first` reads from here instead
        /// of the process environment: `Some` sets one, `None` unsets it.
        /// Names not listed come from the process environment.
        pub(crate) static ENV: RefCell<Vec<(&'static str, Option<String>)>> =
            const { RefCell::new(Vec::new()) };
    }

    pub(super) fn observe_transfer(stats: &git2::Progress<'_>) {
        TRANSFER_PROGRESS.with(|hook| {
            if let Some(hook) = hook.borrow_mut().as_mut() {
                hook(stats);
            }
        });
    }

    /// The overridden value of `name`, or `None` when the test left it to
    /// the process environment.
    pub(super) fn env_override(name: &str) -> Option<Option<String>> {
        ENV.with(|env| {
            env.borrow()
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.clone())
        })
    }
}

#[cfg(test)]
fn deadline_forced_expired() -> bool {
    seams::DEADLINE_EXPIRED.with(Cell::get)
}

#[cfg(not(test))]
fn deadline_forced_expired() -> bool {
    false
}

fn transfer_percent(received: usize, objects: usize, indexed: usize, deltas: usize) -> Option<u8> {
    let total = objects.saturating_add(deltas);
    (total > 0)
        .then(|| ((received.saturating_add(indexed) as u128 * 100 / total as u128).min(100)) as u8)
}

/// Stable marker for a second credential callback after sending a token.
pub(crate) const TOKEN_REJECTED_MESSAGE: &str =
    "authentication failed: the forge rejected the token";

/// Non-secret credential callbacks (libssh2 asks for a username first) allowed
/// per attempt before the callback gives up.
const MAX_USERNAME_REQUESTS: u32 = 4;

/// A forge credential. `Debug` never prints the secret.
pub enum Credential {
    None,
    Token {
        token: crate::kbs::SecretString,
        auth_scheme: crate::types::GitAuthScheme,
    },
    SshKey(crate::kbs::SecretString),
    Verified(VerifiedCredential),
}

pub struct VerifiedCredential {
    endpoint: String,
    credential: Box<Credential>,
    check: AttemptCheck,
}

enum AttemptCheck {
    Local,
    Provider {
        binding: crate::repo::RepoBinding,
        read: crate::types::RepoProbeCredential,
        ca: Option<std::path::PathBuf>,
        shared_write_token: bool,
    },
    Ssh {
        host: String,
        fingerprints: Vec<[u8; 32]>,
        verify_store: crate::repo::VerifyPushStore,
    },
}

impl Credential {
    pub(crate) fn for_repository(
        binding: &crate::repo::RepoBinding,
        token: &str,
        auth: Option<crate::types::GitAuthScheme>,
        probe: Option<&crate::types::RepoProbeCredential>,
        ca: Option<&Path>,
    ) -> Result<Self, WorktreeCliError> {
        let invalid = || {
            WorktreeCliError::CommandFailed(
                "verified Git route requires an authorized repository probe credential".into(),
            )
        };
        let check = if binding.owner().forge_origin == "local" {
            if !token.is_empty() || probe.is_some() {
                return Err(invalid());
            }
            AttemptCheck::Local
        } else {
            let auth = auth
                .filter(|auth| auth.matches_provider(binding.owner().provider))
                .ok_or_else(invalid)?;
            if token.is_empty() {
                return Err(invalid());
            }
            let read = probe
                .cloned()
                .unwrap_or_else(|| crate::types::RepoProbeCredential {
                    git_token: token.into(),
                    auth_scheme: auth,
                });
            if read.git_token.is_empty()
                || !read.auth_scheme.matches_provider(binding.owner().provider)
            {
                return Err(invalid());
            }
            let ca = ca.map(Path::to_path_buf);
            #[cfg(test)]
            let ca = ca.or_else(|| {
                (origin_of(binding.endpoint())?.host == "localhost").then(test_forge::test_ca_path)
            });
            AttemptCheck::Provider {
                binding: binding.clone(),
                read,
                ca,
                shared_write_token: probe.is_none(),
            }
        };
        Ok(Self::Verified(VerifiedCredential {
            endpoint: binding.endpoint().to_owned(),
            credential: Box::new(Self::from_token(token, auth)),
            check,
        }))
    }

    pub(crate) fn ssh_pinned(
        endpoint: &str,
        key: &str,
        pins: &crate::repo::SshHostPins,
        verify_store: crate::repo::VerifyPushStore,
    ) -> Result<Self, WorktreeCliError> {
        let origin = origin_of(endpoint)
            .filter(|o| o.scheme == "ssh")
            .ok_or_else(|| WorktreeCliError::CommandFailed("invalid verified SSH route".into()))?;
        let port = origin.port.unwrap_or(22);
        let fingerprints = pins
            .for_authority(&format!("{}:{port}", origin.host))
            .ok_or_else(|| {
                WorktreeCliError::CommandFailed(
                    "no SSH host-key pins for the verified host and port".into(),
                )
            })?;
        Ok(Self::Verified(VerifiedCredential {
            endpoint: endpoint.into(),
            credential: Box::new(Self::SshKey(key.into())),
            check: AttemptCheck::Ssh {
                host: origin.host,
                fingerprints: fingerprints.to_vec(),
                verify_store,
            },
        }))
    }

    pub(crate) fn is_pinned_ssh(&self) -> bool {
        matches!(
            self,
            Self::Verified(VerifiedCredential {
                check: AttemptCheck::Ssh { .. },
                ..
            })
        )
    }

    fn verify_attempt(
        &self,
        endpoint: &str,
        deadline: Option<FetchDeadline>,
        control: Option<&OperationControl>,
    ) -> Result<(), git2::Error> {
        let Self::Verified(verified) = self else {
            return Ok(());
        };
        if verified.endpoint != endpoint {
            return Err(policy_error("Git route does not match verified endpoint"));
        }
        let mut budget = Duration::from_secs(10);
        if let Some(deadline) = deadline {
            deadline.check_git()?;
            budget = budget.min(deadline.remaining());
        }
        if let Some(control) = control {
            control.check()?;
            budget = budget.min(control.deadline.saturating_duration_since(Instant::now()));
        }
        match &verified.check {
            AttemptCheck::Local => {}
            AttemptCheck::Provider {
                binding,
                read,
                ca,
                shared_write_token,
            } => {
                crate::provider::verify_git_repository(
                    binding,
                    read.git_token.clone(),
                    read.auth_scheme,
                    ca.as_deref(),
                    budget,
                    *shared_write_token,
                    control,
                )?;
            }
            AttemptCheck::Ssh { verify_store, .. } => {
                verify_store().map_err(|_| {
                    policy_error("verified SSH checkout or store no longer matches")
                })?;
            }
        }
        if let Some(deadline) = deadline {
            deadline.check_git()?;
        }
        if let Some(control) = control {
            control.check()?;
        }
        Ok(())
    }

    /// A project token; empty means a public or local remote.
    pub fn from_token(token: &str, auth_scheme: Option<crate::types::GitAuthScheme>) -> Self {
        if token.is_empty() {
            Credential::None
        } else {
            Credential::Token {
                token: token.into(),
                auth_scheme: auth_scheme.expect("nonempty git token requires auth scheme"),
            }
        }
    }
}

impl std::fmt::Debug for Credential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Credential::None => "Credential::None",
            Credential::Token { .. } => "Credential::Token(<redacted>)",
            Credential::SshKey(_) => "Credential::SshKey(<redacted>)",
            Credential::Verified(_) => "Credential::Verified(<redacted>)",
        })
    }
}

/// How many times a network operation is attempted, and the waits between.
#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    pub attempts: u32,
    pub backoffs: &'static [Duration],
}

/// The policy the runtime uses: 3 attempts, 1s then 3s apart.
pub const NETWORK_RETRY: RetryPolicy = RetryPolicy {
    attempts: 3,
    backoffs: &[Duration::from_secs(1), Duration::from_secs(3)],
};

pub const GIT_NETWORK_OPERATION_TIMEOUT: Duration = Duration::from_secs(120);
pub const GIT_CLONE_OPERATION_TIMEOUT: Duration = Duration::from_secs(300);

// libgit2 cancellation is cooperative: progress callbacks and retry boundaries
// check the budget. push_transfer_progress/pack_progress cannot abort in git2;
// the 5s socket timeout bounds a dead peer between abortable callbacks.
fn default_deadline(
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
    budget: Duration,
) -> Option<FetchDeadline> {
    deadline.or_else(|| {
        control
            .is_none()
            .then(|| FetchDeadline(Instant::now() + budget))
    })
}

pub const FETCH_EXECUTION_BUDGET: Duration = Duration::from_secs(15);
pub const SOCKET_TIMEOUT_MS: i32 = 5_000;

/// Initialize libgit2's process globals before runtime threads start. Every
/// transport entry also crosses this once barrier before constructing a
/// libgit2 socket or libssh2 session.
///
/// Besides the socket caps it turns on gitdir fsync: libgit2 otherwise renames
/// `<ref>.lock` over a ref without syncing it, and a VM killed before
/// writeback leaves that ref empty. libgit2 reads the option when a repository
/// opens its refdb, so it is set before any repository is opened.
pub fn init_libgit2() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| {
        // SAFETY: no transport can read these process globals before this barrier.
        // libgit2 forwards the server timeout to libssh2_session_set_timeout.
        unsafe {
            git2::opts::set_server_connect_timeout_in_milliseconds(SOCKET_TIMEOUT_MS)
                .expect("libgit2 connect timeout");
            git2::opts::set_server_timeout_in_milliseconds(SOCKET_TIMEOUT_MS)
                .expect("libgit2 server timeout");
        }
        libgit2_sys::init();
        https::register();
        // SAFETY: as above; git2 0.21 has no wrapper for this option, which
        // takes a single `int`.
        let status = unsafe {
            libgit2_sys::git_libgit2_opts(
                libgit2_sys::GIT_OPT_ENABLE_FSYNC_GITDIR as std::ffi::c_int,
                1 as std::ffi::c_int,
            )
        };
        assert_eq!(status, 0, "libgit2 gitdir fsync");
        FSYNC_GITDIR.store(true, std::sync::atomic::Ordering::Release);
    });
}

/// libgit2 has no getter for gitdir fsync; this records that [`init_libgit2`]
/// set it.
static FSYNC_GITDIR: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn fsync_gitdir_enabled() -> bool {
    FSYNC_GITDIR.load(std::sync::atomic::Ordering::Acquire)
}

/// Flush a worktree's index after a libgit2 checkout or reset wrote it.
/// libgit2's index writer ignores the gitdir fsync option, and an index left
/// empty by a VM kill breaks every git command in that worktree.
pub fn sync_index(repo: &Repository) -> std::io::Result<()> {
    let path = repo.path().join("index");
    std::fs::File::open(&path)?.sync_all()?;
    std::fs::File::open(repo.path())?.sync_all()
}

#[derive(Clone, Copy)]
pub struct FetchDeadline(Instant);

impl FetchDeadline {
    pub fn from_unix_ms(deadline_ms: u64) -> Self {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let remaining = Duration::from_millis(deadline_ms.saturating_sub(now_ms as u64));
        Self(Instant::now() + remaining.min(FETCH_EXECUTION_BUDGET))
    }

    pub fn remaining(self) -> Duration {
        self.0.saturating_duration_since(Instant::now())
    }

    pub fn check(self) -> Result<(), WorktreeCliError> {
        if self.elapsed() {
            Err(Self::error())
        } else {
            Ok(())
        }
    }

    fn elapsed(self) -> bool {
        deadline_forced_expired() || self.remaining().is_zero()
    }

    pub fn error() -> WorktreeCliError {
        WorktreeCliError::Transport {
            message: "FetchRepo execution deadline elapsed".into(),
            transient: true,
        }
    }

    fn check_git(self) -> Result<(), git2::Error> {
        self.check().map_err(|_| {
            git2::Error::new(
                ErrorCode::Timeout,
                ErrorClass::Net,
                "FetchRepo execution deadline elapsed",
            )
        })
    }

    fn active(self) -> bool {
        !self.elapsed()
    }
}

/// Spawn runs after the command ACK and can tolerate a longer network retry.
pub const SPAWN_NETWORK_RETRY: RetryPolicy = RetryPolicy {
    attempts: 4,
    backoffs: &[
        Duration::from_secs(1),
        Duration::from_secs(3),
        Duration::from_secs(6),
    ],
};

/// An operation's outcome plus how many attempts it took.
#[derive(Debug)]
pub struct Attempted<T> {
    pub result: Result<T, WorktreeCliError>,
    pub attempts: u32,
}

// ---------------------------------------------------------------------------
// Endpoint / origin binding
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct Origin {
    scheme: String,
    host: String,
    port: Option<u16>,
}

/// Scheme, host and port of a remote URL. Handles scp-style `user@host:path`
/// as `ssh`. Local paths and `file://` have no origin.
fn origin_of(url: &str) -> Option<Origin> {
    if let Ok(parsed) = url::Url::parse(url) {
        let scheme = parsed.scheme().to_ascii_lowercase();
        if scheme == "file" {
            return None;
        }
        let host = parsed.host_str()?.to_ascii_lowercase();
        let host =
            crate::kbs::envelope::git_origin_host(&scheme, &host, parsed.port_or_known_default())
                .to_owned();
        return Some(Origin {
            port: parsed.port_or_known_default().or(match scheme.as_str() {
                "ssh" => Some(22),
                _ => None,
            }),
            scheme,
            host,
        });
    }
    // scp-like: [user@]host:path, where host has no slash before the colon.
    let (before, _path) = url.split_once(':')?;
    if before.contains('/') || before.is_empty() {
        return None;
    }
    let host = before.rsplit_once('@').map_or(before, |(_, host)| host);
    if host.is_empty() {
        return None;
    }
    Some(Origin {
        scheme: "ssh".into(),
        host: host.to_ascii_lowercase(),
        port: Some(22),
    })
}

fn auth_error(class: ErrorClass, message: &str) -> git2::Error {
    git2::Error::new(ErrorCode::Auth, class, message)
}

/// The credential callback for one attempt. Each attempt builds a fresh one
/// with zeroed counters: libgit2's normal 401 challenge costs one secret
/// request, and a second within the same attempt means the forge rejected it.
fn credential_callback<'a>(
    expected: Option<Origin>,
    credential: &'a Credential,
    secret_requests: &'a Cell<u32>,
    username_requests: &'a Cell<u32>,
) -> impl FnMut(&str, Option<&str>, CredentialType) -> Result<Cred, git2::Error> + 'a {
    move |url, username_from_url, allowed| {
        let class = if matches!(credential, Credential::SshKey(_)) {
            ErrorClass::Ssh
        } else {
            ErrorClass::Http
        };
        let Some(expected) = expected.as_ref() else {
            return Err(auth_error(
                class,
                "no credential for a remote without an origin",
            ));
        };
        if origin_of(url).as_ref() != Some(expected) {
            return Err(auth_error(
                class,
                "credential withheld: request is not for the project's origin",
            ));
        }
        match credential {
            Credential::None => Err(auth_error(
                class,
                "remote requires a credential; none is configured",
            )),
            Credential::Token { token, auth_scheme } => {
                if expected.scheme != "https" {
                    return Err(auth_error(
                        class,
                        "credential withheld: tokens are sent over https only",
                    ));
                }
                if !allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
                    return Err(auth_error(class, "remote does not accept a token"));
                }
                if secret_requests.get() >= 1 {
                    return Err(auth_error(class, TOKEN_REJECTED_MESSAGE));
                }
                secret_requests.set(secret_requests.get() + 1);
                Cred::userpass_plaintext(auth_scheme.git_username(), token)
            }
            Credential::Verified(_) => Err(auth_error(class, "unsupported nested Git credential")),
            Credential::SshKey(key) => {
                if expected.scheme != "ssh" {
                    return Err(auth_error(
                        class,
                        "credential withheld: ssh keys are sent over ssh only",
                    ));
                }
                let username = username_from_url.unwrap_or("git");
                if allowed.contains(CredentialType::USERNAME)
                    && !allowed.contains(CredentialType::SSH_MEMORY)
                    && !allowed.contains(CredentialType::SSH_KEY)
                {
                    if username_requests.get() >= MAX_USERNAME_REQUESTS {
                        return Err(auth_error(
                            class,
                            "authentication failed: too many username requests",
                        ));
                    }
                    username_requests.set(username_requests.get() + 1);
                    return Cred::username(username);
                }
                if !allowed.intersects(CredentialType::SSH_MEMORY | CredentialType::SSH_KEY) {
                    return Err(auth_error(class, "remote does not accept an ssh key"));
                }
                if secret_requests.get() >= 1 {
                    return Err(auth_error(
                        class,
                        "authentication failed: the forge rejected the ssh key",
                    ));
                }
                secret_requests.set(secret_requests.get() + 1);
                Cred::ssh_key_from_memory(username, None, key, None)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Environment: proxy and CA bundle
// ---------------------------------------------------------------------------

fn env_first(names: &[&str]) -> Option<String> {
    names
        .iter()
        .filter_map(|name| env_var(name))
        .find(|value| !value.trim().is_empty())
}

fn env_var(name: &str) -> Option<String> {
    #[cfg(test)]
    if let Some(value) = seams::env_override(name) {
        return value;
    }
    std::env::var(name).ok()
}

fn no_proxy_matches(no_proxy: &str, host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    no_proxy
        .split(',')
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .any(|entry| {
            if entry == "*" {
                return true;
            }
            let entry = entry
                .split(':')
                .next()
                .unwrap_or(entry)
                .trim_start_matches('.');
            let entry = entry.trim_start_matches("*.");
            host.eq_ignore_ascii_case(entry)
                || host
                    .to_ascii_lowercase()
                    .ends_with(&format!(".{}", entry.to_ascii_lowercase()))
        })
}

/// Proxy for an https origin, from the runtime's environment only.
fn proxy_for(origin: Option<&Origin>) -> Option<String> {
    let origin = origin?;
    if origin.scheme != "https" && origin.scheme != "http" {
        return None;
    }
    let names: &[&str] = if origin.scheme == "https" {
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    } else {
        &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };
    let proxy = env_first(names)?;
    if let Some(no_proxy) = env_first(&["NO_PROXY", "no_proxy"]) {
        if no_proxy_matches(&no_proxy, &origin.host) {
            return None;
        }
    }
    Some(proxy)
}

/// Extra trust roots from `GIT_SSL_CAINFO` / `GIT_SSL_CAPATH`, added once to
/// libgit2's TLS context on top of the system store.
pub fn init_tls_roots() {
    init_libgit2();
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| {
        // Any test in this binary can make the first transport call, so the
        // forge CA is in GIT_SSL_CAINFO before the roots are read.
        #[cfg(test)]
        test_forge::trusted_ca();
        if let Some(file) = env_first(&["GIT_SSL_CAINFO"]) {
            // SAFETY: libgit2 global option, set once before concurrent use
            // of this module's TLS context (OnceLock).
            if let Err(error) = unsafe { git2::opts::set_ssl_cert_file(&file) } {
                tracing::warn!(%error, "GIT_SSL_CAINFO could not be loaded");
            }
        }
        if let Some(dir) = env_first(&["GIT_SSL_CAPATH"]) {
            // SAFETY: as above.
            if let Err(error) = unsafe { git2::opts::set_ssl_cert_dir(&dir) } {
                tracing::warn!(%error, "GIT_SSL_CAPATH could not be loaded");
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Retry classification
// ---------------------------------------------------------------------------

/// A forge HTTP refusal or a repeated request after sending the token.
fn classify_git2_auth_rejected(error: &git2::Error) -> bool {
    error.message() == TOKEN_REJECTED_MESSAGE
        // libgit2 emits this exact HTTP error for a 401 without a supported challenge.
        || (error.code() == ErrorCode::Auth
            && error.class() == ErrorClass::Http
            && error.message() == "server requires authentication that we do not support")
        || (error.code() != ErrorCode::Certificate
            && matches!(error.class(), ErrorClass::Http | ErrorClass::Net)
            && matches!(
                crate::types::error::git_http_status(&error.message().to_ascii_lowercase()),
                Some(401 | 403)
            ))
}

/// True for retryable transport failures. Authentication, certificate, 4xx
/// and policy errors are permanent.
pub(crate) fn classify_git2_transient(error: &git2::Error) -> bool {
    if matches!(error.code(), ErrorCode::Auth | ErrorCode::Certificate) {
        return false;
    }
    if !matches!(
        error.class(),
        ErrorClass::Net | ErrorClass::Os | ErrorClass::Http | ErrorClass::Ssl | ErrorClass::Ssh
    ) {
        return false;
    }
    let message = error.message().to_ascii_lowercase();
    let permanent = ["certificate", "authentication", "credential", "rewrit"];
    if permanent.iter().any(|marker| message.contains(marker)) {
        return false;
    }
    if let Some(status) = crate::types::error::git_http_status(&message) {
        if matches!(status, 408 | 429 | 500..=599) {
            return true;
        }
        if (400..500).contains(&status) {
            return false;
        }
    }
    let transient = [
        "unexpected http status code: 5",
        "unexpected eof",
        "failed to resolve address",
        "failed to connect",
        "timed out",
        "connection reset",
        "connection refused",
        "ssl error",
        "early eof",
        "truncated write",
        "failed to send request",
        "failed to receive response",
    ];
    transient.iter().any(|marker| message.contains(marker))
        || crate::repo::classify_transient(&message)
}

fn with_retry<T>(
    label: &str,
    policy: RetryPolicy,
    mut op: impl FnMut(Option<FetchDeadline>) -> Result<T, git2::Error>,
) -> Attempted<T> {
    let deadline = default_deadline(None, None, GIT_NETWORK_OPERATION_TIMEOUT);
    with_retry_deadline(label, policy, deadline, || op(deadline))
}

fn with_retry_deadline<T>(
    label: &str,
    policy: RetryPolicy,
    deadline: Option<FetchDeadline>,
    op: impl FnMut() -> Result<T, git2::Error>,
) -> Attempted<T> {
    with_retry_control(label, policy, deadline, None, LateSuccess::Refuse, op)
}

/// What [`with_retry_control`] does with an attempt that succeeded although
/// the deadline elapsed or the control stopped while it ran. A failed attempt
/// reports the deadline or cancellation either way, and no new attempt starts
/// after them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LateSuccess {
    /// Return a completed success past the deadline unless explicitly cancelled.
    Accept,
    /// Report the deadline or cancellation instead of the success.
    Refuse,
}

fn with_retry_control<T>(
    label: &str,
    policy: RetryPolicy,
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
    late_success: LateSuccess,
    mut op: impl FnMut() -> Result<T, git2::Error>,
) -> Attempted<T> {
    let mut attempts = 0;
    loop {
        if control.is_some_and(|c| !c.active()) {
            return Attempted {
                result: Err(WorktreeCliError::Transport {
                    message: "repository preparation cancelled or deadline elapsed".into(),
                    transient: true,
                }),
                attempts,
            };
        }
        if let Some(deadline) = deadline {
            if let Err(mut error) = deadline.check() {
                if let WorktreeCliError::Transport { message, .. } = &mut error {
                    *message = format!("{label}: {message}");
                }
                return Attempted {
                    result: Err(error),
                    attempts,
                };
            }
        }
        attempts += 1;
        let outcome = match op() {
            Ok(value)
                if late_success == LateSuccess::Accept
                    && control.is_none_or(|control| !control.cancelled()) =>
            {
                return Attempted {
                    result: Ok(value),
                    attempts,
                }
            }
            outcome => outcome,
        };
        if control.is_some_and(|c| !c.active()) {
            return Attempted {
                result: Err(WorktreeCliError::Transport {
                    message: "repository preparation cancelled or deadline elapsed".into(),
                    transient: true,
                }),
                attempts,
            };
        }
        if let Some(deadline) = deadline {
            if let Err(mut error) = deadline.check() {
                if let WorktreeCliError::Transport { message, .. } = &mut error {
                    *message = format!("{label}: {message}");
                }
                return Attempted {
                    result: Err(error),
                    attempts,
                };
            }
        }
        match outcome {
            Ok(value) => {
                return Attempted {
                    result: Ok(value),
                    attempts,
                }
            }
            Err(error) => {
                let remaining = policy.attempts.saturating_sub(attempts);
                let transient = classify_git2_transient(&error);
                let message = format!("{label} failed: {}", error.message());
                let failure = if let Some(credential) = workflow_scope_rejection(error.message()) {
                    WorktreeCliError::PermissionDenied(credential.diagnostic().into())
                } else if classify_git2_auth_rejected(&error) {
                    WorktreeCliError::AuthRejected(message)
                } else {
                    WorktreeCliError::Transport { message, transient }
                };
                if remaining == 0 || !transient {
                    return Attempted {
                        result: Err(failure),
                        attempts,
                    };
                }
                let backoff = policy
                    .backoffs
                    .get(attempts as usize - 1)
                    .copied()
                    .unwrap_or(Duration::from_secs(5));
                tracing::warn!(
                    label,
                    attempt = attempts,
                    remaining,
                    backoff_ms = backoff.as_millis() as u64,
                    error = %failure,
                    "transient git error; retrying"
                );
                let until = std::time::Instant::now()
                    + deadline.map_or(backoff, |deadline| backoff.min(deadline.remaining()));
                while std::time::Instant::now() < until
                    && control.is_none_or(OperationControl::active)
                {
                    thread::sleep(
                        until
                            .saturating_duration_since(std::time::Instant::now())
                            .min(Duration::from_millis(100)),
                    );
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

fn open_bare(path: &Path) -> Result<Repository, WorktreeCliError> {
    Repository::open_bare(path).map_err(|error| {
        WorktreeCliError::CommandFailed(format!(
            "open bare repository {}: {}",
            path.display(),
            error.message()
        ))
    })
}

/// An anonymous remote for `url`, refused when repository or global config
/// rewrote its URL.
fn anonymous_remote<'r>(repo: &'r Repository, url: &str) -> Result<git2::Remote<'r>, git2::Error> {
    let remote = repo.remote_anonymous(url)?;
    let rewritten = remote.url().ok() != Some(url)
        || remote
            .pushurl()
            .ok()
            .flatten()
            .is_some_and(|push| push != url);
    if rewritten {
        return Err(git2::Error::new(
            ErrorCode::GenericError,
            ErrorClass::Config,
            "git config rewrites the remote URL (url.*.insteadOf / pushInsteadOf); refusing to use it",
        ));
    }
    Ok(remote)
}

/// Install route-bound credential and certificate callbacks for one attempt.
fn transport_callbacks<'a>(
    url: &'a str,
    credential: &'a Credential,
    secret_requests: &'a Cell<u32>,
    username_requests: &'a Cell<u32>,
    host_checked: &'a Cell<bool>,
    deadline: Option<FetchDeadline>,
    control: Option<&'a OperationControl>,
) -> RemoteCallbacks<'a> {
    let (secret, verified) = match credential {
        Credential::Verified(verified) => (verified.credential.as_ref(), Some(verified)),
        _ => (credential, None),
    };
    let mut credentials =
        credential_callback(origin_of(url), secret, secret_requests, username_requests);
    let mut callbacks = RemoteCallbacks::new();
    callbacks.credentials(move |callback_url, user, allowed| {
        if let Some(control) = control {
            control.check()?;
        }
        if let Some(deadline) = deadline {
            deadline.check_git()?;
        }
        if let Some(verified) = verified {
            // HTTP callback formatting can include a default port. Compare parsed URLs
            // as well as exact strings (the latter admits the derived scp form).
            if callback_url != verified.endpoint
                && !matches!((url::Url::parse(callback_url), url::Url::parse(&verified.endpoint)),
                    (Ok(actual), Ok(expected)) if actual == expected)
            {
                return Err(policy_error(
                    "credentials withheld: Git callback route changed",
                ));
            }
        }
        if matches!(secret, Credential::SshKey(_)) && !host_checked.get() {
            return Err(auth_error(
                ErrorClass::Ssh,
                "SSH host key has not been verified",
            ));
        }
        credentials(callback_url, user, allowed)
    });
    callbacks.certificate_check(move |cert, host| {
        if let Some(control) = control {
            control.check()?;
        }
        if let Some(deadline) = deadline {
            deadline.check_git()?;
        }
        if let Some(hostkey) = cert.as_hostkey() {
            host_checked.set(false);
            if let Some(AttemptCheck::Ssh {
                host: expected,
                fingerprints,
                ..
            }) = verified.map(|v| &v.check)
            {
                if host
                    .trim_matches(['[', ']'])
                    .eq_ignore_ascii_case(expected.trim_matches(['[', ']']))
                    && hostkey
                        .hash_sha256()
                        .is_some_and(|hash| fingerprints.contains(hash))
                {
                    host_checked.set(true);
                    return Ok(CertificateCheckStatus::CertificateOk);
                }
            }
            return Err(git2::Error::new(
                ErrorCode::Certificate,
                ErrorClass::Ssh,
                "SSH host key does not match a pin for the verified host and port",
            ));
        }
        // x509: libgit2's own verification decides.
        Ok(CertificateCheckStatus::CertificatePassthrough)
    });
    callbacks
}

/// Refresh an idle local default without discarding local commits or changing
/// a checked-out branch beneath its worktree. Runtime callers hold the repo lock.
fn refresh_local_default(
    repo: &Repository,
    default_branch: Option<&str>,
) -> Result<(), git2::Error> {
    let Some(local_ref) = default_branch else {
        return Ok(());
    };
    let Some(branch) = local_ref.strip_prefix("refs/heads/") else {
        return Ok(());
    };
    let remote = match repo.find_reference(&format!("refs/remotes/origin/{branch}")) {
        Ok(reference) => reference.peel_to_commit()?.id(),
        Err(error) if error.code() == git2::ErrorCode::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };

    // Read each worktree's symbolic HEAD, including an unborn branch, as
    // bytes: a branch whose name is not UTF-8 is not the default. An
    // unreadable registration prevents maintenance until it can be inspected.
    for name in repo.worktrees()?.iter() {
        let name = name?.ok_or_else(|| git2::Error::from_str("non-UTF-8 worktree name"))?;
        let worktree = repo.find_worktree(name)?;
        let checkout = Repository::open_from_worktree(&worktree)?;
        if checkout.find_reference("HEAD")?.symbolic_target_bytes() == Some(local_ref.as_bytes())
            || crate::repo::operation_branch_holds(checkout.path(), crate::repo::BranchUse::Write)
                .map_err(|error| git2::Error::from_str(&error))?
                .contains(branch)
        {
            return Ok(());
        }
    }

    match repo.find_reference(local_ref) {
        Ok(reference) => {
            let Some(current) = reference.target() else {
                return Ok(());
            };
            if current != remote && repo.graph_descendant_of(remote, current)? {
                repo.reference_matching(local_ref, remote, true, current, "unc: refresh default")?;
            }
        }
        Err(error) if error.code() == git2::ErrorCode::NotFound => {
            repo.reference(local_ref, remote, false, "unc: create default")?;
        }
        Err(error) => return Err(error),
    }
    Ok(())
}

/// Point `refs/remotes/origin/HEAD` at the advertised default's tracking ref,
/// as `git clone` does, so agents can name the default branch (`origin/HEAD`)
/// without fetching. The name is bytes, so a default whose name is not UTF-8
/// is followed too and `origin/HEAD` never names a former default. A direct
/// ref of that name is a fetched branch called `HEAD` and is left alone.
fn refresh_origin_head(
    repo: &Repository,
    default_branch: Option<&[u8]>,
) -> Result<(), git2::Error> {
    const ORIGIN_HEAD: &str = "refs/remotes/origin/HEAD";
    let Some(branch) = default_branch.and_then(|name| name.strip_prefix(b"refs/heads/")) else {
        return Ok(());
    };
    let target = [b"refs/remotes/origin/".as_slice(), branch].concat();
    if raw_ref::lookup(repo, &target)?.is_none() {
        return Ok(());
    }
    match repo.find_reference(ORIGIN_HEAD) {
        Ok(current) => match current.symbolic_target_bytes() {
            Some(current) if current == target.as_slice() => return Ok(()),
            Some(_) => {}
            None => return Ok(()),
        },
        Err(error) if error.code() == ErrorCode::NotFound => {}
        Err(error) => return Err(error),
    }
    raw_ref::symbolic_create(
        repo,
        ORIGIN_HEAD.as_bytes(),
        &target,
        "unc: refresh origin/HEAD",
    )
}

#[derive(Clone, Copy, Debug, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FetchSubstep {
    LocalDefault,
    OriginHead,
}

#[derive(Clone, Copy, Debug, serde::Serialize, PartialEq, Eq)]
pub struct FetchWarning {
    pub substep: FetchSubstep,
    pub cause: crate::types::RuntimeFailureCause,
}

struct FetchSummary {
    default_branch: Option<String>,
    warnings: Vec<FetchWarning>,
}

/// What the deadline of a fetch attempt bounds. Cancellation flags of an
/// [`OperationControl`] stop the attempt in either scope until the download
/// returns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DeadlineScope {
    /// Every callback and the end of the attempt check the deadline.
    WholeAttempt,
    /// The deadline bounds the attempt until libgit2 resolves the deltas of a
    /// fully received pack. Delta resolution, ref updates and the local
    /// refreshes after them then run to completion.
    UntilIndexing,
}

/// How a fetch attempt negotiates with the remote and applies its refs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Transfer {
    /// libgit2 fetches into the repository: it offers the tips of a
    /// date-ordered walk over every local ref as haves, then updates and
    /// prunes the refs itself.
    Direct,
    /// The haves are at most [`NEGOTIATION_SEED_CAP`] tracking-ref tips (local
    /// branch tips before the first tracking fetch), the default branch
    /// first; see [`negotiated_fetch_once`]. A shallow
    /// repository fetches [`Transfer::Direct`], since only libgit2's own
    /// negotiation sends its shallow roots.
    Negotiated,
}

/// One fetch attempt. Returns the remote's default branch when advertised.
///
/// A fetch that fails on an unreadable loose ref heals the repository's
/// corrupt refs and fetches again. libgit2 stops at the first unreadable ref,
/// so this repeats while each failure names a ref not seen before and the
/// healer repaired something; the corrupt refs bound it.
#[allow(clippy::too_many_arguments)]
fn fetch_attempt(
    repo: &Repository,
    url: &str,
    credential: &Credential,
    refspecs: &[&str],
    tags: AutotagOption,
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
    scope: DeadlineScope,
    transfer: Transfer,
) -> Result<FetchSummary, git2::Error> {
    let negotiated = transfer == Transfer::Negotiated && !repo.is_shallow();
    let mut named: Vec<String> = Vec::new();
    loop {
        let attempt = if negotiated {
            negotiated_fetch_once(
                repo, url, credential, refspecs, tags, deadline, control, scope,
            )
        } else {
            fetch_once(
                repo, url, credential, refspecs, tags, deadline, control, scope,
            )
        };
        let error = match attempt {
            Ok(summary) => return Ok(summary),
            Err(error) => error,
        };
        let Some(reference) = corrupt_loose_ref(&error) else {
            return Err(error);
        };
        if named.iter().any(|seen| seen == reference) {
            return Err(error);
        }
        check_bounds(deadline, control)?;
        named.push(reference.to_owned());
        let report = ref_heal::heal_corrupt_refs(repo.path(), Some(reference));
        if report.healed.is_empty() {
            return Err(error);
        }
        tracing::warn!(
            reference,
            healed = report.healed.len(),
            "fetch failed on a corrupt loose ref; retrying after healing"
        );
    }
}

/// The ref libgit2 names in `corrupted loose reference file: <ref>`.
fn corrupt_loose_ref(error: &git2::Error) -> Option<&str> {
    if error.class() != ErrorClass::Reference {
        return None;
    }
    error
        .message()
        .strip_prefix("corrupted loose reference file: ")
        .filter(|name| name.starts_with("refs/"))
}

/// Reflog message of the refs a fetch writes.
const FETCH_REFLOG_MESSAGE: &str = "unc: fetch";

/// Fails once the control is cancelled or past its deadline, or the deadline
/// elapsed.
fn check_bounds(
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
) -> Result<(), git2::Error> {
    if let Some(control) = control {
        control.check()?;
    }
    if let Some(deadline) = deadline {
        deadline.check_git()?;
    }
    Ok(())
}

fn check_fetch_completion(
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
    scope: DeadlineScope,
) -> Result<(), git2::Error> {
    match scope {
        DeadlineScope::WholeAttempt => check_bounds(deadline, control),
        DeadlineScope::UntilIndexing if control.is_some_and(OperationControl::cancelled) => {
            Err(git2::Error::from_str("repository preparation cancelled"))
        }
        DeadlineScope::UntilIndexing => Ok(()),
    }
}

/// State the callbacks of one fetch attempt share. Each attempt starts from a
/// fresh one.
#[derive(Default)]
struct FetchCallbackState {
    secret_requests: Cell<u32>,
    username_requests: Cell<u32>,
    host_checked: Cell<bool>,
    /// Latched once the attempt is past the deadline's scope; every progress
    /// callback reads it.
    indexing: Cell<bool>,
}

/// The options of one bare-clone fetch attempt, for `Remote::fetch` and
/// `Remote::download` alike: credential and certificate callbacks bound to the
/// origin of `url`, progress callbacks bounded by the deadline and the control
/// in `scope`, the runtime's own proxy (never git config's) minus its
/// `NO_PROXY` exclusions, redirects followed only on the initial request,
/// prune, and `tags`.
fn bare_fetch_options<'a>(
    url: &'a str,
    credential: &'a Credential,
    state: &'a FetchCallbackState,
    tags: AutotagOption,
    deadline: Option<FetchDeadline>,
    control: Option<&'a OperationControl>,
    scope: DeadlineScope,
) -> FetchOptions<'a> {
    let origin = origin_of(url);
    let indexing = &state.indexing;
    let mut callbacks = transport_callbacks(
        url,
        credential,
        &state.secret_requests,
        &state.username_requests,
        &state.host_checked,
        deadline,
        control,
    );
    let mut high_water = 0;
    callbacks.transfer_progress(move |stats| {
        #[cfg(test)]
        seams::observe_transfer(&stats);
        // libgit2 sets `total_deltas` once the whole pack arrived and its
        // trailer checksum matched, as the indexer starts resolving deltas.
        if scope == DeadlineScope::UntilIndexing && stats.total_deltas() > 0 {
            indexing.set(true);
        }
        if let Some(percent) = transfer_percent(
            stats.received_objects(),
            stats.total_objects(),
            stats.indexed_deltas(),
            stats.total_deltas(),
        ) {
            high_water = high_water.max(percent);
            if let Some(sink) = control.and_then(|c| c.progress.as_ref()) {
                sink(high_water);
            }
        }
        may_continue(indexing.get(), deadline, control)
    });
    callbacks.sideband_progress(move |_| may_continue(indexing.get(), deadline, control));
    // No `update_tips` callback: git2 converts the name of every ref libgit2
    // updates to `&str` and panics on one that is not UTF-8. libgit2 updates
    // refs only after the download returned, so they are applied in full, and
    // `fetch_once` checks the bounds of a `WholeAttempt` after them.
    let mut proxy_options = ProxyOptions::new();
    if let Some(proxy) = proxy_for(origin.as_ref()) {
        proxy_options.url(&proxy);
    }
    let mut options = FetchOptions::new();
    options
        .remote_callbacks(callbacks)
        .proxy_options(proxy_options)
        .prune(FetchPrune::On)
        .download_tags(tags)
        .follow_redirects(RemoteRedirect::Initial);
    options
}

/// A ref the remote advertised. Git permits ref names that are not UTF-8,
/// such as a branch migrated from a Latin-1 repository, so `name` holds the
/// advertised bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
struct AdvertisedRef {
    name: Vec<u8>,
    oid: Oid,
}

/// The advertisement of a remote that connected; it stays readable after the
/// download or fetch returned. Read from libgit2 itself, since git2's
/// `RemoteHead::name` panics on a name that is not UTF-8.
fn advertised_refs(remote: &git2::Remote<'_>) -> Result<Vec<AdvertisedRef>, git2::Error> {
    use git2::Binding;
    let mut heads: *mut *const libgit2_sys::git_remote_head = std::ptr::null_mut();
    let mut len = 0;
    // SAFETY: `remote` is a live remote handle; libgit2 sets `heads` to an
    // array of `len` head pointers that the remote owns.
    let code = unsafe { libgit2_sys::git_remote_ls(&mut heads, &mut len, remote.raw()) };
    if code < 0 {
        return Err(git2::Error::last_error(code));
    }
    if heads.is_null() || len == 0 {
        return Ok(Vec::new());
    }
    // SAFETY: the array and the heads stay valid while `remote` is borrowed
    // and unchanged; each head's `name` is a NUL-terminated string. Names and
    // ids are copied out before the borrow ends.
    let heads = unsafe { std::slice::from_raw_parts(heads, len) };
    Ok(heads
        .iter()
        .map(|&head| unsafe {
            AdvertisedRef {
                name: std::ffi::CStr::from_ptr((*head).name).to_bytes().to_vec(),
                oid: Oid::from_raw(&(*head).oid),
            }
        })
        .collect())
}

/// The advertised default branch as bytes: git permits a name that is not
/// UTF-8.
fn remote_default_branch(remote: &git2::Remote<'_>) -> Option<Vec<u8>> {
    remote.default_branch().ok().map(|name| name.to_vec())
}

/// One fetch attempt that libgit2 negotiates, downloads and applies in
/// `repo` itself.
#[allow(clippy::too_many_arguments)]
fn fetch_once(
    repo: &Repository,
    url: &str,
    credential: &Credential,
    refspecs: &[&str],
    tags: AutotagOption,
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
    scope: DeadlineScope,
) -> Result<FetchSummary, git2::Error> {
    check_bounds(deadline, control)?;
    let state = FetchCallbackState::default();
    let mut options = bare_fetch_options(url, credential, &state, tags, deadline, control, scope);
    drop(anonymous_remote(repo, url)?);
    let remote = https::run(url, credential, deadline, control, |transport_url| {
        let mut remote = anonymous_remote(repo, transport_url)?;
        credential.verify_attempt(url, deadline, control)?;
        remote.fetch(refspecs, Some(&mut options), Some(FETCH_REFLOG_MESSAGE))?;
        Ok(remote)
    })?;
    // In `UntilIndexing` the pack and the refs are in place now; the checks
    // and refreshes below are local and finish regardless of the deadline.
    check_fetch_completion(deadline, control, scope)?;
    let advertised = advertised_refs(&remote)?;
    finish_fetch(repo, refspecs, &advertised, remote_default_branch(&remote))
}

/// Most haves a negotiated fetch offers. libgit2 sends haves in rounds of 20
/// and stops negotiating after the first round the remote acknowledges any
/// of, so every seed goes out in the first round.
const NEGOTIATION_SEED_CAP: usize = 20;

/// A tip a negotiated fetch can offer as a have.
#[derive(Clone, Debug, PartialEq, Eq)]
struct SeedCandidate {
    /// The branch, without its `refs/remotes/origin/` or `refs/heads/`.
    branch: String,
    commit: Oid,
    /// Committer time of `commit`, in seconds since the epoch.
    time: i64,
}

/// The haves of a negotiated fetch: the commit of the `default_branch`
/// candidate first, then the other candidates' commits newest first (ties by
/// branch name), each commit once and at most [`NEGOTIATION_SEED_CAP`].
fn select_seeds(candidates: &[SeedCandidate], default_branch: Option<&str>) -> Vec<Oid> {
    let is_default = |candidate: &SeedCandidate| Some(candidate.branch.as_str()) == default_branch;
    let mut ordered: Vec<&SeedCandidate> = candidates.iter().collect();
    ordered.sort_by(|a, b| {
        is_default(b)
            .cmp(&is_default(a))
            .then(b.time.cmp(&a.time))
            .then_with(|| a.branch.cmp(&b.branch))
    });
    let mut seeds: Vec<Oid> = Vec::with_capacity(NEGOTIATION_SEED_CAP);
    for candidate in ordered {
        if seeds.len() == NEGOTIATION_SEED_CAP {
            break;
        }
        if !seeds.contains(&candidate.commit) {
            seeds.push(candidate.commit);
        }
    }
    seeds
}

/// The seed candidates of the bare clone `repo`: its direct
/// `refs/remotes/origin/*` refs peeled to commits, or its direct
/// `refs/heads/*` when it has none (the first fetch after a clone). Returns
/// them with the default branch among them: the `refs/remotes/origin/HEAD`
/// target, else the local default branch. A ref that does not peel to a
/// commit is left out, since a candidate only steers negotiation, and so is a
/// ref or `HEAD` target whose name is not UTF-8.
fn seed_candidates(repo: &Repository) -> Result<(Vec<SeedCandidate>, Option<String>), git2::Error> {
    let mut candidates = direct_commits(repo, "refs/remotes/origin/")?;
    if candidates.is_empty() {
        candidates = direct_commits(repo, "refs/heads/")?;
    }
    let target_branch = |name: &str, prefix: &str| {
        repo.find_reference(name)
            .ok()
            .and_then(|reference| {
                reference
                    .symbolic_target()
                    .ok()
                    .flatten()
                    .and_then(|target| target.strip_prefix(prefix))
                    .map(str::to_owned)
            })
            .filter(|branch| candidates.iter().any(|c| &c.branch == branch))
    };
    let default_branch = target_branch("refs/remotes/origin/HEAD", "refs/remotes/origin/")
        .or_else(|| target_branch("HEAD", "refs/heads/"));
    Ok((candidates, default_branch))
}

/// The direct refs under `prefix` that peel to commits and whose names are
/// UTF-8.
fn direct_commits(repo: &Repository, prefix: &str) -> Result<Vec<SeedCandidate>, git2::Error> {
    let mut found = Vec::new();
    for reference in repo.references_glob(&format!("{prefix}*"))? {
        let Ok(reference) = reference else {
            continue;
        };
        if reference.kind() != Some(git2::ReferenceType::Direct) {
            continue;
        }
        let Some(branch) = reference
            .name()
            .ok()
            .and_then(|name| name.strip_prefix(prefix))
        else {
            continue;
        };
        let Ok(commit) = reference.peel_to_commit() else {
            continue;
        };
        found.push(SeedCandidate {
            branch: branch.to_owned(),
            commit: commit.id(),
            time: commit.time().seconds(),
        });
    }
    Ok(found)
}

// libgit2 1.9 exports and documents this in `git2/odb.h` (a NULL graph unsets
// the commit-graph); libgit2-sys 0.18 has no binding for it.
extern "C" {
    fn git_odb_set_commit_graph(
        odb: *mut libgit2_sys::git_odb,
        cgraph: *mut std::ffi::c_void,
    ) -> std::ffi::c_int;
}

/// A scratch bare repository in the system temp dir, removed on drop, that a
/// negotiated fetch downloads through. Its refs are the seeds, its
/// `info/grafts` makes every candidate commit parentless, and it shares the
/// bare clone's object database, so libgit2 offers exactly the seeds as haves
/// and writes the pack into the bare clone's `objects/pack`.
struct NegotiationRepo {
    repo: Repository,
    // Declared after `repo`, so the directory is removed after the repository
    // closed.
    _dir: tempfile::TempDir,
}

impl NegotiationRepo {
    fn create(real: &Repository, grafted: &[Oid], seeds: &[Oid]) -> Result<Self, git2::Error> {
        use git2::Binding;
        let dir = tempfile::Builder::new()
            .prefix("unc-negotiation-")
            .tempdir()
            .map_err(|error| scratch_error("create", &error))?;
        drop(Repository::init_bare(dir.path())?);
        let info = dir.path().join("info");
        std::fs::create_dir_all(&info).map_err(|error| scratch_error("create info", &error))?;
        let mut grafted = grafted.to_vec();
        grafted.sort();
        grafted.dedup();
        let grafts: String = grafted.iter().map(|oid| format!("{oid}\n")).collect();
        std::fs::write(info.join("grafts"), grafts)
            .map_err(|error| scratch_error("write grafts", &error))?;
        // libgit2 loads `info/grafts` when `git_repository_open_ext` opens a
        // repository; `git_repository_open_bare` skips them.
        let repo = Repository::open_ext(
            dir.path(),
            git2::RepositoryOpenFlags::NO_SEARCH | git2::RepositoryOpenFlags::BARE,
            std::iter::empty::<&std::ffi::OsStr>(),
        )?;
        // A handle of its own, whose object database the scratch repository
        // takes over; the caller's handle keeps its own.
        let shared = Repository::open_bare(real.path())?;
        let odb = shared.odb()?;
        // libgit2's revwalk reads a commit's parents from the commit-graph
        // before it parses the commit, which skips the grafts. Without the
        // graph every commit is parsed and grafted.
        // SAFETY: `odb` is a live object database handle; libgit2 frees the
        // graph it held and takes NULL as "no graph".
        if unsafe { git_odb_set_commit_graph(odb.raw(), std::ptr::null_mut()) } != 0 {
            return Err(git2::Error::from_str(
                "negotiation repository: cannot unset the commit-graph",
            ));
        }
        repo.set_odb(&odb)?;
        for (index, seed) in seeds.iter().enumerate() {
            repo.reference(&format!("refs/seeds/{index}"), *seed, false, "unc: seed")?;
        }
        Ok(Self { repo, _dir: dir })
    }
}

fn scratch_error(what: &str, error: &std::io::Error) -> git2::Error {
    git2::Error::new(
        ErrorCode::GenericError,
        ErrorClass::Os,
        format!("negotiation repository: {what}: {error}"),
    )
}

/// One fetch attempt into the bare clone `repo` that offers chosen haves.
///
/// libgit2 offers the date-ordered tips of every local ref, 20 per round, and
/// stops after the first round the remote acknowledges any of. Behind many
/// branches newer than the default branch, that round can miss the default
/// branch, and the remote then resends all history only the default branch
/// reaches. Here the download runs in a [`NegotiationRepo`] whose refs are at
/// most [`NEGOTIATION_SEED_CAP`] seeds, the default branch first (see
/// [`select_seeds`]), so one round carries them all. Wants, refspecs, tag mode
/// and transport options are those of [`fetch_once`]; the advertised refs are
/// then applied to `repo` by [`apply_advertised_refs`], and the same local
/// refreshes follow.
#[allow(clippy::too_many_arguments)]
fn negotiated_fetch_once(
    repo: &Repository,
    url: &str,
    credential: &Credential,
    refspecs: &[&str],
    tags: AutotagOption,
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
    scope: DeadlineScope,
) -> Result<FetchSummary, git2::Error> {
    check_bounds(deadline, control)?;
    // The scratch repository does not read the bare clone's config, so a
    // rewrite planted there is refused here, before any network I/O.
    drop(anonymous_remote(repo, url)?);
    TrackingRefspec::parse_all(refspecs)?;
    let (candidates, local_default) = seed_candidates(repo)?;
    let seeds = select_seeds(&candidates, local_default.as_deref());
    let grafted: Vec<Oid> = candidates
        .iter()
        .map(|candidate| candidate.commit)
        .collect();
    let (advertised, default_branch) = {
        let scratch = NegotiationRepo::create(repo, &grafted, &seeds)?;
        let state = FetchCallbackState::default();
        let mut options =
            bare_fetch_options(url, credential, &state, tags, deadline, control, scope);
        let remote = https::run(url, credential, deadline, control, |transport_url| {
            let mut remote = anonymous_remote(&scratch.repo, transport_url)?;
            credential.verify_attempt(url, deadline, control)?;
            remote.download(refspecs, Some(&mut options))?;
            Ok(remote)
        })?;
        check_fetch_completion(deadline, control, scope)?;
        (advertised_refs(&remote)?, remote_default_branch(&remote))
    };
    // The pack is in place. In `UntilIndexing` the ref updates and refreshes
    // below are local and finish regardless of the deadline.
    check_fetch_completion(deadline, control, scope)?;
    apply_advertised_refs(repo, refspecs, tags, &advertised)?;
    finish_fetch(repo, refspecs, &advertised, default_branch)
}

/// A forced fetch refspec from `refs/heads/` into `refs/remotes/`: one branch
/// (`+refs/heads/<x>:refs/remotes/origin/<x>`) or every branch through one
/// trailing `*` on both sides (`+refs/heads/*:refs/remotes/origin/*`). These
/// are the forms [`apply_advertised_refs`] applies.
#[derive(Clone, Copy, Debug)]
struct TrackingRefspec<'a> {
    source: &'a str,
    destination: &'a str,
    /// `source` and `destination` are prefixes ending in `/`.
    glob: bool,
}

impl<'a> TrackingRefspec<'a> {
    fn parse(refspec: &'a str) -> Result<Self, git2::Error> {
        let unsupported = || {
            git2::Error::new(
                ErrorCode::InvalidSpec,
                ErrorClass::Invalid,
                format!("unsupported refspec for a negotiated fetch: {refspec}"),
            )
        };
        let (source, destination) = refspec
            .strip_prefix('+')
            .and_then(|spec| spec.split_once(':'))
            .ok_or_else(unsupported)?;
        let (source, destination, glob) =
            match (source.strip_suffix('*'), destination.strip_suffix('*')) {
                (Some(source), Some(destination))
                    if source.ends_with('/') && destination.ends_with('/') =>
                {
                    (source, destination, true)
                }
                (None, None) => (source, destination, false),
                _ => return Err(unsupported()),
            };
        if !source.starts_with("refs/heads/")
            || !destination.starts_with("refs/remotes/")
            || source.contains('*')
            || destination.contains('*')
        {
            return Err(unsupported());
        }
        Ok(Self {
            source,
            destination,
            glob,
        })
    }

    fn parse_all(refspecs: &[&'a str]) -> Result<Vec<Self>, git2::Error> {
        refspecs.iter().copied().map(Self::parse).collect()
    }

    /// The tracking ref of the advertised ref `name`, when this refspec takes
    /// it.
    fn destination_of(&self, name: &[u8]) -> Option<Vec<u8>> {
        map_ref(name, self.source, self.destination, self.glob)
    }

    /// The advertised ref the tracking ref `name` stands for, when `name` lies
    /// under this refspec's destination.
    fn source_of(&self, name: &[u8]) -> Option<Vec<u8>> {
        map_ref(name, self.destination, self.source, self.glob)
    }
}

/// Map a ref name, given as bytes, from one refspec side to the other.
fn map_ref(name: &[u8], from: &str, to: &str, glob: bool) -> Option<Vec<u8>> {
    if glob {
        name.strip_prefix(from.as_bytes())
            .filter(|rest| !rest.is_empty())
            .map(|rest| [to.as_bytes(), rest].concat())
    } else {
        (name == from.as_bytes()).then(|| to.as_bytes().to_vec())
    }
}

/// libgit2 ref calls on a name given as bytes. git2 takes ref names only as
/// `&str`, and git permits names that are not UTF-8.
mod raw_ref {
    use git2::{Binding, Error, ErrorClass, ErrorCode, Oid, Reference, Repository};
    use std::ffi::CString;

    fn c_name(name: &[u8]) -> Result<CString, Error> {
        CString::new(name).map_err(|_| {
            Error::new(
                ErrorCode::InvalidSpec,
                ErrorClass::Reference,
                "ref name contains NUL",
            )
        })
    }

    pub(super) fn is_valid(name: &[u8]) -> bool {
        let Ok(name) = CString::new(name) else {
            return false;
        };
        let mut valid = 0;
        // SAFETY: `name` is NUL-terminated and outlives the call.
        let code = unsafe { libgit2_sys::git_reference_name_is_valid(&mut valid, name.as_ptr()) };
        code == 0 && valid != 0
    }

    /// The ref `name`, `None` when it does not exist. An unreadable loose ref
    /// is an error naming it.
    pub(super) fn lookup<'repo>(
        repo: &'repo Repository,
        name: &[u8],
    ) -> Result<Option<Reference<'repo>>, Error> {
        let name = c_name(name)?;
        let mut raw = std::ptr::null_mut();
        // SAFETY: `repo` is a live handle and `name` is NUL-terminated; on
        // success libgit2 hands over a ref that `Reference` frees.
        let code =
            unsafe { libgit2_sys::git_reference_lookup(&mut raw, repo.raw(), name.as_ptr()) };
        if code < 0 {
            let error = Error::last_error(code);
            return if error.code() == ErrorCode::NotFound {
                Ok(None)
            } else {
                Err(error)
            };
        }
        // SAFETY: libgit2 returned a valid ref owned by the caller.
        Ok(Some(unsafe { Reference::from_raw(raw) }))
    }

    pub(super) fn symbolic_create(
        repo: &Repository,
        name: &[u8],
        target: &[u8],
        log_message: &str,
    ) -> Result<(), Error> {
        let name = c_name(name)?;
        let target = c_name(target)?;
        let log_message = CString::new(log_message)
            .map_err(|_| Error::from_str("reflog message contains NUL"))?;
        let mut raw = std::ptr::null_mut();
        // SAFETY: `repo` is a live handle and the strings are NUL-terminated;
        // the created ref is freed right away.
        let code = unsafe {
            libgit2_sys::git_reference_symbolic_create(
                &mut raw,
                repo.raw(),
                name.as_ptr(),
                target.as_ptr(),
                1,
                log_message.as_ptr(),
            )
        };
        if code < 0 {
            return Err(Error::last_error(code));
        }
        // SAFETY: libgit2 returned a ref owned by the caller.
        drop(unsafe { Reference::from_raw(raw) });
        Ok(())
    }

    pub(super) fn create(
        repo: &Repository,
        name: &[u8],
        oid: Oid,
        force: bool,
        log_message: &str,
    ) -> Result<(), Error> {
        let name = c_name(name)?;
        let log_message = CString::new(log_message)
            .map_err(|_| Error::from_str("reflog message contains NUL"))?;
        let mut raw = std::ptr::null_mut();
        // SAFETY: `repo` is a live handle, the strings are NUL-terminated and
        // the id outlives the call; the created ref is freed right away.
        let code = unsafe {
            libgit2_sys::git_reference_create(
                &mut raw,
                repo.raw(),
                name.as_ptr(),
                oid.raw(),
                i32::from(force),
                log_message.as_ptr(),
            )
        };
        if code < 0 {
            return Err(Error::last_error(code));
        }
        // SAFETY: libgit2 returned a ref owned by the caller.
        drop(unsafe { Reference::from_raw(raw) });
        Ok(())
    }
}

/// Apply a fetch's advertised refs `heads` to the bare clone `repo` with
/// libgit2's `update_tips` and prune rules for `refspecs` (see
/// [`TrackingRefspec`]) and `tags`:
///
/// - each advertised branch a refspec takes force-updates or creates its
///   tracking ref;
/// - under a glob refspec's destination, a non-symbolic tracking ref whose
///   branch is no longer advertised is deleted;
/// - with `AutotagOption::Auto`, an advertised tag whose object is in the
///   object database and that `repo` lacks is created. Existing tags are
///   never overwritten and unadvertised tags are never read.
///   `AutotagOption::None` applies no tags.
///
/// Names are handled as bytes, so a name that is not UTF-8 is applied and
/// pruned like any other.
///
/// An existing ref is read through a lookup, which reports an unreadable
/// loose ref as `corrupted loose reference file: <ref>`.
fn apply_advertised_refs(
    repo: &Repository,
    refspecs: &[&str],
    tags: AutotagOption,
    heads: &[AdvertisedRef],
) -> Result<(), git2::Error> {
    let specs = TrackingRefspec::parse_all(refspecs)?;
    let follow_tags = match tags {
        // An anonymous remote follows tags automatically unless told
        // otherwise.
        AutotagOption::Auto | AutotagOption::Unspecified => true,
        AutotagOption::None => false,
        AutotagOption::All => {
            return Err(git2::Error::new(
                ErrorCode::InvalidSpec,
                ErrorClass::Invalid,
                "a negotiated fetch does not fetch every tag",
            ))
        }
    };
    let odb = repo.odb()?;
    for head in heads {
        if !raw_ref::is_valid(&head.name) {
            continue;
        }
        if head.name.starts_with(b"refs/tags/") {
            if follow_tags && odb.exists(head.oid) {
                create_tag(repo, &head.name, head.oid)?;
            }
            continue;
        }
        for spec in &specs {
            if let Some(tracking) = spec.destination_of(&head.name) {
                update_tracking_ref(repo, &tracking, head.oid)?;
            }
        }
    }
    prune_tracking_refs(repo, &specs, heads)
}

fn update_tracking_ref(repo: &Repository, name: &[u8], oid: Oid) -> Result<(), git2::Error> {
    let current = match raw_ref::lookup(repo, name)? {
        Some(reference) if reference.kind() == Some(git2::ReferenceType::Symbolic) => reference
            .resolve()
            .ok()
            .and_then(|resolved| resolved.target()),
        Some(reference) => reference.target(),
        None => None,
    };
    if current == Some(oid) {
        return Ok(());
    }
    raw_ref::create(repo, name, oid, true, FETCH_REFLOG_MESSAGE)
}

fn create_tag(repo: &Repository, name: &[u8], oid: Oid) -> Result<(), git2::Error> {
    if raw_ref::lookup(repo, name)?.is_some() {
        return Ok(());
    }
    match raw_ref::create(repo, name, oid, false, FETCH_REFLOG_MESSAGE) {
        Err(error) if error.code() == ErrorCode::Exists => Ok(()),
        result => result,
    }
}

fn prune_tracking_refs(
    repo: &Repository,
    specs: &[TrackingRefspec<'_>],
    heads: &[AdvertisedRef],
) -> Result<(), git2::Error> {
    let advertised: std::collections::HashSet<&[u8]> =
        heads.iter().map(|head| head.name.as_slice()).collect();
    let mut stale = std::collections::BTreeSet::new();
    for spec in specs.iter().filter(|spec| spec.glob) {
        for reference in repo.references_glob(&format!("{}*", spec.destination))? {
            let reference = reference?;
            let name = reference.name_bytes();
            let kept = specs
                .iter()
                .filter_map(|spec| spec.source_of(name))
                .any(|source| advertised.contains(source.as_slice()));
            if !kept {
                stale.insert(name.to_vec());
            }
        }
    }
    for name in stale {
        let Some(mut reference) = raw_ref::lookup(repo, &name)? else {
            continue;
        };
        if reference.kind() != Some(git2::ReferenceType::Symbolic) {
            reference.delete()?;
        }
    }
    Ok(())
}

/// The local steps after a bare-clone fetch applied the advertised refs: an
/// exact branch refspec must name an advertised branch, and a full tracking
/// fetch refreshes the idle local default and `origin/HEAD`.
fn finish_fetch(
    repo: &Repository,
    refspecs: &[&str],
    advertised: &[AdvertisedRef],
    default_branch: Option<Vec<u8>>,
) -> Result<FetchSummary, git2::Error> {
    // libgit2 can succeed with no matching refs. An exact branch refresh must
    // not treat that as evidence that its cached tracking ref is current.
    if let [refspec] = refspecs {
        if let Some((source, _)) = refspec.trim_start_matches('+').split_once(':') {
            if source.starts_with("refs/heads/")
                && !source.contains('*')
                && !advertised.iter().any(|head| head.name == source.as_bytes())
            {
                return Err(git2::Error::new(
                    ErrorCode::NotFound,
                    ErrorClass::Reference,
                    "requested remote branch not found",
                ));
            }
        }
    }
    // The local default and the summary name branches as UTF-8; a default
    // whose name is not UTF-8 has no local default to refresh.
    let utf8_default = default_branch
        .as_deref()
        .and_then(|name| std::str::from_utf8(name).ok())
        .map(str::to_owned);
    let mut warnings = Vec::new();
    if refspecs.contains(&"+refs/heads/*:refs/remotes/origin/*") {
        if let Err(error) = refresh_local_default(repo, utf8_default.as_deref()) {
            tracing::warn!(%error, "local default branch refresh skipped after successful fetch");
            warnings.push(FetchWarning {
                substep: FetchSubstep::LocalDefault,
                cause: crate::types::RuntimeFailureCause::GitCommandFailed,
            });
        }
        if let Err(error) = refresh_origin_head(repo, default_branch.as_deref()) {
            tracing::warn!(%error, "origin/HEAD refresh skipped after successful fetch");
            warnings.push(FetchWarning {
                substep: FetchSubstep::OriginHead,
                cause: crate::types::RuntimeFailureCause::GitCommandFailed,
            });
        }
    }
    Ok(FetchSummary {
        default_branch: utf8_default,
        warnings,
    })
}

/// Fetch `+refs/heads/*:refs/remotes/origin/*` with prune into a bare clone.
pub fn fetch(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    policy: RetryPolicy,
) -> Attempted<()> {
    fetch_refs(
        bare_path,
        url,
        credential,
        &["+refs/heads/*:refs/remotes/origin/*"],
        AutotagOption::Auto,
        policy,
        None,
    )
}

/// Fetch only the selected branch, never tags or unrelated remote/local refs.
pub fn fetch_branch(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    branch: &str,
    policy: RetryPolicy,
) -> Attempted<()> {
    if !crate::wire::valid_branch_name(branch) {
        return Attempted {
            result: Err(WorktreeCliError::CommandFailed(
                "invalid fetch branch".into(),
            )),
            attempts: 0,
        };
    }
    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    fetch_refs(
        bare_path,
        url,
        credential,
        &[&refspec],
        AutotagOption::None,
        policy,
        None,
    )
}

/// Fetch with one overall deadline; absent branch retains full-fetch refspecs/tags.
pub fn fetch_bounded(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    branch: Option<&str>,
    policy: RetryPolicy,
    deadline: FetchDeadline,
) -> Attempted<()> {
    without_fetch_warnings(fetch_with_warnings(
        bare_path,
        url,
        credential,
        branch,
        policy,
        Some(deadline),
    ))
}

pub(crate) fn fetch_with_warnings(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    branch: Option<&str>,
    policy: RetryPolicy,
    deadline: Option<FetchDeadline>,
) -> Attempted<Vec<FetchWarning>> {
    if branch.is_some_and(|branch| !crate::wire::valid_branch_name(branch)) {
        return Attempted {
            result: Err(WorktreeCliError::CommandFailed(
                "invalid fetch branch".into(),
            )),
            attempts: 0,
        };
    }
    let refspec = branch.map(|branch| format!("+refs/heads/{branch}:refs/remotes/origin/{branch}"));
    let refs = [refspec
        .as_deref()
        .unwrap_or("+refs/heads/*:refs/remotes/origin/*")];
    fetch_refs_controlled(
        bare_path,
        url,
        credential,
        &refs,
        if branch.is_some() {
            AutotagOption::None
        } else {
            AutotagOption::Auto
        },
        policy,
        deadline,
        None,
        Transfer::Negotiated,
    )
}

/// A squash commit cannot prove ancestry of the source tip.
pub(crate) fn ensure_request_head(
    bare: &Path,
    url: &str,
    credential: &Credential,
    provider: crate::types::GitProviderKind,
    number: u64,
    sha: &str,
    deadline: Option<FetchDeadline>,
) -> Result<(), WorktreeCliError> {
    let unavailable = || WorktreeCliError::CommandFailed("Request head unavailable".into());
    let oid = git2::Oid::from_str(sha).map_err(|_| unavailable())?;
    if git2::Repository::open_bare(bare).is_ok_and(|repo| repo.find_commit(oid).is_ok()) {
        return Ok(());
    }
    let namespace = match provider {
        crate::types::GitProviderKind::Github => "pull",
        crate::types::GitProviderKind::Gitlab => "merge-requests",
    };
    let dest = format!("refs/unc/request-heads/{number}");
    let spec = format!("+refs/{namespace}/{number}/head:{dest}");
    // Request-head refs do not live in the tracking namespace. Resolve the
    // proof with a direct fetch bounded through local completion.
    fetch_refs_controlled(
        bare,
        url,
        credential,
        &[&spec],
        AutotagOption::None,
        NETWORK_RETRY,
        deadline,
        None,
        Transfer::Direct,
    )
    .result?;
    let repo = git2::Repository::open_bare(bare).map_err(|_| unavailable())?;
    if repo.refname_to_id(&dest).ok() != Some(oid) || repo.find_commit(oid).is_err() {
        return Err(unavailable());
    }
    Ok(())
}

fn fetch_refs(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    refspecs: &[&str],
    tags: AutotagOption,
    policy: RetryPolicy,
    deadline: Option<FetchDeadline>,
) -> Attempted<()> {
    without_fetch_warnings(fetch_refs_controlled(
        bare_path,
        url,
        credential,
        refspecs,
        tags,
        policy,
        deadline,
        None,
        Transfer::Negotiated,
    ))
}

/// Ordinary tracking fetches may finish local indexing and ref updates past
/// the deadline; cancellation still stops them. Direct evidence fetches
/// require completion within the attempt deadline.
#[allow(clippy::too_many_arguments)]
fn fetch_refs_controlled(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    refspecs: &[&str],
    tags: AutotagOption,
    policy: RetryPolicy,
    deadline: Option<FetchDeadline>,
    control: Option<&OperationControl>,
    transfer: Transfer,
) -> Attempted<Vec<FetchWarning>> {
    let deadline = default_deadline(deadline, control, GIT_NETWORK_OPERATION_TIMEOUT);
    init_tls_roots();
    let repo = match open_bare(bare_path) {
        Ok(repo) => repo,
        Err(error) => {
            return Attempted {
                result: Err(error),
                attempts: 0,
            }
        }
    };
    let (scope, late_success) = match transfer {
        Transfer::Direct => (DeadlineScope::WholeAttempt, LateSuccess::Refuse),
        Transfer::Negotiated => (DeadlineScope::UntilIndexing, LateSuccess::Accept),
    };
    let attempted = with_retry_control(
        "git fetch origin",
        policy,
        deadline,
        control,
        late_success,
        || {
            fetch_attempt(
                &repo, url, credential, refspecs, tags, deadline, control, scope, transfer,
            )
        },
    );
    Attempted {
        result: attempted.result.map(|summary| summary.warnings),
        attempts: attempted.attempts,
    }
}

fn without_fetch_warnings(attempted: Attempted<Vec<FetchWarning>>) -> Attempted<()> {
    Attempted {
        result: attempted.result.map(|_| ()),
        attempts: attempted.attempts,
    }
}

/// Create a bare clone at `bare_path`: the same refs `git clone --bare`
/// produces (`refs/heads/*` and every `refs/tags/*`, including tags outside
/// branch history, HEAD at the remote default branch) and an `origin` remote
/// at `url`.
pub fn clone_bare(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    policy: RetryPolicy,
) -> Attempted<()> {
    clone_bare_controlled(bare_path, url, credential, policy, None)
}

pub fn fetch_controlled(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    policy: RetryPolicy,
    control: Option<&OperationControl>,
) -> Attempted<()> {
    without_fetch_warnings(fetch_refs_controlled(
        bare_path,
        url,
        credential,
        &["+refs/heads/*:refs/remotes/origin/*"],
        AutotagOption::Auto,
        policy,
        None,
        control,
        Transfer::Negotiated,
    ))
}

/// Fetch an exact object into an empty quarantine repository. Isolation is
/// essential: negotiation must not accept an object cached only on this runtime.
/// No branch/tracking ref in the destination is changed by this operation.
pub fn fetch_start_point_controlled(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    sha: &str,
    policy: RetryPolicy,
    control: Option<&OperationControl>,
) -> Result<String, WorktreeCliError> {
    let fetch_failed = || WorktreeCliError::StartPointShaFetchFailed(sha.to_owned());
    let mismatch = || {
        WorktreeCliError::StartPointShaMismatch(format!(
            "fetched object is not the requested commit {sha}"
        ))
    };
    crate::wire::validate_optional_remote_sha(Some(sha), "startPointSha")
        .map_err(|_| mismatch())?;
    let deadline = default_deadline(None, control, GIT_NETWORK_OPERATION_TIMEOUT);
    init_tls_roots();
    // Use the same deadline for transfer, verification and object import.
    let (_quarantine, source) = with_retry_control(
        "git fetch exact start point",
        policy,
        deadline,
        control,
        LateSuccess::Refuse,
        || {
            // Each retry starts empty too: a partial failed transfer is not
            // evidence that a later remote still supplies the requested SHA.
            let quarantine = tempfile::tempdir()
                .map_err(|_| git2::Error::from_str("cannot create start-point quarantine"))?;
            let source = Repository::init_bare(quarantine.path())?;
            fetch_attempt(
                &source,
                url,
                credential,
                &[sha],
                AutotagOption::None,
                deadline,
                control,
                DeadlineScope::WholeAttempt,
                Transfer::Direct,
            )?;
            Ok((quarantine, source))
        },
    )
    .result
    .map_err(|_| fetch_failed())?;
    let oid = Oid::from_str(sha).map_err(|_| mismatch())?;
    let object = source.find_object(oid, None).map_err(|_| fetch_failed())?;
    let commit = object.as_commit().ok_or_else(mismatch)?;
    if !commit.id().to_string().eq_ignore_ascii_case(sha) {
        return Err(mismatch());
    }
    let target = open_bare(bare_path).map_err(|_| fetch_failed())?;
    let source_odb = source.odb().map_err(|_| fetch_failed())?;
    let target_odb = target.odb().map_err(|_| fetch_failed())?;
    let mut failure = None;
    source_odb
        .foreach(|oid| {
            let result = (|| {
                if let Some(control) = control {
                    control.check()?;
                }
                if let Some(deadline) = deadline {
                    deadline.check_git()?;
                }
                let object = source_odb.read(*oid)?;
                target_odb.write(object.kind(), object.data())?;
                Ok::<_, git2::Error>(())
            })();
            match result {
                Ok(()) => true,
                Err(error) => {
                    failure = Some(error);
                    false
                }
            }
        })
        .map_err(|_| fetch_failed())?;
    if failure.is_some() {
        return Err(fetch_failed());
    }
    target.find_commit(oid).map_err(|_| mismatch())?;
    Ok(commit.id().to_string())
}

pub fn clone_bare_controlled(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    policy: RetryPolicy,
    control: Option<&OperationControl>,
) -> Attempted<()> {
    let deadline = default_deadline(None, control, GIT_CLONE_OPERATION_TIMEOUT);
    init_tls_roots();
    let repo = match Repository::init_bare(bare_path) {
        Ok(repo) => repo,
        Err(error) => {
            return Attempted {
                result: Err(WorktreeCliError::CommandFailed(format!(
                    "git clone --bare failed: init {}: {}",
                    bare_path.display(),
                    error.message()
                ))),
                attempts: 0,
            }
        }
    };
    let attempted = with_retry_control(
        "git clone --bare",
        policy,
        deadline,
        control,
        LateSuccess::Refuse,
        || {
            fetch_attempt(
                &repo,
                url,
                credential,
                &["+refs/heads/*:refs/heads/*"],
                AutotagOption::All,
                deadline,
                control,
                DeadlineScope::WholeAttempt,
                Transfer::Direct,
            )
        },
    );
    let result = attempted.result.and_then(|summary| {
        let fail = |what: &str, error: git2::Error| {
            WorktreeCliError::CommandFailed(format!(
                "git clone --bare failed: {what}: {}",
                error.message()
            ))
        };
        if let Some(branch) = summary.default_branch {
            if repo.find_reference(&branch).is_ok() {
                repo.set_head(&branch).map_err(|e| fail("set HEAD", e))?;
            }
        }
        repo.remote("origin", url)
            .map_err(|e| fail("add origin", e))?;
        Ok(())
    });
    Attempted {
        result,
        attempts: attempted.attempts,
    }
}

/// Enforce the caller's immutable remote lease. No tracking-ref fallback is allowed.
pub fn verify_expected_remote_head(
    branch: &str,
    expected: Option<&str>,
    actual: Option<Oid>,
) -> Result<(), WorktreeCliError> {
    if let Some(expected) = expected {
        let oid = Oid::from_str(expected).map_err(|error| {
            WorktreeCliError::CommandFailed(format!("invalid expectedRemoteHeadSha: {error}"))
        })?;
        if actual != Some(oid) {
            return Err(WorktreeCliError::ExpectedRemoteHeadMoved {
                branch: branch.into(),
                expected: expected.into(),
                actual: actual.map(|oid| oid.to_string()),
            });
        }
    }
    Ok(())
}

/// Fresh equality permits a target no-op only at its lease or with durable attempt proof.
pub(crate) fn verify_already_landed(
    branch: &str,
    expected: Option<&str>,
    proof: Option<&str>,
    head: Oid,
) -> Result<(), WorktreeCliError> {
    if proof.and_then(|proof| Oid::from_str(proof).ok()) == Some(head) {
        return Ok(());
    }
    verify_expected_remote_head(branch, expected, Some(head))
}

/// What a pre-push hook checked: the local head it saw and the remote value it
/// was told about. A pinned push sends exactly `head` and leases on `remote`
/// (`None` = the branch must not exist on the remote).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PushPin {
    pub head: Oid,
    pub remote: Option<Oid>,
}

/// Push `refs/heads/<branch>` over https (token) or a local/public remote.
/// With `merge_check_base`, the push refuses a head that conflicts with
/// `origin/<base>` (see [`check_mergeable`]).
#[allow(clippy::too_many_arguments)]
pub fn push_branch(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    branch: &str,
    pin: Option<PushPin>,
    expected_remote_head_sha: Option<&str>,
    already_landed_proof_sha: Option<&str>,
    merge_check_base: Option<&str>,
    policy: RetryPolicy,
) -> Attempted<String> {
    push_branch_with_permission(
        bare_path,
        url,
        credential,
        branch,
        pin,
        expected_remote_head_sha,
        already_landed_proof_sha,
        merge_check_base,
        policy,
        None,
    )
}

/// The tracking-ref refresh before a merge check or push: a negotiated
/// `+refs/heads/*:refs/remotes/origin/*` fetch with prune and followed tags.
/// The network deadline bounds it until libgit2 resolves the deltas of a
/// fully received pack; an attempt past that point applies its refs and
/// succeeds.
fn refresh_tracking_refs(
    repo: &Repository,
    url: &str,
    credential: &Credential,
    policy: RetryPolicy,
) -> Attempted<FetchSummary> {
    let deadline = default_deadline(None, None, GIT_NETWORK_OPERATION_TIMEOUT);
    with_retry_control(
        "git fetch origin",
        policy,
        deadline,
        None,
        LateSuccess::Accept,
        || {
            fetch_attempt(
                repo,
                url,
                credential,
                &["+refs/heads/*:refs/remotes/origin/*"],
                AutotagOption::Auto,
                deadline,
                None,
                DeadlineScope::UntilIndexing,
                Transfer::Negotiated,
            )
        },
    )
}

/// Fetch origin, then require the local head of `branch` to merge cleanly
/// into the fetched `refs/remotes/origin/<base>`. A failed fetch fails the
/// check, since a cached base proves nothing about the remote's.
pub fn check_mergeable(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    branch: &str,
    base: &str,
    expected_remote_head_sha: Option<&str>,
    policy: RetryPolicy,
) -> Attempted<()> {
    init_tls_roots();
    let local_ref = format!("refs/heads/{branch}");
    if !crate::wire::valid_branch_name(branch) {
        return Attempted {
            result: Err(WorktreeCliError::CommandFailed(format!(
                "refusing to check: invalid branch name {branch:?}"
            ))),
            attempts: 0,
        };
    }
    let repo = match open_bare(bare_path) {
        Ok(repo) => repo,
        Err(error) => {
            return Attempted {
                result: Err(error),
                attempts: 0,
            }
        }
    };
    let fetched = refresh_tracking_refs(&repo, url, credential, policy);
    let result = fetched.result.and_then(|_| {
        let head = repo.refname_to_id(&local_ref).map_err(|error| {
            WorktreeCliError::CommandFailed(format!(
                "branch {branch} has no resolvable head: {}",
                error.message()
            ))
        })?;
        if expected_remote_head_sha.is_some() {
            let remote = repo
                .refname_to_id(&format!("refs/remotes/origin/{branch}"))
                .ok();
            if remote == Some(head) {
                return Ok(());
            }
            verify_expected_remote_head(branch, expected_remote_head_sha, remote)?;
        }
        ensure_mergeable(&repo, branch, head, base)
    });
    Attempted {
        result,
        attempts: fetched.attempts,
    }
}

/// Inspect two freshly fetched refs without updating an index, branch or worktree.
pub fn inspect_mergeability(
    bare_path: &Path,
    branch: &str,
    base: &str,
    expected: &str,
) -> Result<(String, String, bool), WorktreeCliError> {
    let repo = open_bare(bare_path)?;
    let fail = |error: git2::Error| {
        WorktreeCliError::CommandFailed(format!("mergeability inspection: {}", error.message()))
    };
    let head = repo
        .refname_to_id(&format!("refs/remotes/origin/{branch}"))
        .map_err(fail)?;
    if !head.to_string().eq_ignore_ascii_case(expected) {
        return Err(WorktreeCliError::CommandFailed(
            "mergeability inspection source head moved".into(),
        ));
    }
    let base_oid = repo
        .refname_to_id(&format!("refs/remotes/origin/{base}"))
        .map_err(fail)?;
    let index = merge_index(&repo, head, base_oid).map_err(fail)?;
    Ok((
        head.to_string(),
        base_oid.to_string(),
        !index.has_conflicts(),
    ))
}

fn merge_index(repo: &Repository, head: Oid, base: Oid) -> Result<git2::Index, git2::Error> {
    let ours = repo.find_commit(head)?;
    let theirs = repo.find_commit(base)?;
    repo.merge_commits(&ours, &theirs, None)
}

/// Require `head` to merge cleanly into `refs/remotes/origin/<base>`, merging
/// in memory (no worktree, nothing written). A base ref that does not resolve
/// passes: the remote has no such branch to merge into.
fn ensure_mergeable(
    repo: &Repository,
    branch: &str,
    head: Oid,
    base: &str,
) -> Result<(), WorktreeCliError> {
    let fail = |what: &str, error: git2::Error| {
        WorktreeCliError::CommandFailed(format!(
            "merge check against origin/{base}: {what}: {}",
            error.message()
        ))
    };
    let base_oid = match repo.refname_to_id(&format!("refs/remotes/origin/{base}")) {
        Ok(oid) => oid,
        Err(error) if error.code() == ErrorCode::NotFound => return Ok(()),
        Err(error) => return Err(fail("resolve base", error)),
    };
    let index = merge_index(repo, head, base_oid).map_err(|e| fail("merge", e))?;
    if !index.has_conflicts() {
        return Ok(());
    }
    let mut paths = Vec::new();
    for conflict in index.conflicts().map_err(|e| fail("read conflicts", e))? {
        let conflict = conflict.map_err(|e| fail("read conflicts", e))?;
        let sides = [conflict.our, conflict.their];
        let mut named = false;
        for entry in sides.iter().flatten() {
            paths.push(String::from_utf8_lossy(&entry.path).into_owned());
            named = true;
        }
        if !named {
            if let Some(entry) = conflict.ancestor {
                paths.push(String::from_utf8_lossy(&entry.path).into_owned());
            }
        }
    }
    paths.sort();
    paths.dedup();
    Err(WorktreeCliError::MergeConflict {
        branch: branch.to_string(),
        base_branch: base.to_string(),
        paths,
    })
}

/// The remote's current `refs/heads/<branch>`, or `None` when the branch does
/// not exist there. Lists the remote's advertised refs in-process with the
/// same origin-bound credential as a push; writes no refs.
pub fn remote_branch_head(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    branch: &str,
    policy: RetryPolicy,
) -> Attempted<Option<Oid>> {
    init_tls_roots();
    let refname = format!("refs/heads/{branch}");
    if !crate::wire::valid_branch_name(branch) {
        return Attempted {
            result: Err(WorktreeCliError::CommandFailed(format!(
                "refusing to list: invalid branch name {branch:?}"
            ))),
            attempts: 0,
        };
    }
    let repo = match open_bare(bare_path) {
        Ok(repo) => repo,
        Err(error) => {
            return Attempted {
                result: Err(error),
                attempts: 0,
            }
        }
    };
    with_retry("git ls-remote origin", policy, |deadline| {
        let origin = origin_of(url);
        let secret_requests = Cell::new(0);
        let username_requests = Cell::new(0);
        let host_checked = Cell::new(false);
        let mut callbacks = transport_callbacks(
            url,
            credential,
            &secret_requests,
            &username_requests,
            &host_checked,
            deadline,
            None,
        );
        callbacks.sideband_progress(move |_| deadline.is_none_or(FetchDeadline::active));
        callbacks.transfer_progress(move |_| deadline.is_none_or(FetchDeadline::active));

        let proxy = proxy_for(origin.as_ref());
        let mut proxy_options = ProxyOptions::new();
        if let Some(proxy) = proxy.as_deref() {
            proxy_options.url(proxy);
        }
        anonymous_remote(&repo, url)?;
        https::run(url, credential, deadline, None, |transport_url| {
            let mut remote = anonymous_remote(&repo, transport_url)?;
            credential.verify_attempt(url, deadline, None)?;
            let direction = if credential.is_pinned_ssh() {
                git2::Direction::Fetch
            } else {
                git2::Direction::Push
            };
            let mut connection =
                remote.connect_auth(direction, Some(callbacks), Some(proxy_options))?;
            let head = advertised_refs(connection.remote())?
                .into_iter()
                .find(|head| head.name == refname.as_bytes())
                .map(|head| head.oid);
            Ok(head)
        })
    })
}

/// Prefetch and push each own an operation budget: the network worst case
/// for this function is two GIT_NETWORK_OPERATION_TIMEOUT budgets.
#[allow(clippy::too_many_arguments)]
pub(crate) fn push_branch_with_permission(
    bare_path: &Path,
    url: &str,
    credential: &Credential,
    branch: &str,
    pin: Option<PushPin>,
    expected_remote_head_sha: Option<&str>,
    already_landed_proof_sha: Option<&str>,
    merge_check_base: Option<&str>,
    policy: RetryPolicy,
    permission: Option<&crate::repo::SshPushPermission<'_>>,
) -> Attempted<String> {
    init_tls_roots();
    let ssh = credential.is_pinned_ssh();
    if ssh && permission.is_none() {
        return Attempted {
            result: Err(WorktreeCliError::PermissionDenied(
                "pinned SSH push requires a final permission check".into(),
            )),
            attempts: 0,
        };
    }
    if permission.is_some() && !ssh {
        return Attempted {
            result: Err(WorktreeCliError::CommandFailed(
                "SSH push permission requires a pinned SSH target".into(),
            )),
            attempts: 0,
        };
    }
    if ssh && merge_check_base.is_some() {
        return Attempted {
            result: Err(WorktreeCliError::CommandFailed(
                "SSH push cannot refresh a merge-check base".into(),
            )),
            attempts: 0,
        };
    }
    let local_ref = format!("refs/heads/{branch}");
    if !crate::wire::valid_branch_name(branch) {
        return Attempted {
            result: Err(WorktreeCliError::CommandFailed(format!(
                "refusing to push: invalid branch name {branch:?}"
            ))),
            attempts: 0,
        };
    }
    let repo = match open_bare(bare_path) {
        Ok(repo) => repo,
        Err(error) => {
            return Attempted {
                result: Err(error),
                attempts: 0,
            }
        }
    };

    if let Err(message) =
        crate::wire::validate_push_proof(expected_remote_head_sha, already_landed_proof_sha)
    {
        return Attempted {
            result: Err(WorktreeCliError::CommandFailed(message)),
            attempts: 0,
        };
    }
    let explicit_expected = match expected_remote_head_sha.map(Oid::from_str).transpose() {
        Ok(expected) => expected,
        Err(error) => {
            return Attempted {
                result: Err(WorktreeCliError::CommandFailed(format!(
                    "invalid expectedRemoteHeadSha: {error}"
                ))),
                attempts: 0,
            }
        }
    };
    let tracking_ref = format!("refs/remotes/origin/{branch}");
    let head = match repo.refname_to_id(&local_ref) {
        Ok(oid) => oid,
        Err(error) => {
            return Attempted {
                result: Err(WorktreeCliError::CommandFailed(format!(
                    "branch {branch} has no resolvable head: {}",
                    error.message()
                ))),
                attempts: 0,
            }
        }
    };
    if let Some(pin) = pin {
        if head != pin.head {
            return Attempted {
                result: Err(WorktreeCliError::CommandFailed(format!(
                    "branch {branch} moved during pre-push hook: hook checked {}, branch is at {head}",
                    pin.head
                ))),
                attempts: 0,
            };
        }
    }
    // SSH observes only the advertised ref. An unverified path must not
    // populate or prune refs, tags, or objects in the owned checkout.
    let observed = if ssh {
        remote_branch_head(bare_path, url, credential, branch, policy)
    } else {
        let fetched = refresh_tracking_refs(&repo, url, credential, policy);
        Attempted {
            result: fetched
                .result
                .map(|_| repo.refname_to_id(&tracking_ref).ok()),
            attempts: fetched.attempts,
        }
    };
    let observed_head = match observed.result {
        Ok(actual) if actual == Some(head) => {
            return Attempted {
                result: verify_already_landed(
                    branch,
                    expected_remote_head_sha,
                    already_landed_proof_sha,
                    head,
                )
                .and_then(|()| {
                    if let Some(permission) = permission {
                        permission(GIT_NETWORK_OPERATION_TIMEOUT)?;
                    }
                    Ok(head.to_string())
                }),
                attempts: observed.attempts,
            };
        }
        Ok(actual) => {
            if let Err(error) =
                verify_expected_remote_head(branch, expected_remote_head_sha, actual)
            {
                return Attempted {
                    result: Err(error),
                    attempts: observed.attempts,
                };
            }
            actual
        }
        Err(error) => {
            if merge_check_base.is_some() || matches!(credential, Credential::Verified(_)) {
                return Attempted {
                    result: Err(error),
                    attempts: observed.attempts,
                };
            }
            tracing::debug!(branch, %error, "pre-push fetch failed; continuing with current tracking refs");
            repo.refname_to_id(&tracking_ref).ok()
        }
    };
    // The boundary check: `head` against the base this fetch just brought in.
    // Negotiation below sends `head` and nothing else.
    if let Some(base) = merge_check_base {
        if let Err(error) = ensure_mergeable(&repo, branch, head, base) {
            return Attempted {
                result: Err(error),
                attempts: 0,
            };
        }
    }
    let checked_head = merge_check_base.map(|_| head);

    // Unpinned: the lease is the tracking ref. Absent tracking ref: the branch
    // is new or was deleted remotely, so the push may overwrite whatever is
    // there, as `--force` would. Pinned: the lease is the remote value the
    // pre-push hook was told about, and an absent one must stay absent.
    enum Lease {
        Any,
        At(Oid),
        Absent,
    }
    let lease = if let Some(expected) = explicit_expected {
        Lease::At(expected)
    } else {
        match pin {
            Some(PushPin {
                remote: Some(remote),
                ..
            }) => Lease::At(remote),
            Some(PushPin { remote: None, .. }) => Lease::Absent,
            None => observed_head.map_or(if ssh { Lease::Absent } else { Lease::Any }, Lease::At),
        }
    };

    let pushed: RefCell<Option<Oid>> = RefCell::new(None);
    let lease_refusal: RefCell<Option<WorktreeCliError>> = RefCell::new(None);
    let authorized_attempt = Cell::new(false);
    let explicit_rejection = Cell::new(false);
    let permission_refusal = RefCell::new(None);
    let write_policy = if ssh {
        RetryPolicy {
            attempts: 1,
            ..policy
        }
    } else {
        policy
    };
    let label = format!("git push origin {branch}");
    let attempted = with_retry(&label, write_policy, |deadline| {
        *pushed.borrow_mut() = None;
        *lease_refusal.borrow_mut() = None;
        // Preserve negotiation evidence if a later retry fails before connecting.
        let origin = origin_of(url);
        let secret_requests = Cell::new(0);
        let username_requests = Cell::new(0);
        let rejection: RefCell<Option<String>> = RefCell::new(None);
        let host_checked = Cell::new(false);
        let mut callbacks = transport_callbacks(
            url,
            credential,
            &secret_requests,
            &username_requests,
            &host_checked,
            deadline,
            None,
        );
        callbacks.sideband_progress(move |_| deadline.is_none_or(FetchDeadline::active));
        callbacks.transfer_progress(move |_| deadline.is_none_or(FetchDeadline::active));

        callbacks.push_negotiation(|updates| {
            if let Some(deadline) = deadline {
                deadline.check_git()?;
            }
            let [update] = updates else {
                if updates.is_empty() {
                    if !authorized_attempt.get() {
                        if let Err(error) = verify_already_landed(
                            branch,
                            expected_remote_head_sha,
                            already_landed_proof_sha,
                            head,
                        ) {
                            *lease_refusal.borrow_mut() = Some(error);
                            return Err(policy_error("remote head moved before negotiation"));
                        }
                    }
                    return Ok(());
                }
                return Err(policy_error("push would update more than one ref"));
            };
            if update.dst_refname() != Ok(local_ref.as_str()) {
                return Err(policy_error(
                    "push targets a ref other than the requested branch",
                ));
            }
            if update.dst().is_zero() {
                return Err(policy_error("push would delete the branch"));
            }
            if update.src() == head && update.dst() == head {
                if !authorized_attempt.get() {
                    if let Err(error) = verify_already_landed(
                        branch,
                        expected_remote_head_sha,
                        already_landed_proof_sha,
                        head,
                    ) {
                        *lease_refusal.borrow_mut() = Some(error);
                        return Err(policy_error("remote head moved before negotiation"));
                    }
                }
                return Ok(());
            }
            match lease {
                Lease::Any => {}
                Lease::At(expected) => {
                    if update.src() != expected {
                        if explicit_expected.is_some() {
                            *lease_refusal.borrow_mut() =
                                Some(WorktreeCliError::ExpectedRemoteHeadMoved {
                                    branch: branch.into(),
                                    expected: expected.to_string(),
                                    actual: (!update.src().is_zero())
                                        .then(|| update.src().to_string()),
                                });
                        }
                        return Err(policy_error(&format!(
                            "stale lease: remote {local_ref} is at {}, expected {expected}",
                            update.src()
                        )));
                    }
                }
                Lease::Absent => {
                    if !update.src().is_zero() {
                        return Err(policy_error(&format!(
                            "stale lease: remote {local_ref} is at {}, expected it absent",
                            update.src()
                        )));
                    }
                }
            }
            if pin.is_some_and(|pin| update.dst() != pin.head) {
                return Err(policy_error(&format!(
                    "push would send {}, but the pre-push hook checked another commit",
                    update.dst()
                )));
            }
            if let Some(checked) = checked_head {
                if update.dst() != checked {
                    return Err(policy_error(&format!(
                    "branch {branch} moved after the merge check: checked {checked}, sending {}",
                    update.dst()
                )));
                }
            }
            if explicit_expected.is_some() && update.dst() != head {
                return Err(policy_error("local branch moved before negotiation"));
            }
            authorized_attempt.set(true);
            *pushed.borrow_mut() = Some(update.dst());
            Ok(())
        });
        callbacks.push_update_reference(|refname, status| {
            if let Some(deadline) = deadline {
                deadline.check_git()?;
            }
            if let Some(status) = status {
                explicit_rejection.set(true);
                *rejection.borrow_mut() = Some(format!("remote rejected {refname}: {status}"));
            }
            Ok(())
        });
        let proxy = proxy_for(origin.as_ref());
        let mut proxy_options = ProxyOptions::new();
        if let Some(proxy) = proxy.as_deref() {
            proxy_options.url(proxy);
        }
        let mut options = PushOptions::new();
        options
            .remote_callbacks(callbacks)
            .proxy_options(proxy_options)
            .follow_redirects(RemoteRedirect::Initial);
        anonymous_remote(&repo, url)?;
        https::run(url, credential, deadline, None, |transport_url| {
            let mut remote = anonymous_remote(&repo, transport_url)?;
            credential.verify_attempt(url, deadline, None)?;
            if let Some(permission) = permission {
                let remaining = deadline.map_or(GIT_NETWORK_OPERATION_TIMEOUT, |d| d.remaining());
                if let Err(error) = permission(remaining) {
                    *permission_refusal.borrow_mut() = Some(error);
                    return Err(policy_error("SSH push permission not granted"));
                }
                if let Some(deadline) = deadline {
                    deadline.check_git()?;
                }
            }
            remote.push(&[format!("+{local_ref}:{local_ref}")], Some(&mut options))
        })?;
        drop(options);
        if let Some(message) = rejection.borrow_mut().take() {
            return Err(policy_error(&message));
        }
        Ok(())
    });

    if let Some(refusal) = permission_refusal.into_inner() {
        return Attempted {
            result: Err(refusal),
            attempts: attempted.attempts,
        };
    }
    let mut outcome = attempted.result;
    if let Some(refusal) = lease_refusal.borrow_mut().take() {
        outcome = Err(refusal);
    }
    // A receive-pack can reject an old-ref CAS after negotiation, or lose its reply.
    // Reconcile from fresh authenticated evidence, never a cached tracking ref.
    if outcome.is_err() && explicit_expected.is_some() && authorized_attempt.get() {
        if let Ok(actual) = remote_branch_head(bare_path, url, credential, branch, policy).result {
            let intended = pushed.borrow().unwrap_or(head);
            if actual == Some(intended) {
                *pushed.borrow_mut() = Some(intended);
                outcome = Ok(());
            } else if let Err(refusal) =
                verify_expected_remote_head(branch, expected_remote_head_sha, actual)
            {
                outcome = Err(refusal);
            }
        }
    }
    if explicit_expected.is_some() && authorized_attempt.get() && !explicit_rejection.get() {
        outcome = outcome.map_err(|source| {
            if source.error_class() == crate::types::ErrorClass::RemoteHeadMoved {
                source
            } else {
                WorktreeCliError::PushUnconfirmed {
                    attempted_head_sha: head.to_string(),
                    source: Box::new(source),
                }
            }
        });
    }
    let result = outcome.map(|()| {
        let head = pushed.borrow().unwrap_or(head);
        if let Err(error) = repo.reference(&tracking_ref, head, true, "unc: push") {
            tracing::debug!(branch, error = %error.message(), "could not update tracking ref after push");
        }
        head.to_string()
    });
    Attempted {
        result,
        attempts: attempted.attempts,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WorkflowCredential {
    PersonalAccessToken,
    GithubApp,
    OauthApp,
}

impl WorkflowCredential {
    fn diagnostic(self) -> &'static str {
        match self {
            Self::PersonalAccessToken => "the personal access token cannot update .github/workflows: grant workflow scope for a classic PAT or Workflows write for a fine-grained PAT, reconnect it, then retry the push.",
            Self::GithubApp => "the GitHub App cannot update .github/workflows: grant Workflows write and approve the updated installation permissions, then retry the push.",
            Self::OauthApp => "the OAuth token cannot update .github/workflows: grant the workflow scope, reconnect it, then retry the push.",
        }
    }
}

fn workflow_scope_rejection(message: &str) -> Option<WorkflowCredential> {
    let status = message
        .strip_prefix("remote rejected ")
        .and_then(|wrapped| wrapped.split_once(": "))
        .map_or(message, |(_, status)| status);
    let status = status.to_ascii_lowercase();
    let refusal = status.strip_prefix("refusing to allow ")?;
    let (actor, update) = refusal.split_once(" to create or update workflow ")?;
    let credential = match actor {
        "a personal access token" => WorkflowCredential::PersonalAccessToken,
        "a github app" => WorkflowCredential::GithubApp,
        "an oauth app" => WorkflowCredential::OauthApp,
        _ => return None,
    };
    let (_, permission) = update.rsplit_once(" without ")?;
    let permission = permission.replace(['`', '\'', '"'], "");
    matches!(
        permission.trim().trim_end_matches('.'),
        "workflow scope" | "workflows permission"
    )
    .then_some(credential)
}

fn policy_error(message: &str) -> git2::Error {
    git2::Error::new(ErrorCode::GenericError, ErrorClass::Reference, message)
}

#[cfg(test)]
pub(crate) mod test_forge;
#[cfg(test)]
mod tests;
