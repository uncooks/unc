//! `opencode auth`, driven from the unc UI.
//!
//! The runtime owns this because credentials belong to the host opencode runs
//! on: nothing here is persisted control-plane side, and an ack carries back
//! only what a provider list needs — id, connection state, credential type,
//! where the credential comes from. No key material ever crosses the wire
//! outward.
//!
//! Three shapes of work:
//!
//! - **api keys and logout.** opencode exposes no HTTP route for these; its
//!   CLI calls `auth.set` directly. So unc writes `auth.json` itself, which
//!   for an `{"type":"api", key, metadata}` entry is byte-identical to what
//!   `opencode auth login` produces. (No api-type method in 1.18.30 declares
//!   an `authorize` hook, and `/provider/auth` does not say whether one
//!   exists, so a future opencode release that adds one would be skipped
//!   here. Known limitation.)
//! - **OAuth.** `authorize` and `callback` must hit one process, because the
//!   PKCE verifier and device state live in its memory. That process is the
//!   auth helper, and it runs against a private store so its own `auth.set`
//!   never touches the real file — see `opencode_auth_helper`.
//! - **Model re-discovery.** A credential change means new models. The
//!   handler re-reads `GET /provider` and replaces the opencode adapter's
//!   entry in the shared catalog, so the picker and the next handshake both
//!   see them without restarting the runtime.
//!
//! Two flows are deliberately absent. `opencode auth login <url>` executes a
//! command named by a remote `/.well-known/opencode` document on the runtime
//! host. And an OAuth method that binds a localhost redirect hands back a
//! `redirect_uri=http://localhost:PORT` the user's browser cannot reach when
//! the runtime is remote; those are refused with the provider's headless
//! method named instead.

use crate::kbs::SecretMap;
#[cfg(test)]
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use super::catalog::AdapterCatalog;
use super::opencode_auth_helper::{AuthHelper, HelperError, HelperPin, Ready};
use super::opencode_auth_registry as registry;
use super::opencode_auth_store::{self as store, StoreLock};
use super::opencode_models::ProviderModel;
use crate::safe_remove::PinnedRoot;
use crate::types::{ModelEntry, OpencodeAuthOp};

/// Adapter id whose catalog entry a credential change replaces.
const ADAPTER_ID: &str = "opencode";
/// Budget for the helper's own HTTP routes.
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
/// Cap on a background OAuth callback. Copilot's device flow loops until the
/// user code expires, which is longer than anyone will wait at a form.
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(600);
/// A login abandoned for this long stops blocking the next one.
const SESSION_TIMEOUT: Duration = Duration::from_secs(600);

/// Every error a credential op can return, and the complete set of strings it
/// can produce.
///
/// The control plane records a rejected ack's error as a span attribute, so a
/// provider that echoes a submitted code or prompt input in an HTTP error body
/// would leak it there even though `Command::to_log` is clean. Nothing here
/// formats an upstream body or a submitted value.
#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("opencode is not installed on this runtime host")]
    NotInstalled,
    #[error("this runtime cannot manage opencode credentials")]
    Unavailable,
    #[error("opencode's credential store could not be located on this host")]
    NoStore,
    #[error("opencode's credential store could not be read")]
    StoreUnreadable,
    #[error("opencode's credential store could not be written")]
    StoreUnwritable,
    #[error("the opencode auth helper could not be started")]
    HelperUnavailable,
    #[error("provider_unreachable")]
    ProviderUnreachable,
    #[error("authorize_failed")]
    AuthorizeFailed,
    #[error("unknown provider")]
    UnknownProvider,
    #[error("that provider declares no login method at this index")]
    UnknownMethod,
    #[error("that provider has no stored credential to remove")]
    NoStoredCredential,
    #[error("the credential was written but opencode does not report the provider as connected")]
    WriteNotVisible,
    #[error("no login is in flight for that provider")]
    NoSession,
    #[error("that login does not take a code")]
    NotACodeLogin,
    #[error("invalid writer entry id")]
    InvalidEntryId,
    #[error("the writer registry could not be read")]
    RegistryUnreadable,
    #[error("a live opencode process is already registered for this agent")]
    WriterAlreadyRegistered,
    #[error(
        "an opencode process outside unc could not be ruled out, so the credential was not written"
    )]
    WriterScanInconclusive,
}

impl From<store::StoreError> for AuthError {
    fn from(e: store::StoreError) -> Self {
        match e {
            store::StoreError::NoDataHome => AuthError::NoStore,
            store::StoreError::NotAnObject(_) => AuthError::StoreUnreadable,
            store::StoreError::Io { .. } => AuthError::StoreUnwritable,
        }
    }
}

impl From<HelperError> for AuthError {
    fn from(e: HelperError) -> Self {
        match e {
            HelperError::NotInstalled => AuthError::NotInstalled,
            HelperError::NoRoot => AuthError::Unavailable,
            HelperError::Store(inner) => AuthError::from(inner),
            HelperError::NoListenUrl | HelperError::Io(_) => AuthError::HelperUnavailable,
        }
    }
}

/// Why an OAuth session ended without a credential. An allowlist: every one
/// of these is a fixed string, so no provider response can steer it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureReason {
    AuthorizeFailed,
    CallbackFailed,
    CodeRejected,
    ProviderUnreachable,
    TimedOut,
    Cancelled,
    EnvChanged,
}

impl FailureReason {
    fn as_str(self) -> &'static str {
        match self {
            FailureReason::AuthorizeFailed => "authorize_failed",
            FailureReason::CallbackFailed => "callback_failed",
            FailureReason::CodeRejected => "code_rejected",
            FailureReason::ProviderUnreachable => "provider_unreachable",
            FailureReason::TimedOut => "timed_out",
            FailureReason::Cancelled => "cancelled",
            FailureReason::EnvChanged => "env_changed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// The provider polls for the user's approval; unc runs `callback` in the
    /// background and the UI waits.
    Auto,
    /// The user brings a code back from the browser.
    Code,
}

impl Mode {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "auto" => Some(Mode::Auto),
            "code" => Some(Mode::Code),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Mode::Auto => "auto",
            Mode::Code => "code",
        }
    }
}

/// A finished session's result. The success arm carries the credential
/// ITSELF, not a flag: see [`capture_entry`].
type Outcome = Arc<std::sync::Mutex<Option<Result<Value, FailureReason>>>>;

/// The provider's entry in the private store right now, if any.
///
/// Read before the callback runs, so [`capture_new_entry`] can tell a
/// credential the login just earned from one that was already there.
async fn entry_before(private_auth: &Path, provider: &str) -> Option<Value> {
    let path = private_auth.to_owned();
    let provider = provider.to_owned();
    crate::blocking::run_blocking(move || {
        store::read_store(&path)
            .ok()
            .and_then(|store| store.get(&provider).cloned())
    })
    .await
    .ok()
    .flatten()
}

/// Lift the credential opencode wrote into memory, the moment it exists.
///
/// This is the only safe time to read it. The helper re-seeds its private
/// store from the real one on every request, so a later read could find the
/// credential already renamed away; `SeedHold` keeps that off the window
/// between the callback's write and this read.
///
/// The entry must have CHANGED. opencode's callback route answers 2xx and
/// writes nothing when the provider hook returns a success arm carrying
/// neither `key` nor `refresh` (verified against 1.18.30: a non-success arm
/// raises `ProviderAuthOauthCallbackFailed`, which is HTTP 400, but that
/// leaves the empty-success case). Returning whatever sits in the store would
/// then report the credential the provider ALREADY had as a fresh login, and
/// re-commit it over a newer one.
async fn capture_new_entry(
    private_auth: &Path,
    provider: &str,
    before: Option<&Value>,
) -> Result<Value, FailureReason> {
    let path = private_auth.to_owned();
    let provider = provider.to_owned();
    let before = before.cloned();
    crate::blocking::run_blocking(move || match store::read_store(&path) {
        Ok(store) => match store.get(&provider) {
            Some(entry) if Some(entry) != before.as_ref() => Ok(entry.clone()),
            _ => Err(FailureReason::CallbackFailed),
        },
        Err(_) => Err(FailureReason::CallbackFailed),
    })
    .await
    .unwrap_or(Err(FailureReason::CallbackFailed))
}

/// The login lock, held, or the answer for whoever could not have it.
enum LoginGate {
    Held(StoreLock),
    Blocked(Value),
}

struct OauthSession {
    /// Distinguishes this session from its successor, so an expiry timer that
    /// fires late cannot touch a login that started after it.
    id: u64,
    provider: String,
    method: usize,
    mode: Mode,
    url: String,
    instructions: Option<String>,
    started: Instant,
    /// Held for the session's lifetime so no credential write lands in the
    /// middle of a login whose final merge would reverse it. Released the
    /// moment the session reaches a terminal state, which is why a failed
    /// session no longer blocks the next login.
    login_lock: Option<StoreLock>,
    /// `None` while the callback is still running.
    outcome: Outcome,
    /// A merge for this session's credential is in flight, which is why the
    /// login lock is out of the session. A second caller must not read the
    /// missing lock as an expiry and void the session underneath it.
    committing: bool,
    /// The helper's private `auth.json` at the time the session started. A
    /// `mode:"code"` submission captures the credential out of it.
    private_auth: PathBuf,
    /// Keeps the idle reaper off the helper. A device flow can sit at a
    /// browser for longer than the idle timeout, and reaping the helper
    /// underneath it throws away an approval the user already gave.
    _helper_pin: HelperPin,
    task: Option<JoinHandle<()>>,
    /// Fires at the session deadline and releases the login lock. Without it
    /// an abandoned form holds a cross-process flock until the runtime exits:
    /// `PollOauth` is the only other thing that notices the deadline, and an
    /// abandoned form is precisely the case where nobody polls again.
    expiry: Option<JoinHandle<()>>,
}

impl OauthSession {
    fn terminal(&self) -> Option<Result<Value, FailureReason>> {
        self.outcome
            .lock()
            .ok()
            .and_then(|o| o.as_ref().map(Clone::clone))
    }

    fn finish(&mut self, result: Result<Value, FailureReason>) {
        let failed = result.is_err();
        if let Ok(mut slot) = self.outcome.lock() {
            slot.get_or_insert(result);
        }
        // A failed session holds nothing anyone needs, so it stops blocking
        // immediately. A SUCCESSFUL one still has to merge: dropping the lock
        // here would let another process write the same provider and have
        // this merge reverse it, both callers reporting success.
        if failed {
            self.login_lock = None;
        }
    }

    /// The deadline passed. The session is void: the lock goes, and so does
    /// any credential it captured.
    ///
    /// OVERWRITING the outcome is the point, not a detail. Releasing the lock
    /// while leaving an `Ok(entry)` behind lets another process win a newer
    /// login for the same provider and then have a late poll merge the stale
    /// entry over it, both writes reporting success. Wedging every other
    /// writer for the life of the process is worse than losing a login the
    /// user walked away from, and so is quietly reversing someone else's.
    fn expire(&mut self) {
        if let Ok(mut slot) = self.outcome.lock() {
            *slot = Some(Err(FailureReason::TimedOut));
        }
        self.login_lock = None;
    }
}

impl Drop for OauthSession {
    fn drop(&mut self) {
        for task in [self.task.take(), self.expiry.take()].into_iter().flatten() {
            task.abort();
        }
    }
}

/// Everything the credential ops need that outlives one command.
pub struct OpencodeAuthState {
    helper: Arc<AuthHelper>,
    /// Shared so the expiry timer can reach it without an `Arc<Self>`.
    session: Arc<Mutex<Option<OauthSession>>>,
    next_session_id: AtomicU64,
    client: Result<reqwest::Client, reqwest::Error>,
    /// A login abandoned for this long stops blocking the next one.
    session_timeout: Duration,
    /// Cap on a background OAuth callback.
    callback_timeout: Duration,
    /// Where the writer guard looks for opencode processes unc did not
    /// launch: [`registry::PROC_ROOT`] in production.
    proc_root: PathBuf,
}

impl OpencodeAuthState {
    pub fn new(root: Option<PinnedRoot>) -> Arc<Self> {
        Self::with_timeouts(
            root,
            SESSION_TIMEOUT,
            CALLBACK_TIMEOUT,
            PathBuf::from(registry::PROC_ROOT),
        )
    }

    /// The state with explicit caps and process table. `session_timeout`
    /// bounds an abandoned login, `callback_timeout` bounds a background
    /// OAuth callback, and `proc_root` is where the writer guard enumerates
    /// opencode processes unc did not launch. `new` passes the ten-minute
    /// production caps and [`registry::PROC_ROOT`].
    pub fn with_timeouts(
        root: Option<PinnedRoot>,
        session_timeout: Duration,
        callback_timeout: Duration,
        proc_root: PathBuf,
    ) -> Arc<Self> {
        let helper = AuthHelper::new(root);
        helper.sweep_orphans();
        Arc::new(Self {
            helper,
            session: Arc::new(Mutex::new(None)),
            next_session_id: AtomicU64::new(1),
            client: crate::http_timeouts::finite_client(HTTP_TIMEOUT),
            session_timeout,
            callback_timeout,
            proc_root,
        })
    }

    /// Kill the helper and drop any pending session. Called on engine
    /// shutdown.
    pub async fn shutdown(&self) {
        if let Some(mut session) = self.session.lock().await.take() {
            session.finish(Err(FailureReason::Cancelled));
        }
        self.helper.shutdown().await;
    }

    /// Run one credential op.
    pub async fn handle(
        &self,
        op: &OpencodeAuthOp,
        env: &SecretMap,
        catalog: &AdapterCatalog,
    ) -> Result<Value, AuthError> {
        let effective = store::effective_env(env);
        let auth_path = store::auth_file(&effective)?;
        match op {
            OpencodeAuthOp::List => self.list(&effective, &auth_path).await,
            OpencodeAuthOp::SetApiKey {
                provider,
                key,
                metadata,
            } => {
                self.set_api_key(&effective, &auth_path, provider, key, metadata, catalog)
                    .await
            }
            OpencodeAuthOp::Logout { provider } => {
                self.logout(&effective, &auth_path, provider, catalog).await
            }
            OpencodeAuthOp::BeginOauth {
                provider,
                method,
                inputs,
            } => {
                self.begin_oauth(&effective, &auth_path, provider, *method, inputs)
                    .await
            }
            OpencodeAuthOp::PollOauth { provider } => {
                self.poll_oauth(&effective, &auth_path, provider, catalog)
                    .await
            }
            OpencodeAuthOp::SubmitCode { provider, code } => {
                self.submit_code(&effective, &auth_path, provider, code, catalog)
                    .await
            }
            OpencodeAuthOp::CancelOauth { provider } => self.cancel_oauth(provider).await,
            OpencodeAuthOp::ClearWriter { entry_id } => {
                Self::clear_writer(&auth_path, entry_id).await
            }
            OpencodeAuthOp::RefreshModels { changed_provider } => {
                let ready = self.helper.ensure(&effective, &auth_path).await?;
                self.note_helper_replacement(&ready).await;
                let models = self
                    .refresh_models(&ready, changed_provider.as_deref(), catalog)
                    .await?;
                Ok(json!({"status": "ok", "models": models}))
            }
        }
    }

    // ---------------------------------------------------------------- list

    async fn list(&self, effective: &SecretMap, auth_path: &Path) -> Result<Value, AuthError> {
        let ready = self.helper.ensure(effective, auth_path).await?;
        self.note_helper_replacement(&ready).await;
        let providers_response = self.get_json(&ready, "/provider").await?;
        let methods_response = self.get_json(&ready, "/provider/auth").await?;
        let source = auth_path.to_owned();
        let stored = blocking(move || Ok(store::read_store(&source)?)).await?;

        let connected: HashSet<&str> = providers_response
            .get("connected")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let auth_content = store::auth_content_providers(effective);
        let content_providers: HashSet<String> = match &auth_content {
            Some(Ok(providers)) => providers.iter().cloned().collect(),
            _ => HashSet::new(),
        };

        let mut rows = Vec::new();
        for provider in providers_response
            .get("all")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default()
        {
            let Some(id) = provider.get("id").and_then(Value::as_str) else {
                continue;
            };
            let env_vars: Vec<String> = provider
                .get("env")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        // Only a variable NAME crosses the wire. Its value is
                        // the credential.
                        .filter(|name| effective.contains_key(*name))
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let credential_type = store::entry_type(&stored, id);
            let source = if content_providers.contains(id) {
                "authContent"
            } else {
                match (credential_type.is_some(), !env_vars.is_empty()) {
                    (true, true) => "both",
                    (true, false) => "file",
                    (false, true) => "env",
                    (false, false) => "none",
                }
            };
            rows.push(json!({
                "id": id,
                "name": provider.get("name").and_then(Value::as_str).unwrap_or(id),
                "connected": connected.contains(id),
                "credentialType": credential_type,
                "source": source,
                "envVars": env_vars,
                "methods": methods_for(&methods_response, id),
            }));
        }
        // Connected first, then alphabetical: 221 rows is a search problem,
        // and the handful that are set up are what a user came for.
        rows.sort_by(|a, b| {
            let connected =
                |row: &Value| row.get("connected").and_then(Value::as_bool) != Some(true);
            let id = |row: &Value| {
                row.get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string()
            };
            connected(a).cmp(&connected(b)).then(id(a).cmp(&id(b)))
        });

        // Every live session, not only a pending one. A session that captured
        // its credential and has not committed it still holds the login lock,
        // so hiding it leaves a remounted form with no poll to finish it and
        // no cancel to release it, while `Sign in` answers `blockedByLogin`.
        // A session whose outcome is a failure is cleared rather than
        // reported: it holds nothing and blocks nothing.
        let login = self.session.lock().await.as_ref().and_then(|session| {
            matches!(session.terminal(), None | Some(Ok(_))).then(|| {
                json!({
                    "provider": session.provider,
                    "mode": session.mode.as_str(),
                    "url": session.url,
                    "instructions": session.instructions,
                })
            })
        });

        Ok(json!({
            "status": "ok",
            "providers": rows,
            "authContent": match auth_content {
                Some(Ok(providers)) => json!({"providers": providers, "parseError": Value::Null}),
                Some(Err(message)) => json!({"providers": [], "parseError": message}),
                None => Value::Null,
            },
            "login": login,
        }))
    }

    // ------------------------------------------------------------ api keys

    async fn set_api_key(
        &self,
        effective: &SecretMap,
        auth_path: &Path,
        provider: &str,
        key: &str,
        metadata: &SecretMap,
        catalog: &AdapterCatalog,
    ) -> Result<Value, AuthError> {
        if let Some(blocked) = auth_content_block(effective) {
            return Ok(blocked);
        }
        let login_lock = match self.login_gate(auth_path).await? {
            LoginGate::Blocked(blocked) => return Ok(blocked),
            LoginGate::Held(lock) => lock,
        };
        let mut entry = Map::new();
        entry.insert("type".into(), json!("api"));
        entry.insert("key".into(), json!(key));
        if !metadata.is_empty() {
            entry.insert(
                "metadata".into(),
                Value::Object(
                    metadata
                        .iter()
                        .map(|(k, v)| (k.clone(), json!(v.as_str())))
                        .collect::<Map<String, Value>>(),
                ),
            );
        }
        let committed = commit(
            auth_path,
            &self.proc_root,
            Change::Merge(provider.to_string(), Value::Object(entry)),
        )
        .await?;
        drop(login_lock);
        match committed {
            Committed::Blocked(blocked) => Ok(blocked),
            Committed::Done => {
                self.verify_and_refresh(effective, auth_path, provider, catalog, "api")
                    .await
            }
        }
    }

    async fn logout(
        &self,
        effective: &SecretMap,
        auth_path: &Path,
        provider: &str,
        catalog: &AdapterCatalog,
    ) -> Result<Value, AuthError> {
        if let Some(blocked) = auth_content_block(effective) {
            return Ok(blocked);
        }
        let login_lock = match self.login_gate(auth_path).await? {
            LoginGate::Blocked(blocked) => return Ok(blocked),
            LoginGate::Held(lock) => lock,
        };
        let committed = commit(
            auth_path,
            &self.proc_root,
            Change::Remove(provider.to_string()),
        )
        .await?;
        drop(login_lock);
        match committed {
            Committed::Blocked(blocked) => Ok(blocked),
            Committed::Done => {
                // A logout passes no changed provider: it has left
                // `connected` and contributes no models to prioritize.
                let ready = self.helper.ensure(effective, auth_path).await?;
                self.note_helper_replacement(&ready).await;
                let models = self.refresh_models(&ready, None, catalog).await?;
                Ok(json!({
                    "status": "ok",
                    "provider": provider,
                    "credentialType": Value::Null,
                    "models": models,
                }))
            }
        }
    }

    // --------------------------------------------------------------- oauth

    async fn begin_oauth(
        &self,
        effective: &SecretMap,
        auth_path: &Path,
        provider: &str,
        method: usize,
        inputs: &SecretMap,
    ) -> Result<Value, AuthError> {
        if let Some(blocked) = auth_content_block(effective) {
            return Ok(blocked);
        }
        self.clear_finished_session().await;
        // One policy, stated once: while a login is in flight, a second
        // BeginOauth is refused, for the same provider or any other.
        let login_lock = match self.login_gate(auth_path).await? {
            LoginGate::Blocked(blocked) => return Ok(blocked),
            LoginGate::Held(lock) => lock,
        };
        // The completion merges the whole map, so it takes the same writer
        // guard a file write does. Checking now is what makes the refusal
        // useful: after a browser round trip the user has already worked for
        // a credential unc would have to throw away.
        if let Committed::Blocked(blocked) =
            commit(auth_path, &self.proc_root, Change::None).await?
        {
            return Ok(blocked);
        }
        // `login_lock` stays held from here into the session below. Releasing
        // it to re-acquire later would leave a window in which another login
        // starts and this one's final merge reverses it.

        let ready = self.helper.ensure(effective, auth_path).await?;
        self.note_helper_replacement(&ready).await;
        let methods = self.get_json(&ready, "/provider/auth").await?;
        let declared = methods_for(&methods, provider);
        let declared = declared.as_array().ok_or(AuthError::UnknownProvider)?;
        let chosen = declared.get(method).ok_or(AuthError::UnknownMethod)?;
        if chosen.get("type").and_then(Value::as_str) != Some("oauth") {
            return Err(AuthError::UnknownMethod);
        }

        let inputs: Map<String, Value> = inputs
            .iter()
            .map(|(key, value)| (key.clone(), json!(value.as_str())))
            .collect();
        let authorization = self
            .post_json(
                &ready,
                &format!("/provider/{provider}/oauth/authorize"),
                &json!({"method": method, "inputs": inputs}),
            )
            .await
            .map_err(|_| AuthError::AuthorizeFailed)?;
        let url = authorization
            .get("url")
            .and_then(Value::as_str)
            .ok_or(AuthError::AuthorizeFailed)?
            .to_string();
        let mode = authorization
            .get("method")
            .and_then(Value::as_str)
            .and_then(Mode::parse)
            .ok_or(AuthError::AuthorizeFailed)?;

        // A loopback redirect means the provider expects to be called back on
        // a port bound HERE. With the runtime on another host the user's
        // browser cannot reach it, so the flow would look like it started and
        // then silently never finish.
        if is_loopback_redirect(&url) {
            drop(login_lock);
            return Ok(json!({
                "status": "loopbackUnsupported",
                "headlessMethod": headless_method(declared),
            }));
        }

        let instructions = authorization
            .get("instructions")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|s| !s.is_empty());
        let outcome: Outcome = Arc::new(std::sync::Mutex::new(None));
        let task = match mode {
            Mode::Auto => Some(self.spawn_callback(&ready, provider, method, outcome.clone())),
            Mode::Code => None,
        };
        let id = self.next_session_id.fetch_add(1, Ordering::SeqCst);
        *self.session.lock().await = Some(OauthSession {
            id,
            provider: provider.to_string(),
            method,
            mode,
            url: url.clone(),
            instructions: instructions.clone(),
            started: Instant::now(),
            login_lock: Some(login_lock),
            outcome,
            private_auth: ready.private_auth_file(),
            committing: false,
            _helper_pin: self.helper.pin(),
            task,
            expiry: Some(self.arm_expiry(id)),
        });
        Ok(json!({
            "status": "ok",
            "mode": mode.as_str(),
            "url": url,
            "instructions": instructions,
        }))
    }

    /// Release the login lock at the session deadline, without needing
    /// another command to notice.
    fn arm_expiry(&self, id: u64) -> JoinHandle<()> {
        let sessions = Arc::clone(&self.session);
        let deadline = self.session_timeout;
        tokio::spawn(async move {
            tokio::time::sleep(deadline).await;
            if let Some(session) = sessions.lock().await.as_mut() {
                // A later session reuses the slot, and its own timer owns it.
                if session.id == id {
                    tracing::info!(
                        provider = %session.provider,
                        "opencode auth: login expired; releasing the login lock"
                    );
                    session.expire();
                }
            }
        })
    }

    /// `mode:"auto"`: the provider polls for the user's approval, so
    /// `callback` blocks until they act. Run in the background and park the
    /// result; `PollOauth` reads it.
    fn spawn_callback(
        &self,
        ready: &Ready,
        provider: &str,
        method: usize,
        outcome: Outcome,
    ) -> JoinHandle<()> {
        let url = format!(
            "{}/provider/{}/oauth/callback",
            ready.base_url,
            urlencoding(provider)
        );
        let body = json!({"method": method});
        let private_auth = ready.private_auth_file();
        let provider = provider.to_string();
        // Taken before the request and dropped with the task: no `ensure` can
        // re-seed the private store between opencode's write and the capture.
        let seed_hold = self.helper.hold_seed();
        // Its own client: the shared one's 30s timeout would abandon a device
        // flow the user is still working through.
        let callback_timeout = self.callback_timeout;
        let client = reqwest::Client::builder()
            .connect_timeout(crate::http_timeouts::HTTP_CONNECT_TIMEOUT)
            .timeout(callback_timeout)
            .build();
        tokio::spawn(async move {
            let _seed_hold = seed_hold;
            let before = entry_before(&private_auth, &provider).await;
            let result = tokio::time::timeout(callback_timeout, async {
                let client = client.as_ref().map_err(|error| {
                    tracing::error!(%error, "OpenCode auth callback HTTP client unavailable");
                    FailureReason::ProviderUnreachable
                })?;
                match client.post(&url).json(&body).send().await {
                    // Read the credential out of the private store HERE, while
                    // it is certain to be there.
                    Ok(response) if response.status().is_success() => {
                        capture_new_entry(&private_auth, &provider, before.as_ref()).await
                    }
                    Ok(_) => Err(FailureReason::CallbackFailed),
                    Err(_) => Err(FailureReason::ProviderUnreachable),
                }
            })
            .await
            .unwrap_or(Err(FailureReason::TimedOut));
            if let Ok(mut slot) = outcome.lock() {
                slot.get_or_insert(result);
            }
        })
    }

    async fn poll_oauth(
        &self,
        effective: &SecretMap,
        auth_path: &Path,
        provider: &str,
        catalog: &AdapterCatalog,
    ) -> Result<Value, AuthError> {
        {
            let mut guard = self.session.lock().await;
            let Some(session) = guard.as_mut() else {
                return Err(AuthError::NoSession);
            };
            if session.provider != provider {
                return Err(AuthError::NoSession);
            }
            if session.terminal().is_none() && session.started.elapsed() >= self.session_timeout {
                // An abandoned form must stop blocking the next login.
                session.finish(Err(FailureReason::TimedOut));
            }
        }
        // One place turns a session state into an answer: pending, failed, or
        // a captured credential to merge. A blocked merge KEEPS the session,
        // so polling again after the blocker is gone completes the login
        // instead of demanding a fresh one.
        self.complete_session(effective, auth_path, provider, catalog)
            .await
    }

    async fn submit_code(
        &self,
        effective: &SecretMap,
        auth_path: &Path,
        provider: &str,
        code: &str,
        catalog: &AdapterCatalog,
    ) -> Result<Value, AuthError> {
        let (session_id, method, private_auth) = {
            let guard = self.session.lock().await;
            let Some(session) = guard.as_ref() else {
                return Err(AuthError::NoSession);
            };
            if session.provider != provider {
                return Err(AuthError::NoSession);
            }
            if session.mode != Mode::Code {
                return Err(AuthError::NotACodeLogin);
            }
            match session.terminal() {
                Some(Err(reason)) => {
                    return Ok(json!({"status": "failed", "reason": reason.as_str()}))
                }
                // The code already worked and only the merge is outstanding,
                // which is what a form resumed from the runtime's reported
                // login sees. Posting the code a second time would spend it
                // again for nothing.
                Some(Ok(_)) => {
                    drop(guard);
                    return self
                        .complete_session(effective, auth_path, provider, catalog)
                        .await;
                }
                None => {}
            }
            (session.id, session.method, session.private_auth.clone())
        };
        // `ensure` can replace the helper when the runtime's environment
        // changed, and the replacement has none of this session's PKCE state.
        // Reporting that as a rejected code would send the user back for
        // another one that cannot work either.
        let ready = self.helper.ensure(effective, auth_path).await?;
        self.note_helper_replacement(&ready).await;
        // The guard is released on its own statement. An `if let` holds its
        // temporaries for the whole body in this edition, and the body locks
        // the session again.
        let terminal = self
            .session
            .lock()
            .await
            .as_ref()
            .and_then(|s| s.terminal());
        if let Some(Err(reason)) = terminal {
            self.clear_finished_session().await;
            return Ok(json!({"status": "failed", "reason": reason.as_str()}));
        }
        let base_url = ready.base_url;
        let url = format!(
            "{base_url}/provider/{}/oauth/callback",
            urlencoding(provider)
        );
        // Held across the request and the capture below, so no concurrent
        // `List` can re-seed the private store over the credential opencode
        // is about to write into it.
        let _seed_hold = self.helper.hold_seed();
        let before = entry_before(&private_auth, provider).await;
        let response = self
            .client
            .as_ref()
            .map_err(|error| {
                tracing::error!(%error, "OpenCode auth HTTP client unavailable");
                AuthError::ProviderUnreachable
            })?
            .post(&url)
            .json(&json!({"method": method, "code": code}))
            .send()
            .await;
        match response {
            Ok(response) if response.status().is_success() => {}
            // The session stays so the user can try another code. Nothing was
            // written.
            Ok(_) => {
                return Ok(json!({
                    "status": "failed",
                    "reason": FailureReason::CodeRejected.as_str(),
                }))
            }
            Err(_) => {
                return Ok(json!({
                    "status": "failed",
                    "reason": FailureReason::ProviderUnreachable.as_str(),
                }))
            }
        }
        // Captured before anything else can touch the private store, and
        // parked on the session so a blocked commit can be retried.
        let entry = match capture_new_entry(&private_auth, provider, before.as_ref()).await {
            Ok(entry) => entry,
            Err(reason) => {
                if let Some(session) = self.session.lock().await.as_mut() {
                    if session.id == session_id {
                        session.finish(Err(reason));
                    }
                }
                self.clear_finished_session().await;
                return Ok(json!({"status": "failed", "reason": reason.as_str()}));
            }
        };
        // The credential goes to the session, and the session decides what
        // happens to it. `finish` leaves an outcome that is already set
        // alone, so an expiry that fired while the provider was answering has
        // voided this login and `complete_session` reports the timeout
        // WITHOUT committing. A session id that moved on means a cancel and a
        // new login took the slot, and this credential belongs to neither.
        if let Some(session) = self.session.lock().await.as_mut() {
            if session.id == session_id {
                session.finish(Ok(entry));
            }
        }
        self.complete_session(effective, auth_path, provider, catalog)
            .await
    }

    /// Answer for the session's current state, merging its captured
    /// credential into the real store when it has one. This is the session's
    /// only write to the real file, and it takes the commit lock like any
    /// other mutation.
    ///
    /// The credential and the login lock are claimed out of the session in
    /// ONE step under the session mutex, and the claim is what authorises the
    /// write. Committing an entry the caller happens to hold in a local
    /// variable is how an expiry that fired mid-request gets its credential
    /// written anyway.
    async fn complete_session(
        &self,
        effective: &SecretMap,
        auth_path: &Path,
        provider: &str,
        catalog: &AdapterCatalog,
    ) -> Result<Value, AuthError> {
        let (id, entry, held) = {
            let mut guard = self.session.lock().await;
            let Some(session) = guard.as_mut() else {
                return Err(AuthError::NoSession);
            };
            if session.provider != provider {
                return Err(AuthError::NoSession);
            }
            let id = session.id;
            // Another call owns this session's transition. Whatever the
            // outcome says now, that call is the one that reports it.
            if session.committing {
                return Ok(json!({"status": "pending"}));
            }
            match session.terminal() {
                None => return Ok(json!({"status": "pending"})),
                Some(Err(reason)) => {
                    guard.take();
                    return Ok(json!({"status": "failed", "reason": reason.as_str()}));
                }
                // The merge runs with the login lock HELD BY THIS CALL, moved
                // out of the session so it lives across the await. Leaving it
                // in the session and only checking that it is there lets the
                // expiry timer fire mid-commit and release it, and another
                // process then writes this provider while the merge is in
                // flight.
                Some(Ok(entry)) => match session.login_lock.take() {
                    Some(lock) => {
                        session.committing = true;
                        (id, entry, lock)
                    }
                    // A live captured success always holds the lock:
                    // everything that releases one also makes the outcome an
                    // error. Reaching this means the session is void.
                    None => {
                        guard.take();
                        return Ok(json!({
                            "status": "failed",
                            "reason": FailureReason::TimedOut.as_str(),
                        }));
                    }
                },
            }
        };
        let credential_type = entry
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("oauth")
            .to_string();
        match commit(
            auth_path,
            &self.proc_root,
            Change::Merge(provider.to_string(), entry),
        )
        .await
        {
            // Nothing was written and nothing will be: a session that kept a
            // credential here could merge it over a newer write from another
            // runtime on the next poll.
            Err(error) => {
                self.settle_claim(id, held, false).await;
                Err(error)
            }
            // Retryable, so the session keeps the credential and, if it is
            // still live, its lock.
            Ok(Committed::Blocked(blocked)) => {
                self.settle_claim(id, held, true).await;
                Ok(blocked)
            }
            Ok(Committed::Done) => {
                self.clear_session().await;
                self.verify_and_refresh(effective, auth_path, provider, catalog, &credential_type)
                    .await
            }
        }
    }

    /// Put the session back into the state a finished commit leaves it in,
    /// and decide there whether it may keep the login lock.
    ///
    /// `retryable` is a blocked commit: the write can be attempted again, so
    /// the credential stays and the lock goes back. That is sound only while
    /// the session is STILL a live captured success. An expiry that fired
    /// during the commit already voided it and its one-shot timer has
    /// finished, so handing the lock back there would block every later
    /// credential change for the life of the process.
    async fn settle_claim(&self, id: u64, lock: StoreLock, retryable: bool) {
        let mut guard = self.session.lock().await;
        let live = guard
            .as_ref()
            .is_some_and(|session| session.id == id && matches!(session.terminal(), Some(Ok(_))));
        if !live {
            // Either a newer session owns the slot, which has its own lock, or
            // this one is void. Dropping a void session takes its credential
            // with it, and `lock` is released as this returns.
            if guard.as_ref().is_some_and(|session| session.id == id) {
                guard.take();
            }
            return;
        }
        if retryable {
            if let Some(session) = guard.as_mut() {
                session.login_lock = Some(lock);
                session.committing = false;
            }
            return;
        }
        guard.take();
    }

    async fn cancel_oauth(&self, provider: &str) -> Result<Value, AuthError> {
        let mut guard = self.session.lock().await;
        match guard.as_ref() {
            Some(session) if session.provider == provider => {
                // Safe precisely because the helper writes a private store: a
                // late server-side `auth.set` lands somewhere nothing reads.
                guard.take();
                Ok(json!({"status": "ok"}))
            }
            _ => Err(AuthError::NoSession),
        }
    }

    // -------------------------------------------------------------- shared

    /// Drop a session that has nothing left to give. Dropping it releases the
    /// login lock and aborts the background callback and the expiry timer.
    ///
    /// A session holding a CAPTURED credential is not one of those, even
    /// though it is terminal: its merge has not landed yet, and dropping it
    /// would silently throw away a login the user already worked for.
    /// `BeginOauth` reports `blockedByLogin` against it instead, and
    /// `CancelOauth` is the way to discard it on purpose.
    async fn clear_finished_session(&self) {
        let mut guard = self.session.lock().await;
        let finished = guard
            .as_ref()
            .map(|session| match session.terminal() {
                Some(Err(_)) => true,
                Some(Ok(_)) => false,
                None => session.started.elapsed() >= self.session_timeout,
            })
            .unwrap_or(false);
        if finished {
            guard.take();
        }
    }

    /// Drop the session whatever state it is in. The commit landed, so the
    /// credential it carried is now in the real store.
    async fn clear_session(&self) {
        self.session.lock().await.take();
    }

    /// A helper restarted under a new env fingerprint answers from a
    /// different store, so every session that belonged to the old process is
    /// dead: its PKCE verifier went with it.
    async fn note_helper_replacement(&self, ready: &Ready) {
        if !ready.replaced {
            return;
        }
        if let Some(session) = self.session.lock().await.as_mut() {
            session.finish(Err(FailureReason::EnvChanged));
        }
    }

    /// Take the login lock, or describe who holds it.
    ///
    /// The lock has to be HELD across the caller's write: a login for
    /// provider P ends in a merge that re-adds P, so a write that only
    /// checked the lock and then let it go could still commit mid-session and
    /// be reversed by that merge, having already reported success. Order is
    /// always login lock then commit lock, never the reverse.
    async fn login_gate(&self, auth_path: &Path) -> Result<LoginGate, AuthError> {
        match StoreLock::try_acquire(auth_path, store::LOGIN_LOCK_NAME)? {
            Some(lock) => Ok(LoginGate::Held(lock)),
            None => {
                let holder = self.session.lock().await.as_ref().map(
                    |session| json!({"provider": session.provider, "mode": session.mode.as_str()}),
                );
                Ok(LoginGate::Blocked(json!({
                    "status": "blockedByLogin",
                    "holder": holder.unwrap_or(Value::Null),
                })))
            }
        }
    }

    /// Post-write verification, in the one direction it can work.
    ///
    /// A lost write IS detectable: `GET /provider` reports `connected` from
    /// the store it just read, so a provider missing from it means the
    /// credential did not take. The opposite direction is not detectable and
    /// is refused up front instead: under `OPENCODE_AUTH_CONTENT` the check
    /// would pass for the wrong reason.
    async fn verify_and_refresh(
        &self,
        effective: &SecretMap,
        auth_path: &Path,
        provider: &str,
        catalog: &AdapterCatalog,
        credential_type: &str,
    ) -> Result<Value, AuthError> {
        let ready = self.helper.ensure(effective, auth_path).await?;
        let response = self.get_json(&ready, "/provider").await?;
        let connected = response
            .get("connected")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().any(|v| v.as_str() == Some(provider)))
            .unwrap_or(false);
        if !connected {
            return Err(AuthError::WriteNotVisible);
        }
        let models = models_from_provider_response(&response);
        let (stored, truncation) = catalog.replace_models(ADAPTER_ID, models, Some(provider));
        Ok(json!({
            "status": "ok",
            "provider": provider,
            "credentialType": credential_type,
            "models": models_summary(&stored, truncation),
        }))
    }

    async fn refresh_models(
        &self,
        ready: &Ready,
        changed_provider: Option<&str>,
        catalog: &AdapterCatalog,
    ) -> Result<Value, AuthError> {
        let response = self.get_json(ready, "/provider").await?;
        let models = models_from_provider_response(&response);
        let (stored, truncation) = catalog.replace_models(ADAPTER_ID, models, changed_provider);
        Ok(models_summary(&stored, truncation))
    }

    async fn clear_writer(auth_path: &Path, entry_id: &str) -> Result<Value, AuthError> {
        if !registry::valid_entry_id(entry_id) {
            return Err(AuthError::InvalidEntryId);
        }
        let auth_path = auth_path.to_path_buf();
        let entry_id = entry_id.to_string();
        // Under the commit lock, which phase-two registration also takes: a
        // clear that raced a completion would leave a running agent invisible
        // to every later mutation.
        let outcome = blocking(move || {
            let _lock = StoreLock::acquire(&auth_path, store::COMMIT_LOCK_NAME)?;
            registry::clear(&auth_path, &entry_id).map_err(AuthError::from)
        })
        .await?;
        Ok(json!({
            "status": "ok",
            "outcome": match outcome {
                registry::ClearOutcome::Cleared => "cleared",
                registry::ClearOutcome::Alive => "alive",
                registry::ClearOutcome::Absent => "absent",
            },
        }))
    }

    async fn get_json(&self, ready: &Ready, path: &str) -> Result<Value, AuthError> {
        let url = format!("{}{path}", ready.base_url);
        let response = self
            .client
            .as_ref()
            .map_err(|error| {
                tracing::error!(%error, "OpenCode auth HTTP client unavailable");
                AuthError::ProviderUnreachable
            })?
            .get(&url)
            .send()
            .await
            .map_err(|error| {
                tracing::warn!(%error, "OpenCode auth HTTP request failed");
                AuthError::ProviderUnreachable
            })?;
        if !response.status().is_success() {
            return Err(AuthError::ProviderUnreachable);
        }
        response
            .json::<Value>()
            .await
            .map_err(|_| AuthError::ProviderUnreachable)
    }

    async fn post_json(&self, ready: &Ready, path: &str, body: &Value) -> Result<Value, AuthError> {
        let url = format!("{}{path}", ready.base_url);
        let response = self
            .client
            .as_ref()
            .map_err(|error| {
                tracing::error!(%error, "OpenCode auth HTTP client unavailable");
                AuthError::ProviderUnreachable
            })?
            .post(&url)
            .json(body)
            .send()
            .await
            .map_err(|error| {
                tracing::warn!(%error, "OpenCode auth HTTP request failed");
                AuthError::ProviderUnreachable
            })?;
        if !response.status().is_success() {
            // The body can echo a submitted prompt input, so it is dropped
            // rather than surfaced.
            return Err(AuthError::AuthorizeFailed);
        }
        response
            .json::<Value>()
            .await
            .map_err(|_| AuthError::AuthorizeFailed)
    }
}

impl From<registry::RegistryError> for AuthError {
    fn from(e: registry::RegistryError) -> Self {
        match e {
            registry::RegistryError::Store(inner) => AuthError::from(inner),
            registry::RegistryError::InvalidEntryId => AuthError::InvalidEntryId,
            // Two spawns of one incarnation, or a record this host may not
            // judge dead. Neither is an unreadable registry, and saying so
            // sends the operator to `ClearWriter` instead of to the disk.
            registry::RegistryError::AlreadyRegistered => AuthError::WriterAlreadyRegistered,
            _ => AuthError::RegistryUnreadable,
        }
    }
}

/// A writer-registry record bound to one opencode process, unlinked when the
/// guard drops.
///
/// Held by the supervisor for the process's whole life, so the record goes
/// away on every exit path including a panic, and a mutation guard never sees
/// a writer that has finished.
#[derive(Debug)]
pub struct OpencodeWriterGuard {
    path: PathBuf,
}

impl OpencodeWriterGuard {
    /// The record's path, for the heartbeat refresh. The heartbeat is
    /// display-only: liveness is decided from the pid, never from its age.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for OpencodeWriterGuard {
    fn drop(&mut self) {
        let path = self.path.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = crate::blocking::run_blocking(move || registry::unregister(&path)).await;
            });
        } else {
            registry::unregister(&path);
        }
    }
}

/// Phase one of writer registration, BEFORE opencode launches.
///
/// The reservation carries the identity and no process fields, and it blocks
/// mutations on its own, so the window between fork and a completed record is
/// covered rather than open. A failure here must fail the spawn: an opencode
/// process with no record is one no mutation guard can see.
pub async fn register_writer(
    env: &SecretMap,
    identity: registry::WriterIdentity,
) -> Result<OpencodeWriterGuard, AuthError> {
    let auth_path = store::auth_file(&store::effective_env(env))?;
    blocking(move || {
        // Same lock as a mutation. Without it, a mutation could scan an empty
        // registry, be descheduled, and rename its stale snapshot over a
        // token this spawn's agent went on to rotate.
        let _lock = StoreLock::acquire(&auth_path, store::COMMIT_LOCK_NAME)?;
        let path = registry::reserve(&auth_path, &identity)?;
        Ok(OpencodeWriterGuard { path })
    })
    .await
}

/// Phase two: fill in `{pid, bootId, startTime}` once the child exists.
///
/// A failure means the caller kills and reaps the child, because the record a
/// mutation guard would read does not describe it.
pub async fn complete_writer(guard: &OpencodeWriterGuard, pid: u32) -> Result<(), AuthError> {
    let path = guard.path.clone();
    let auth_path = path
        .parent()
        .and_then(|dir| dir.parent())
        .map(|dir| dir.join(store::AUTH_FILE_NAME))
        .ok_or(AuthError::RegistryUnreadable)?;
    blocking(move || {
        // Serialized against `ClearWriter`: either the clear sees a live pid
        // and refuses, or this finds its reservation gone and the caller
        // kills the child.
        let _lock = StoreLock::acquire(&auth_path, store::COMMIT_LOCK_NAME)?;
        registry::complete(&path, pid).map_err(AuthError::from)
    })
    .await
}

/// What a transaction does to the store.
enum Change {
    Merge(String, Value),
    Remove(String),
    /// Run the writer guard and commit nothing. `BeginOauth` uses this: it
    /// writes later, and refusing before the browser round trip is the point.
    None,
}

enum Committed {
    Done,
    Blocked(Value),
}

/// One credential transaction: take the commit lock, decide whether any other
/// writer could be in play, apply the change, rename.
///
/// Everything inside the lock is local filesystem work with no network I/O,
/// so an agent spawn registering through the same lock never waits on
/// anything slow.
async fn commit(
    auth_path: &Path,
    proc_root: &Path,
    change: Change,
) -> Result<Committed, AuthError> {
    let auth_path = auth_path.to_path_buf();
    let proc_root = proc_root.to_path_buf();
    blocking(move || {
        let _lock = StoreLock::acquire(&auth_path, store::COMMIT_LOCK_NAME)?;
        let mut current = store::read_store(&auth_path)?;
        let oauth = store::oauth_providers(&current);
        if !oauth.is_empty() {
            // With no oauth entry no opencode process can write this file at
            // all: api keys are never rewritten, and the refresh lives in the
            // model-call fetch wrapper. So this whole guard costs nothing in
            // the ordinary case.
            let writers = registry::scan(&auth_path)?;
            let ours: HashSet<u32> = writers.iter().filter_map(|w| w.record.pid).collect();
            let foreign = registry::scan_foreign(&proc_root, &auth_path, &ours)
                .map_err(|_| AuthError::WriterScanInconclusive)?;
            if !writers.is_empty() || !foreign.is_empty() {
                return Ok(Committed::Blocked(json!({
                    "status": "blockedByOauthRefresh",
                    "oauthProviders": oauth,
                    "writers": writers.iter().map(registry::entry_json).collect::<Vec<_>>(),
                    "foreignProcesses": foreign.len(),
                })));
            }
        }
        #[cfg(test)]
        if let Some(gate) = store::test_hooks::get(&auth_path).and_then(|h| h.after_scan.clone()) {
            gate.wait();
        }
        match change {
            Change::None => return Ok(Committed::Done),
            Change::Merge(provider, entry) => {
                current.insert(provider, entry);
            }
            Change::Remove(provider) => {
                if current.remove(&provider).is_none() {
                    return Err(AuthError::NoStoredCredential);
                }
            }
        }
        store::write_store(&auth_path, &current)?;
        Ok(Committed::Done)
    })
    .await
}

/// Run a blocking critical section off the async runtime. `flock(2)` parks
/// the calling thread, and so does every read-modify-write inside it.
async fn blocking<T, F>(f: F) -> Result<T, AuthError>
where
    F: FnOnce() -> Result<T, AuthError> + Send + 'static,
    T: Send + 'static,
{
    match crate::blocking::run_blocking(f).await {
        Ok(result) => result,
        Err(_) => Err(AuthError::StoreUnwritable),
    }
}

/// The post-change model list plus what the wire cap dropped.
///
/// `entries` carries the capped list in the auth result. The shared catalog's
/// change notification persists and publishes a complete adapter snapshot.
fn models_summary(models: &[ModelEntry], truncation: super::catalog::Truncation) -> Value {
    json!({
        "entries": models,
        "count": models.len(),
        "truncated": truncation.truncated,
        "dropped": truncation.dropped,
    })
}

fn auth_content_block(effective: &SecretMap) -> Option<Value> {
    // A hard stop before any write. `OPENCODE_AUTH_CONTENT` replaces the
    // whole store on read, so a write would land in a file nobody reads while
    // `connected` stayed true from the blob: success reported, old credential
    // still in force. Post-write verification cannot catch it, because the
    // fact it checks is true for the wrong reason.
    let providers: Vec<String> = store::auth_content_providers(effective)?.unwrap_or_default();
    Some(json!({"status": "blockedByAuthContent", "providers": providers}))
}

/// The login methods `/provider/auth` declares for one provider, each with
/// its index, which is what `authorize` takes.
fn methods_for(methods_response: &Value, provider: &str) -> Value {
    let Some(list) = methods_response.get(provider).and_then(Value::as_array) else {
        return Value::Array(Vec::new());
    };
    Value::Array(
        list.iter()
            .enumerate()
            .map(|(index, method)| {
                json!({
                    "index": index,
                    "type": method.get("type").and_then(Value::as_str).unwrap_or("api"),
                    "label": method.get("label").and_then(Value::as_str).unwrap_or(""),
                    "prompts": method.get("prompts").cloned().unwrap_or(Value::Array(Vec::new())),
                })
            })
            .collect(),
    )
}

/// The first method that is not the loopback one, to name in the refusal.
/// Copilot's device flow and openai's api-key method are both of this shape,
/// so the refusal usually has somewhere to send the user.
fn headless_method(declared: &[Value]) -> Value {
    declared
        .iter()
        .find(|method| {
            let label = method
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_ascii_lowercase();
            !label.contains("browser")
        })
        .map(|method| {
            json!({
                "index": method.get("index").cloned().unwrap_or(Value::Null),
                "label": method.get("label").cloned().unwrap_or(Value::Null),
            })
        })
        .unwrap_or(Value::Null)
}

/// Whether an authorize URL asks the provider to redirect to a port on THIS
/// host. Checked on the whole URL, since the redirect can appear in any query
/// parameter and some providers spell it differently.
fn is_loopback_redirect(url: &str) -> bool {
    let lowered = url.to_ascii_lowercase();
    ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]
        .iter()
        .any(|host| {
            lowered.contains(&format!("%2f%2f{host}"))
                || lowered.contains(&format!("//{host}"))
                || lowered.contains(&format!("%3a%2f%2f{host}"))
        })
}

/// Percent-encode a path segment. Provider ids are catalog identifiers, but
/// they reach here from a client and must not be able to reshape a URL.
fn urlencoding(segment: &str) -> String {
    segment
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// Build the adapter's model list from a `GET /provider` response.
///
/// `all` enumerates the full ModelsDev catalog (~4500 models across ~125
/// providers) and `connected` lists the providers with a usable credential,
/// so only the connected ones contribute: the rest are models no agent could
/// run. Provider-scoped family aliases such as `anthropic/opus` are added by
/// [`super::opencode_models::advertised_from`]. Shared with boot discovery in `main.rs` so a refresh and a handshake
/// can never disagree about the shape of an entry.
pub fn models_from_provider_response(response: &Value) -> Vec<ModelEntry> {
    let connected: HashSet<&str> = response
        .get("connected")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut out = Vec::new();
    for provider in response
        .get("all")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        let provider_id = provider.get("id").and_then(Value::as_str).unwrap_or("");
        if !connected.contains(provider_id) {
            continue;
        }
        let Some(models) = provider.get("models").and_then(Value::as_object) else {
            continue;
        };
        for (model_id, model) in models {
            let limit = |name: &str| {
                model
                    .get("limit")
                    .and_then(|l| l.get(name))
                    .and_then(Value::as_u64)
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|n| *n > 0)
            };
            // `variants` is a map keyed by effort level name. No entry marks a
            // default: a model with no `variants` has no effort setting.
            let efforts = model
                .get("variants")
                .and_then(Value::as_object)
                .map(|obj| canonical_effort_order(obj.keys().cloned().collect()))
                .unwrap_or_default();
            out.push(ProviderModel {
                entry: ModelEntry {
                    tier: None,
                    family: None,
                    version: None,
                    label: None,
                    resolves_to: None,
                    id: format!("{provider_id}/{model_id}"),
                    context_length: limit("context"),
                    output_limit: limit("output"),
                    efforts,
                },
                release_date: model
                    .get("release_date")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            });
        }
    }
    super::opencode_models::advertised_from(out)
}

/// Reorder `efforts` into the canonical low→max progression, appending any
/// unrecognised levels (future-proofing) in their original relative order.
/// Needed for opencode's `variants` map: `serde_json::Value` objects are
/// backed by a `BTreeMap` (alphabetical) without the `preserve_order`
/// feature, so iterating `.keys()` does not reproduce the API's intended
/// progression order.
pub fn canonical_effort_order(mut efforts: Vec<String>) -> Vec<String> {
    const ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max"];
    efforts.sort_by_key(|e| ORDER.iter().position(|o| o == e).unwrap_or(ORDER.len()));
    efforts
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An empty synthetic `/proc` under the test's own dir, so the writer
    /// guard sees the registry and nothing else running on the host.
    fn no_processes(dir: &Path) -> PathBuf {
        let root = dir.join("proc");
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn a_loopback_redirect_is_recognised_however_it_is_spelled() {
        assert!(is_loopback_redirect(
            "https://auth.openai.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcb"
        ));
        assert!(is_loopback_redirect(
            "https://auth.openai.com/authorize?redirect_uri=http://127.0.0.1:1455/cb"
        ));
        assert!(is_loopback_redirect(
            "https://x.example/a?redirect_uri=http%3A%2F%2F127.0.0.1%3A9/cb"
        ));
        assert!(!is_loopback_redirect("https://github.com/login/device"));
        assert!(!is_loopback_redirect(
            "https://x.example/a?redirect_uri=https%3A%2F%2Func.example%2Fcb"
        ));
    }

    #[test]
    fn the_headless_method_is_the_one_that_is_not_the_browser_flow() {
        let declared = vec![
            json!({"index": 0, "type": "oauth", "label": "ChatGPT Pro/Plus (browser)"}),
            json!({"index": 1, "type": "api", "label": "API key"}),
        ];
        let chosen = headless_method(&declared);
        assert_eq!(chosen.get("index").unwrap(), &json!(1));
        assert_eq!(chosen.get("label").unwrap(), &json!("API key"));

        // Nothing to suggest is a real answer, not a panic.
        let only_browser = vec![json!({"index": 0, "label": "Browser"})];
        assert_eq!(headless_method(&only_browser), Value::Null);
    }

    #[test]
    fn a_provider_id_cannot_reshape_the_callback_url() {
        assert_eq!(urlencoding("github-copilot"), "github-copilot");
        assert_eq!(urlencoding("../../session"), "..%2F..%2Fsession");
        assert_eq!(urlencoding("a b"), "a%20b");
    }

    #[test]
    fn methods_carry_their_index_because_authorize_takes_one() {
        let response = json!({
            "github-copilot": [
                {"type": "oauth", "label": "Device", "prompts": []},
                {"type": "api", "label": "API key"},
            ]
        });
        let methods = methods_for(&response, "github-copilot");
        let list = methods.as_array().unwrap();
        assert_eq!(list[0].get("index").unwrap(), &json!(0));
        assert_eq!(list[1].get("index").unwrap(), &json!(1));
        assert_eq!(list[1].get("type").unwrap(), &json!("api"));
        // A provider with no declared method is an empty list, not an error:
        // 211 of the 221 providers are in exactly that state and still take
        // a bare api key.
        assert_eq!(methods_for(&response, "anthropic"), json!([]));
    }

    #[test]
    fn only_connected_providers_contribute_models() {
        let response = json!({
            "all": [
                {
                    "id": "zai-coding-plan",
                    "name": "Z.AI Coding Plan",
                    "models": {
                        "glm-4.7": {
                            "id": "glm-4.7",
                            "limit": {"context": 204800, "output": 131072},
                            "variants": {"high": {}, "low": {}},
                        }
                    },
                },
                {
                    "id": "anthropic",
                    "models": {"claude": {"id": "claude", "limit": {"context": 200000}}},
                },
            ],
            "connected": ["zai-coding-plan"],
        });
        let models = models_from_provider_response(&response);
        let ids: Vec<_> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["zai-coding-plan/glm", "zai-coding-plan/glm-4.7"]);
        assert_eq!(
            models[0].resolves_to.as_deref(),
            Some("zai-coding-plan/glm-4.7")
        );
        for model in &models {
            assert_eq!(model.context_length, Some(204_800));
            assert_eq!(model.output_limit, Some(131_072));
            assert_eq!(model.efforts, vec!["low", "high"]);
        }
    }

    #[test]
    fn families_are_scoped_to_each_connected_provider() {
        let opus = |release: &str| json!({"release_date": release, "variants": {"high": {}}});
        let response = json!({
            "all": [
                {
                    "id": "anthropic",
                    "models": {
                        "claude-opus-4-5": opus("2025-11-24"),
                        "claude-opus-4-5-20251101": opus("2025-11-24"),
                        "claude-opus-5-5": opus("2026-09-22"),
                    },
                },
                {
                    "id": "github-copilot",
                    "models": {
                        "claude-opus-4.8": opus("2026-05-28"),
                        "claude-opus-5": opus("2026-07-24"),
                        "gpt-6-sol": {"release_date": "2026-09-22"},
                    },
                },
                {
                    "id": "openrouter",
                    "models": {"anthropic/claude-opus-5.5": opus("2026-09-22")},
                },
                {
                    "id": "zai-coding-plan",
                    "models": {
                        "glm-5.2": {"release_date": "2026-06-13"},
                        "glm-5.3": {"release_date": "2026-08-14"},
                    },
                },
                {"id": "opencode", "models": {"claude-opus-9": opus("2027-01-01")}},
            ],
            "connected": ["anthropic", "github-copilot", "openrouter", "zai-coding-plan"],
        });
        let models = models_from_provider_response(&response);
        let resolved: HashMap<_, _> = models
            .iter()
            .filter_map(|m| Some((m.id.as_str(), m.resolves_to.as_deref()?)))
            .collect();
        assert_eq!(
            resolved,
            HashMap::from([
                ("anthropic/opus", "anthropic/claude-opus-5-5"),
                ("github-copilot/opus", "github-copilot/claude-opus-5"),
                ("github-copilot/sol", "github-copilot/gpt-6-sol"),
                (
                    "openrouter/anthropic/opus",
                    "openrouter/anthropic/claude-opus-5.5"
                ),
                ("zai-coding-plan/glm", "zai-coding-plan/glm-5.3"),
            ])
        );
        // Every concrete id is still advertised, exactly as opencode named it.
        assert_eq!(models.len(), resolved.len() + 9);
        assert!(models.iter().all(|m| !m.id.starts_with("opencode/")));
        let alias = models.iter().find(|m| m.id == "anthropic/opus").unwrap();
        assert_eq!(alias.efforts, vec!["high"]);
        assert_eq!(alias.version.as_deref(), Some("5.5"));
    }

    #[test]
    fn a_zero_or_missing_limit_reads_as_unknown() {
        let response = json!({
            "all": [{"id": "p", "models": {"m": {"limit": {"context": 0}}, "n": {}}}],
            "connected": ["p"],
        });
        let models = models_from_provider_response(&response);
        assert_eq!(models.len(), 2);
        assert!(models.iter().all(|m| m.context_length.is_none()));
    }

    #[test]
    fn efforts_keep_the_progression_order() {
        assert_eq!(
            canonical_effort_order(vec!["high".into(), "low".into(), "medium".into()]),
            vec!["low", "medium", "high"]
        );
        // An effort opencode invents later sorts last rather than vanishing.
        assert_eq!(
            canonical_effort_order(vec!["ultra".into(), "low".into()]),
            vec!["low", "ultra"]
        );
    }

    #[test]
    fn auth_content_blocks_every_mutation_and_names_its_providers() {
        let mut env = HashMap::new();
        env.insert(
            store::AUTH_CONTENT_VAR.to_string(),
            r#"{"anthropic":{"type":"api","key":"sk-secret"}}"#.into(),
        );
        let blocked = auth_content_block(&env).expect("must block");
        assert_eq!(
            blocked.get("status").unwrap(),
            &json!("blockedByAuthContent")
        );
        assert_eq!(blocked.get("providers").unwrap(), &json!(["anthropic"]));
        let rendered = blocked.to_string();
        assert!(!rendered.contains("sk-secret"), "leaked: {rendered}");

        assert!(auth_content_block(&HashMap::new()).is_none());
    }

    #[tokio::test]
    async fn a_merge_preserves_siblings_and_a_remove_needs_an_entry() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let proc_root = no_processes(dir.path());
        let mut initial = store::AuthStore::new();
        initial.insert("anthropic".into(), json!({"type":"api","key":"a"}));
        store::write_store(&auth, &initial).unwrap();

        commit(
            &auth,
            &proc_root,
            Change::Merge("zai".into(), json!({"type":"api","key":"z"})),
        )
        .await
        .unwrap();
        let after = store::read_store(&auth).unwrap();
        assert_eq!(after.len(), 2, "an unrelated provider must survive");
        assert_eq!(
            after.get("anthropic").unwrap(),
            &json!({"type":"api","key":"a"})
        );

        commit(&auth, &proc_root, Change::Remove("zai".into()))
            .await
            .unwrap();
        assert_eq!(store::read_store(&auth).unwrap().len(), 1);

        // A logout that would change nothing is refused, not reported as
        // success: the user would read it as "credential removed".
        assert!(matches!(
            commit(&auth, &proc_root, Change::Remove("zai".into())).await,
            Err(AuthError::NoStoredCredential)
        ));
    }

    #[tokio::test]
    async fn an_api_only_store_is_never_blocked_by_the_writer_guard() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let proc_root = no_processes(dir.path());
        let mut initial = store::AuthStore::new();
        initial.insert("zai".into(), json!({"type":"api","key":"z"}));
        store::write_store(&auth, &initial).unwrap();
        // A live registry entry, which would block if an oauth entry existed.
        let identity = registry::WriterIdentity {
            runtime_id: "rt".into(),
            agent_id: "a".into(),
            execution_generation: 0,
            spawn_incarnation_id: uuid::Uuid::nil(),
        };
        let path = registry::reserve(&auth, &identity).unwrap();
        registry::complete(&path, std::process::id()).unwrap();

        assert!(matches!(
            commit(
                &auth,
                &proc_root,
                Change::Merge("other".into(), json!({"type":"api"}))
            )
            .await,
            Ok(Committed::Done)
        ));
    }

    #[tokio::test]
    async fn an_oauth_entry_plus_a_live_writer_blocks_and_names_the_agent() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let proc_root = no_processes(dir.path());
        let mut initial = store::AuthStore::new();
        initial.insert("anthropic".into(), json!({"type":"oauth","refresh":"r"}));
        store::write_store(&auth, &initial).unwrap();
        let identity = registry::WriterIdentity {
            runtime_id: "01RUNTIME".into(),
            agent_id: "agent-7".into(),
            execution_generation: 2,
            spawn_incarnation_id: uuid::Uuid::nil(),
        };
        let path = registry::reserve(&auth, &identity).unwrap();
        registry::complete(&path, std::process::id()).unwrap();

        let outcome = commit(
            &auth,
            &proc_root,
            Change::Merge("zai".into(), json!({"type":"api"})),
        )
        .await
        .unwrap();
        let Committed::Blocked(blocked) = outcome else {
            panic!("a rotating oauth token must not be overwritten");
        };
        assert_eq!(
            blocked.get("status").unwrap(),
            &json!("blockedByOauthRefresh")
        );
        assert_eq!(
            blocked.get("oauthProviders").unwrap(),
            &json!(["anthropic"])
        );
        let writers = blocked.get("writers").unwrap().as_array().unwrap();
        assert_eq!(writers[0].get("agentId").unwrap(), &json!("agent-7"));
        assert_eq!(writers[0].get("liveness").unwrap(), &json!("alive"));
        // The entry id is what ClearWriter takes, so it has to be there.
        assert!(writers[0].get("entryId").unwrap().is_string());
        // Nothing was written.
        assert_eq!(store::read_store(&auth).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn an_opencode_process_outside_unc_on_the_same_store_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let auth = data.join("opencode/auth.json");
        let proc_root = no_processes(dir.path());
        let mut initial = store::AuthStore::new();
        initial.insert("anthropic".into(), json!({"type":"oauth","refresh":"r"}));
        store::write_store(&auth, &initial).unwrap();
        // A human's `opencode` in a terminal: on the store, never registered.
        let data_home = data.display().to_string();
        registry::fake_proc::plant(
            &proc_root,
            41,
            &["opencode"],
            Some(&[("XDG_DATA_HOME", data_home.as_str())]),
        );

        let outcome = commit(&auth, &proc_root, Change::None).await.unwrap();
        let Committed::Blocked(blocked) = outcome else {
            panic!("an unregistered opencode on this store must block");
        };
        assert_eq!(
            blocked.get("status").unwrap(),
            &json!("blockedByOauthRefresh")
        );
        assert_eq!(blocked.get("foreignProcesses").unwrap(), &json!(1));
        assert!(blocked
            .get("writers")
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty());

        // One whose environment is closed to us cannot be ruled out.
        registry::fake_proc::plant(&proc_root, 42, &["opencode"], None);
        assert!(matches!(
            commit(&auth, &proc_root, Change::None).await,
            Err(AuthError::WriterScanInconclusive)
        ));
    }

    #[tokio::test]
    async fn begin_oauth_runs_the_same_guard_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let proc_root = no_processes(dir.path());
        let mut initial = store::AuthStore::new();
        initial.insert("anthropic".into(), json!({"type":"oauth","refresh":"r"}));
        store::write_store(&auth, &initial).unwrap();
        let identity = registry::WriterIdentity {
            runtime_id: "rt".into(),
            agent_id: "a".into(),
            execution_generation: 0,
            spawn_incarnation_id: uuid::Uuid::nil(),
        };
        registry::reserve(&auth, &identity).unwrap();

        assert!(matches!(
            commit(&auth, &proc_root, Change::None).await,
            Ok(Committed::Blocked(_))
        ));
        // A reservation with no pid blocks by itself: the fork window is
        // covered rather than open.
        assert_eq!(store::read_store(&auth).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_second_transaction_waits_for_the_first_to_release() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let proc_root = no_processes(dir.path());
        store::write_store(&auth, &store::AuthStore::new()).unwrap();

        let held = StoreLock::acquire(&auth, store::COMMIT_LOCK_NAME).unwrap();
        let (_hook, mut contended) = store::test_hooks::install(&auth, None);
        let path = auth.clone();
        let waiting = tokio::spawn(async move {
            commit(
                &path,
                &proc_root,
                Change::Merge("zai".into(), json!({"type":"api"})),
            )
            .await
            .unwrap();
        });
        let observed = tokio::time::timeout(Duration::from_secs(30), contended.recv()).await;
        let empty = store::read_store(&auth).unwrap().is_empty();
        drop(held);
        waiting.await.unwrap();
        assert_eq!(observed.unwrap(), Some(()));
        assert!(empty);
        assert_eq!(store::read_store(&auth).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_writer_registration_cannot_land_between_the_scan_and_the_rename() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let proc_root = no_processes(dir.path());
        let mut initial = store::AuthStore::new();
        initial.insert("anthropic".into(), json!({"type":"oauth","refresh":"r"}));
        store::write_store(&auth, &initial).unwrap();
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let (hook, mut contended) = store::test_hooks::install(&auth, Some(gate.clone()));
        let path = auth.clone();
        let proc = proc_root.clone();
        let mutation = tokio::spawn(async move {
            commit(
                &path,
                &proc,
                Change::Merge("zai".into(), json!({"type":"api"})),
            )
            .await
        });
        tokio::time::timeout(Duration::from_secs(30), async {
            while gate.entered() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let mut env = SecretMap::new();
        env.insert(
            "XDG_DATA_HOME".into(),
            dir.path().to_string_lossy().to_string().into(),
        );
        let registration = tokio::spawn(async move {
            register_writer(
                &env,
                registry::WriterIdentity {
                    runtime_id: "rt".into(),
                    agent_id: "contender".into(),
                    execution_generation: 0,
                    spawn_incarnation_id: uuid::Uuid::nil(),
                },
            )
            .await
        });
        let observed = tokio::time::timeout(Duration::from_secs(30), contended.recv()).await;
        let invisible = registry::scan(&auth).unwrap().is_empty();
        let unchanged = store::read_store(&auth).unwrap() == initial;
        gate.release();
        let mutated = mutation.await.unwrap();
        let writer = registration.await.unwrap().unwrap();
        drop(hook);
        assert_eq!(observed.unwrap(), Some(()));
        assert!(invisible && unchanged);
        assert!(matches!(mutated, Ok(Committed::Done)));
        assert_eq!(registry::scan(&auth).unwrap().len(), 1);
        assert!(store::read_store(&auth).unwrap().contains_key("zai"));
        // Registration-first keeps the OAuth mutation blocked.
        assert!(matches!(
            commit(&auth, &proc_root, Change::Remove("anthropic".into())).await,
            Ok(Committed::Blocked(_))
        ));
        assert!(store::read_store(&auth).unwrap().contains_key("anthropic"));
        registry::unregister(&writer.path);
        drop(writer);
    }

    #[tokio::test]
    async fn clear_writer_refuses_an_id_that_escapes_the_registry() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        assert!(matches!(
            OpencodeAuthState::clear_writer(&auth, "../../auth.json").await,
            Err(AuthError::InvalidEntryId)
        ));
    }

    #[tokio::test]
    async fn clear_writer_frees_an_unverifiable_entry_and_refuses_a_live_one() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let proc_root = no_processes(dir.path());
        let mut initial = store::AuthStore::new();
        initial.insert("anthropic".into(), json!({"type":"oauth","refresh":"r"}));
        store::write_store(&auth, &initial).unwrap();

        let reservation = registry::WriterIdentity {
            runtime_id: "rt".into(),
            agent_id: "stuck".into(),
            execution_generation: 0,
            spawn_incarnation_id: uuid::Uuid::nil(),
        };
        registry::reserve(&auth, &reservation).unwrap();
        assert!(matches!(
            commit(&auth, &proc_root, Change::None).await,
            Ok(Committed::Blocked(_))
        ));

        let result = OpencodeAuthState::clear_writer(&auth, &reservation.entry_id())
            .await
            .unwrap();
        assert_eq!(result.get("outcome").unwrap(), &json!("cleared"));
        assert!(matches!(
            commit(&auth, &proc_root, Change::None).await,
            Ok(Committed::Done)
        ));

        let live = registry::WriterIdentity {
            runtime_id: "rt".into(),
            agent_id: "running".into(),
            execution_generation: 0,
            spawn_incarnation_id: uuid::Uuid::from_u128(2),
        };
        let path = registry::reserve(&auth, &live).unwrap();
        registry::complete(&path, std::process::id()).unwrap();
        let result = OpencodeAuthState::clear_writer(&auth, &live.entry_id())
            .await
            .unwrap();
        assert_eq!(
            result.get("outcome").unwrap(),
            &json!("alive"),
            "a running agent must not be hidden from the next mutation"
        );
    }

    #[tokio::test]
    async fn a_login_lock_held_elsewhere_blocks_a_credential_write() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let state = OpencodeAuthState::new(None);

        let gate = state.login_gate(&auth).await.unwrap();
        assert!(matches!(gate, LoginGate::Held(_)));
        // The gate HOLDS it. A writer that only checked and let go could
        // still commit inside a session whose final merge reverses it.
        assert!(
            StoreLock::try_acquire(&auth, store::LOGIN_LOCK_NAME)
                .unwrap()
                .is_none(),
            "the gate returned a lock it does not actually hold"
        );
        drop(gate);

        // A separate open file description, which is what another runtime
        // process holding a login looks like.
        let held = StoreLock::acquire(&auth, store::LOGIN_LOCK_NAME).unwrap();
        let LoginGate::Blocked(blocked) = state.login_gate(&auth).await.unwrap() else {
            panic!("a held login lock must block");
        };
        assert_eq!(blocked.get("status").unwrap(), &json!("blockedByLogin"));
        // No session of ours, so there is no holder to name.
        assert_eq!(blocked.get("holder").unwrap(), &Value::Null);
        drop(held);
        assert!(matches!(
            state.login_gate(&auth).await.unwrap(),
            LoginGate::Held(_)
        ));
    }

    #[tokio::test]
    async fn every_op_needs_a_locatable_store() {
        let state = OpencodeAuthState::new(None);
        let catalog = AdapterCatalog::empty();
        // An env with neither HOME nor XDG_DATA_HOME cannot name a store, and
        // guessing one would write credentials nobody reads.
        let mut env: SecretMap = std::env::vars().map(|(k, v)| (k, v.into())).collect();
        env.insert("HOME".into(), "relative".into());
        env.insert("XDG_DATA_HOME".into(), "also-relative".into());
        let result = state.handle(&OpencodeAuthOp::List, &env, &catalog).await;
        assert!(matches!(result, Err(AuthError::NoStore)));
    }

    #[test]
    fn no_error_string_can_carry_an_upstream_body() {
        // The control plane records a rejected ack's error as a span
        // attribute, so this list is the whole leak surface.
        for error in [
            AuthError::NotInstalled,
            AuthError::Unavailable,
            AuthError::NoStore,
            AuthError::StoreUnreadable,
            AuthError::StoreUnwritable,
            AuthError::HelperUnavailable,
            AuthError::ProviderUnreachable,
            AuthError::AuthorizeFailed,
            AuthError::UnknownProvider,
            AuthError::UnknownMethod,
            AuthError::NoStoredCredential,
            AuthError::WriteNotVisible,
            AuthError::NoSession,
            AuthError::NotACodeLogin,
            AuthError::InvalidEntryId,
            AuthError::RegistryUnreadable,
            AuthError::WriterAlreadyRegistered,
            AuthError::WriterScanInconclusive,
        ] {
            let text = error.to_string();
            assert!(!text.is_empty());
            assert!(
                !text.contains('{') && !text.contains('"'),
                "an error carrying structure probably carries a body: {text}"
            );
        }
    }
}
