//! Per-agent authenticated MCP proxy. unc tools use the control-plane /mcp
//! endpoint. Custom MCP integrations use private local routes and runtime-held
//! credentials, with per-request public-address admission.

pub(crate) mod catalog;
pub use catalog::PrewarmError;
mod direct;
mod forwarding;
pub mod public_transport;
pub mod stdio;
pub use direct::DirectMcpConfig;

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::IntoResponse;
use axum::Router;
use futures_util::future::BoxFuture;
use futures_util::{StreamExt, TryStreamExt};
use serde_json::Value;
use tokio::sync::{watch, RwLock};
use tokio::task::JoinHandle;

use crate::agent_paths::open_agent_input_file;
use crate::document_mutation::{
    NormalizedDocumentMutationRequest, DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME,
    DOCUMENT_INVOCATION_HEADER,
};
use crate::materialization::{self, MaterializationContext, RESPONSE_BYTE_LIMIT};
use crate::types::AgentId;

/// Waits until the control plane has applied every repository signal the
/// agent's worktree had produced when it was called. See
/// `RuntimeEngine::flush_repository_signals`. Resolves `true` when the control
/// plane is connected and has acknowledged those signals.
pub type RepositoryFlush = Arc<dyn Fn() -> BoxFuture<'static, bool> + Send + Sync>;

/// One repository-flush attempt is bounded; outage holding retries it within
/// the same absolute budget used for connection establishment.
pub(crate) const REPOSITORY_FLUSH_TIMEOUT: Duration = Duration::from_secs(10);

/// Configuration for a single MCP proxy instance.
#[derive(Clone)]
pub struct McpProxyConfig {
    pub direct: Option<DirectMcpConfig>,
    /// Reachable control-plane origin for unc /mcp requests.
    /// An empty origin leaves the unc route unavailable.
    pub upstream_origin: String,
    /// JWT session token for this agent.
    pub session_token: String,
    /// The agent this proxy fronts. Only used to attribute forwarded tool calls
    /// in the logs — one proxy serves exactly one agent.
    pub agent_id: AgentId,
    /// The sole root for file-backed unc tool inputs.
    pub agent_root: Option<crate::safe_remove::PinnedRoot>,
    /// Launch identity, private staging root, and file-publication retirement gate.
    pub materialization: Option<MaterializationContext>,
    /// Whether this spawn created the agent directory before starting the proxy.
    pub created_agent_root: bool,
    /// Awaited before a `submit_result` call on `/mcp` is forwarded, so the
    /// control plane has applied the agent's commits when it handles it. A
    /// flush must confirm before forwarding; outage holding bounds the wait.
    pub repository_flush: Option<RepositoryFlush>,
}

impl std::fmt::Debug for McpProxyConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpProxyConfig")
            .field("upstream_origin", &self.upstream_origin)
            .field("session_token", &"<redacted>")
            .field("agent_id", &self.agent_id)
            .field("agent_root", &self.agent_root)
            .field("materialization", &self.materialization)
            .field("created_agent_root", &self.created_agent_root)
            .field("repository_flush", &self.repository_flush.is_some())
            .finish()
    }
}

/// Await `flush`, cut at `timeout`. Returns whether it confirmed in time.
pub(crate) async fn await_repository_flush(flush: &RepositoryFlush, timeout: Duration) -> bool {
    matches!(tokio::time::timeout(timeout, flush()).await, Ok(true))
}

/// A running MCP proxy server bound to a localhost port.
pub struct McpProxy {
    state: Arc<ProxyState>,
    /// The port the proxy is listening on.
    pub port: u16,
    /// Process-wide unique id for this proxy. The registry is keyed by agent id
    /// alone, so a respawn briefly has two proxies for the same agent — the id
    /// is what lets the outgoing incarnation's teardown recognise that the
    /// registered proxy is no longer the one it started with (see
    /// [`McpProxyClaim`]).
    pub instance: u64,
    pub agent_root: Option<crate::safe_remove::PinnedRoot>,
    pub materialization: Option<MaterializationContext>,
    pub created_agent_root: bool,
    /// The bearer every request to this proxy must carry.
    agent_token: String,
    direct: Option<Arc<direct::DirectRoutes>>,
    shutdown_tx: watch::Sender<bool>,
    handle: JoinHandle<()>,
}

/// Engine-owned map of live MCP proxies, one per agent.
pub type McpProxyRegistry = Arc<RwLock<HashMap<AgentId, McpProxy>>>;

/// Monotonic source of [`McpProxy::instance`] ids.
static NEXT_PROXY_INSTANCE: AtomicU64 = AtomicU64::new(1);

/// One incarnation's claim on the proxy it was spawned with.
///
/// A manual Start (`respawnAgent`) stops a still-live process and spawns a
/// replacement immediately, so the new incarnation's proxy is registered while
/// the old supervisor is still winding down. An unconditional
/// `registry.remove(agent_id)` in that teardown therefore killed the *new*
/// proxy, and the fresh agent CLI came up against a dead port ("MCP unc
/// reported failed: SSE error: Unable to connect"). Every teardown that belongs
/// to a particular incarnation goes through a claim, which only removes the
/// proxy it captured at spawn time. Cleanup that holds no claim (a retiring
/// predecessor's disconnected or exited-record cleanup) compares the
/// registered proxy's execution identity instead
/// (`RuntimeEngine::stop_mcp_proxy_for_execution`): a deferred replacement
/// registers its proxy before the predecessor retires. Engine shutdown stays
/// unconditional.
#[derive(Clone)]
pub struct McpProxyClaim {
    registry: McpProxyRegistry,
    agent_id: AgentId,
    /// `None` when this incarnation never had a proxy (no MCP session token, or
    /// the proxy failed to start): there is nothing of ours to tear down, and a
    /// later incarnation's proxy must not be mistaken for one.
    instance: Option<u64>,
    state: Option<Arc<ProxyState>>,
    launched_at: Arc<std::sync::Mutex<Option<std::time::Instant>>>,
}

impl McpProxyClaim {
    /// Capture whichever proxy is registered for `agent_id` right now.
    pub async fn capture(registry: McpProxyRegistry, agent_id: AgentId) -> Self {
        let (instance, state) = registry
            .read()
            .await
            .get(&agent_id)
            .map(|proxy| (Some(proxy.instance), Some(proxy.state.clone())))
            .unwrap_or((None, None));
        Self {
            registry,
            agent_id,
            instance,
            state,
            launched_at: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    /// Publish filesystem launch authority only to the proxy captured by this claim.
    pub fn set_stdio_launch_context(
        &self,
        working_dir: std::path::PathBuf,
        cache_dir: std::path::PathBuf,
        repos_dir: Option<std::path::PathBuf>,
    ) -> bool {
        self.state
            .as_ref()
            .and_then(|state| state.direct.as_ref())
            .is_some_and(|direct| direct.set_launch_context(working_dir, cache_dir, repos_dir))
    }

    /// Warm only the proxy captured by this incarnation, without a registry lock.
    pub async fn prewarm(
        &self,
        cancel: Arc<AtomicBool>,
        deadline: std::time::Instant,
    ) -> Result<(), PrewarmError> {
        let state = self.state.clone().ok_or(PrewarmError::MissingProxy)?;
        catalog::prewarm(state, cancel, deadline).await
    }

    /// Set immediately before launching the CLI; clones share the launch clock.
    pub fn mark_cli_launch(&self) {
        *self.launched_at.lock().unwrap() = Some(tokio::time::Instant::now().into_std());
    }

    pub fn startup_barrier(&self) -> Option<crate::adapter::mcp_readiness::StartupBarrier> {
        let state = self.state.as_ref()?;
        if !state.catalog.is_warm() {
            return None;
        }
        let launch = (*self.launched_at.lock().unwrap())?;
        Some(crate::adapter::mcp_readiness::StartupBarrier::new(
            state.catalog.receiver(),
            launch,
        ))
    }

    /// Retire the claimed proxy's file authority before detaching HTTP draining.
    /// An instance mismatch leaves the registered replacement untouched.
    pub async fn shutdown(&self) {
        let Some(instance) = self.instance else {
            return;
        };
        let proxy = {
            let mut registry = self.registry.write().await;
            match registry.get(&self.agent_id) {
                Some(p) if p.instance == instance => {
                    p.retire().await;
                    registry.remove(&self.agent_id)
                }
                _ => None,
            }
        };
        if let Some(proxy) = proxy {
            tokio::spawn(async move { proxy.shutdown().await });
        }
    }
}

struct ProxyState {
    catalog: Arc<catalog::Catalog>,
    forwarding: forwarding::Forwarder,
    direct: Option<Arc<direct::DirectRoutes>>,
    config: McpProxyConfig,
    /// `Bearer <agent token>`, compared against every request.
    agent_authorization: String,
    client: reqwest::Client,
    /// See [`CallLedger`].
    calls: CallLedger,
    document_invocations: DocumentInvocationLedger,
}

/// Header carrying the id of one logical tool invocation to the control plane,
/// where it becomes the task-state command id. Minted here, never forwarded from
/// the agent: the CLI has no say in it.
const CALL_ID_HEADER: &str = "x-unc-mcp-call-id";

/// Most in-flight JSON-RPC ids a proxy remembers. One agent has a handful of
/// outstanding calls; the cap only stops a pathological client from growing the
/// map without bound.
const MAX_TRACKED_CALLS: usize = 1024;

#[derive(Clone)]
struct TrackedCall {
    call_id: String,
    /// Set once the whole response body has been written downstream. A JSON-RPC
    /// id seen again after that is a NEW invocation (the client is recycling the
    /// id), so it earns a fresh call id. Seen again before that, it is the same
    /// invocation retried, and reusing the call id is what lets the control
    /// plane replay its recorded result instead of applying it twice.
    ///
    /// "Written downstream" is not an application acknowledgement — HTTP has
    /// none, and MCP carries no idempotency key a caller could repeat, so this
    /// is the last honest signal available. It is wrong only in one window: the
    /// response is flushed to the socket, then lost, AND the CLI stays alive and
    /// re-sends the identical JSON-RPC message. The MCP SDK client does not do
    /// that — a failed read rejects the pending request and the model issues a
    /// new tool call with a new id, which IS a new invocation. Behind that
    /// window the kernel's expected-revision, expected-cycle and owner-CAS
    /// guards are what stand, not this bit. A stream dropped before its last
    /// byte (agent gone, connection reset) leaves the call open, which is the
    /// common case and the one that matters.
    delivered: bool,
}

/// Per-proxy map from a JSON-RPC id to the invocation it belongs to.
///
/// A JSON-RPC id alone cannot be an identity: it is scoped to a client
/// connection and recycled freely (for example, two spawns can both issue
/// request id 19). The proxy is the only place that sees both the request and
/// whether its response was actually delivered, which is exactly what separates
/// "retry of one call" from "a second call reusing the id".
///
/// The map lives and dies with the proxy, so a respawned agent starts empty and
/// can never collide with its predecessor. That boundary is deliberate and not
/// a gap to be closed: after a respawn the agent CLI is a new process whose
/// request ids start over and mean different calls, so id 19 from the new
/// incarnation MUST be a different command from id 19 of the old one.
/// Nothing carries an invocation across a respawn; the control plane guards
/// that boundary with the expected revision and cycle instead.
type CallLedger = Arc<tokio::sync::Mutex<HashMap<String, TrackedCall>>>;

/// One private document invocation retained by the proxy as a fast mismatch
/// guard. The control plane's durable event and semantic hash remain the
/// authority after an inactive entry leaves this bounded cache.
struct TrackedDocumentInvocation {
    fingerprint: [u8; 32],
    active: bool,
}

/// Private document mutation ids outlive response delivery. The `doc` CLI owns
/// their lifecycle in its durable scratch envelope, so delivery must not rotate
/// them the way an ordinary model-issued call rotates.
type DocumentInvocationLedger =
    Arc<tokio::sync::Mutex<HashMap<uuid::Uuid, TrackedDocumentInvocation>>>;

/// Reuse the id of an undelivered call, mint one otherwise.
async fn claim_call_id(ledger: &CallLedger, key: &str) -> String {
    let mut map = ledger.lock().await;
    if let Some(existing) = map.get(key) {
        if !existing.delivered {
            return existing.call_id.clone();
        }
    }
    if map.len() >= MAX_TRACKED_CALLS {
        map.retain(|_, call| !call.delivered);
        if map.len() >= MAX_TRACKED_CALLS {
            map.clear();
        }
    }
    let call_id = uuid::Uuid::new_v4().to_string();
    map.insert(
        key.to_string(),
        TrackedCall {
            call_id: call_id.clone(),
            delivered: false,
        },
    );
    call_id
}

async fn mark_call_delivered(ledger: &CallLedger, key: &str, call_id: &str) {
    let mut map = ledger.lock().await;
    if let Some(call) = map.get_mut(key) {
        // Only the call that owns the entry may close it — a later invocation
        // has already replaced it.
        if call.call_id == call_id {
            call.delivered = true;
        }
    }
}

async fn mark_document_invocation_completed(
    ledger: &DocumentInvocationLedger,
    invocation_id: uuid::Uuid,
) {
    let mut invocations = ledger.lock().await;
    if let Some(invocation) = invocations.get_mut(&invocation_id) {
        invocation.active = false;
    }
}

/// Environment variable carrying the proxy bearer to shell helpers (`mem`,
/// `doc`) inside the agent.
pub const PROXY_TOKEN_ENV: &str = "UNC_MCP_PROXY_TOKEN";

/// Equal-length byte comparison that does not stop at the first difference.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Rewrite an MCP server URL so its scheme+host point at the local proxy
/// (`local_base`, e.g. `http://127.0.0.1:<port>`, no trailing slash) while
/// PRESERVING the original path and query. The proxy forwards path-preservingly
/// to the real control-plane origin, so `<origin>/mcp` → `<local_base>/mcp` and
/// `<origin>/api/mcp-proxy/<id>` → `<local_base>/api/mcp-proxy/<id>`.
///
/// Returns `None` if the original URL fails to parse (caller leaves it unchanged).
pub fn local_proxy_url(original: &str, local_base: &str) -> Option<String> {
    let parsed = url::Url::parse(original).ok()?;
    let mut path_and_query = parsed.path().to_string();
    if let Some(query) = parsed.query() {
        path_and_query.push('?');
        path_and_query.push_str(query);
    }
    Some(format!("{local_base}{path_and_query}"))
}

/// Answer an OAuth metadata probe locally. The control plane serves its HTML
/// app shell for these paths, which an OAuth client reports as a JSON parse
/// error.
fn well_known_not_found() -> axum::response::Response {
    (
        StatusCode::NOT_FOUND,
        [("content-type", "application/json")],
        serde_json::to_vec(&serde_json::json!({
            "error": "not_found",
            "error_description": "the unc runtime MCP proxy authenticates agents itself; OAuth is not available",
        }))
        .unwrap_or_default(),
    )
        .into_response()
}

/// Headers to forward from the incoming request to the control plane.
const FORWARD_REQUEST_HEADERS: &[&str] = &[
    "content-type",
    "accept",
    "mcp-session-id",
    "mcp-protocol-version",
    "last-event-id",
    "x-unc-client",
];

/// Headers to forward from the control plane response back to the agent.
const FORWARD_RESPONSE_HEADERS: &[&str] = &[
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "cache-control",
];

/// Drop pooled upstream connections after this long idle. MUST be shorter than
/// the control plane's Node HTTP `server.keepAliveTimeout` (default 5s): if the
/// proxy reuses a keep-alive socket that Node has already closed, reqwest fails
/// with an opaque `error sending request` that surfaces to the agent as a 502.
/// Closing our side first eliminates that stale-keep-alive race.
const UPSTREAM_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(4);

/// Per-read inactivity timeout to the control plane. Bounds a genuinely hung
/// upstream (no bytes for this long → fail fast + classifiably) WITHOUT severing
/// a healthy but long-lived response: this proxy streams MCP Streamable-HTTP SSE
/// GET responses (server→client notification streams) that stay open far past any
/// fixed total deadline, so a total `.timeout(...)` would force-close them
/// periodically. `read_timeout` resets on each received chunk, so an active
/// stream — and a legitimately slow tool that's still sending data — survives.
const UPSTREAM_READ_TIMEOUT: Duration = Duration::from_secs(900);

/// Registry that masks proxy bearers. Tests use a private one so random hex
/// tokens never add prefix needles to the process registry.
#[cfg(not(test))]
fn token_registry() -> &'static crate::redaction::Redactor {
    crate::redaction::global()
}

#[cfg(test)]
pub(crate) fn token_registry() -> &'static crate::redaction::Redactor {
    static REGISTRY: std::sync::OnceLock<crate::redaction::Redactor> = std::sync::OnceLock::new();
    REGISTRY.get_or_init(crate::redaction::Redactor::default)
}

impl McpProxy {
    /// Start a new MCP proxy on a random localhost port.
    pub async fn start(mut config: McpProxyConfig) -> std::io::Result<Self> {
        // Agents can print their environment, so the bearer is masked in every
        // redacted stream. Registration precedes any listener, task or timer:
        // a full registry rejects the spawn with nothing left running.
        let agent_token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        token_registry()
            .register(agent_token.as_bytes())
            .map_err(std::io::Error::other)?;
        let agent_root = config.agent_root.clone();
        let materialization = config.materialization.clone();
        let created_agent_root = config.created_agent_root;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let direct = config
            .direct
            .take()
            .map(|direct| direct::DirectRoutes::new(config.agent_id.clone(), direct))
            .transpose()
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        // Build the upstream client with a short idle-pool timeout (avoids the
        // stale-keep-alive 502 race against Node's 5s keepAliveTimeout) and a
        // per-read inactivity timeout (hung upstreams fail fast; slow tools and
        // long-lived SSE streams survive). Connection establishment is bounded
        // separately, and the forwarding loop exclusively owns replay policy.
        let client = reqwest::Client::builder()
            .pool_idle_timeout(UPSTREAM_POOL_IDLE_TIMEOUT)
            .connect_timeout(forwarding::SHARED_CONNECT_TIMEOUT)
            .read_timeout(UPSTREAM_READ_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(std::io::Error::other)?;

        let state = Arc::new(ProxyState {
            catalog: Arc::new(catalog::Catalog::new()),
            forwarding: forwarding::Forwarder::default(),
            direct: direct.clone(),
            config,
            agent_authorization: format!("Bearer {agent_token}"),
            client,
            calls: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            document_invocations: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        });

        let app = Router::new()
            .fallback(proxy_handler)
            .with_state(state.clone());

        let handle = tokio::spawn(async move {
            let mut rx = shutdown_rx;
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = rx.wait_for(|v| *v).await;
                })
                .await
                .ok();
        });

        Ok(Self {
            state,
            port,
            instance: NEXT_PROXY_INSTANCE.fetch_add(1, Ordering::Relaxed),
            agent_root,
            materialization,
            created_agent_root,
            agent_token,
            direct,
            shutdown_tx,
            handle,
        })
    }

    pub async fn prewarm(
        &self,
        cancel: Arc<AtomicBool>,
        deadline: std::time::Instant,
    ) -> Result<(), PrewarmError> {
        catalog::prewarm(self.state.clone(), cancel, deadline).await
    }

    pub fn readiness_receiver(
        &self,
    ) -> watch::Receiver<crate::adapter::mcp_readiness::ToolsServed> {
        self.state.catalog.receiver()
    }

    /// The bearer an agent presents to this proxy.
    pub fn agent_token(&self) -> &str {
        &self.agent_token
    }

    /// Headers for an MCP server entry that points at this proxy.
    ///
    /// Every entry carries a configured `Authorization` header because of
    /// Claude Code. Every Claude CLI on a runtime shares one `~/.claude`, and
    /// a 401/403 from an HTTP MCP server with no configured `Authorization`
    /// header writes `mcp-needs-auth-cache.json`. That cache is keyed by server
    /// name and makes every Claude CLI started in the next 15 minutes skip the
    /// server and expose only its `authenticate` stub. With a configured
    /// header, Claude reports a rejection as a failed connection for that one
    /// process, runs no OAuth discovery and stores no `mcpOAuth` credential.
    pub fn agent_facing_headers(&self) -> HashMap<String, String> {
        HashMap::from([(
            "Authorization".to_string(),
            format!("Bearer {}", self.agent_token),
        )])
    }

    /// Shut down the proxy server.
    pub async fn update_servers(
        &self,
        generation: u64,
        incarnation: uuid::Uuid,
        revision: u64,
        servers: HashMap<String, crate::types::McpUpstreamServer>,
    ) -> Result<bool, String> {
        match &self.direct {
            Some(direct) => {
                direct
                    .update(generation, incarnation, revision, servers)
                    .await
            }
            None => Ok(false),
        }
    }

    pub async fn retire(&self) {
        self.state.catalog.retire();
        if let Some(direct) = &self.direct {
            direct.close().await;
        }
        if let Some(context) = &self.materialization {
            context.retire().await;
        }
    }

    pub async fn shutdown(self) {
        self.retire().await;
        let _ = self.shutdown_tx.send(true);
        let _ = self.handle.await;
    }
}

async fn proxy_handler(
    State(state): State<Arc<ProxyState>>,
    method: Method,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Body,
) -> impl IntoResponse {
    if uri.path().starts_with("/.well-known/") {
        return well_known_not_found();
    }
    let presented = headers
        .get(axum::http::header::AUTHORIZATION)
        .map(|value| value.as_bytes())
        .unwrap_or_default();
    if !constant_time_eq(presented, state.agent_authorization.as_bytes()) {
        return (StatusCode::FORBIDDEN, "MCP proxy bearer required").into_response();
    }
    if let Some(id) = uri.path().strip_prefix("/upstream/") {
        return match &state.direct {
            Some(direct) => direct.forward(id, method, headers, body).await,
            None => StatusCode::NOT_FOUND.into_response(),
        };
    }
    if uri.path() != "/mcp" || state.config.upstream_origin.is_empty() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let upstream_url = format!(
        "{}{}",
        state.config.upstream_origin,
        uri.path_and_query()
            .map(|pq| pq.as_str())
            .unwrap_or_else(|| uri.path())
    );
    let body_bytes = match axum::body::to_bytes(body, 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => {
            return (StatusCode::BAD_REQUEST, "request body too large").into_response();
        }
    };

    if let Some(response) = catalog::local(&state, &method, &headers, &body_bytes).await {
        return response;
    }

    // Swap file-backed tool inputs on POST /mcp. Other methods and paths pass through.
    let forwarded_body: Vec<u8> = if method == Method::POST && uri.path() == "/mcp" {
        let input = body_bytes.to_vec();
        let root = state.config.agent_root.clone();
        let intercepted = crate::blocking::run_blocking(move || {
            maybe_intercept_file_inputs(&input, root.as_ref())
        })
        .await;
        let intercepted = match intercepted {
            Ok(result) => result,
            Err(error) => {
                return tool_error_response(
                    &Value::Null,
                    &format!("File input task failed: {error}"),
                )
            }
        };
        match intercepted {
            Intercept::ShortCircuit(resp) => return resp,
            Intercept::Rewritten(new_body) => new_body,
            Intercept::PassThrough => body_bytes.to_vec(),
        }
    } else {
        body_bytes.to_vec()
    };

    // Extract the JSON-RPC envelope's method / tool / id from the ORIGINAL body
    // (unaffected by the file-input rewrite) so an upstream failure below can be
    // attributed to a specific tool call in the logs.
    let rpc_meta = extract_rpc_meta(&body_bytes);

    // A batched tool call would reach the control plane with no invocation
    // identity, so it is refused here rather than silently degraded.
    if rpc_meta.batch && batch_has_tool_call(&body_bytes) {
        tracing::warn!(
            agent = %state.config.agent_id,
            "refused a batched tools/call: MCP tool calls must be sent one per request",
        );
        return (
            StatusCode::BAD_REQUEST,
            [("content-type", "application/json")],
            serde_json::to_vec(&serde_json::json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": {
                    "code": -32600,
                    "message": "batched tools/call is not supported; send one tool call per request",
                },
            }))
            .unwrap_or_default(),
        )
            .into_response();
    }

    let private_invocation = match headers.get(DOCUMENT_INVOCATION_HEADER) {
        Some(raw_invocation_id) => {
            let request_id = serde_json::from_slice::<Value>(&body_bytes)
                .ok()
                .and_then(|value| value.get("id").cloned())
                .unwrap_or(Value::Null);
            match claim_document_invocation(
                &state.document_invocations,
                &method,
                uri.path(),
                &headers,
                &body_bytes,
                raw_invocation_id,
            )
            .await
            {
                Ok(id) => Some(id),
                Err(error) => {
                    tracing::warn!(
                        agent = %state.config.agent_id,
                        reason = %error,
                        "refused private document invocation",
                    );
                    return private_invocation_error(&request_id, &error);
                }
            }
        }
        None => None,
    };

    // One logical invocation, one call id — see `CallLedger`. Only `tools/call`
    // carries one: nothing else on this wire becomes a task-state command. The
    // key carries the request PATH too: this proxy fronts the `unc` server and
    // every custom one, and their JSON-RPC id spaces are independent.
    let call_key = match (
        private_invocation.is_none(),
        rpc_meta.method.as_deref(),
        rpc_meta.tool.as_deref(),
        rpc_meta.id_key.as_deref(),
    ) {
        (true, Some("tools/call"), Some(tool), Some(id_key)) => {
            Some(format!("{}\u{1}{}\u{1}{}", uri.path(), id_key, tool))
        }
        _ => None,
    };
    let flush = match (
        state.config.repository_flush.as_ref(),
        method == Method::POST,
        private_invocation,
        rpc_meta.method.as_deref(),
        rpc_meta.tool.as_deref(),
    ) {
        (Some(flush), true, None, Some("tools/call"), Some("submit_result")) => Some(flush),
        _ => None,
    };
    let call_id = match (private_invocation, &call_key) {
        (Some(id), _) => Some(format!("doc:{id}")),
        (None, Some(key)) => Some(claim_call_id(&state.calls, key).await),
        (None, None) => None,
    };

    let materialize_response = method == Method::POST
        && uri.path() == "/mcp"
        && rpc_meta.method.as_deref() == Some("tools/call");
    let request_id = serde_json::from_slice::<Value>(&body_bytes)
        .ok()
        .and_then(|value| value.get("id").cloned())
        .unwrap_or(Value::Null);
    let started = std::time::Instant::now();
    let mut retired = state.catalog.retirement();
    let response = tokio::select! {
        biased;
        _ = retired.wait_for(|retired| *retired) => {
            return (StatusCode::BAD_GATEWAY, "proxy retired").into_response();
        }
        response = state.forwarding.request(&state, forwarding::Request {
            method, url: &upstream_url, headers: &headers, body: forwarded_body,
            call_id: call_id.as_deref(), flush,
        }) => response,
    };
    match response {
        Ok(resp) => {
            let mut status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);

            // One line per tool call that actually reached the control plane.
            // The adapter logs the CLI's intent to call a tool (`codex item
            // started`); this logs the call leaving the runtime. A tool the CLI
            // announced with no line here never made it out.
            if rpc_meta.method.as_deref() == Some("tools/call") {
                tracing::info!(
                    agent = %state.config.agent_id,
                    tool = rpc_meta.tool.as_deref().unwrap_or("?"),
                    request_id = %rpc_meta.id,
                    status = status.as_u16(),
                    // Time to response headers. The body streams afterwards, so
                    // this is upstream latency, not total tool duration.
                    upstream_ms = started.elapsed().as_millis() as u64,
                    "MCP tool call forwarded",
                );
            }

            let mut response_headers = HeaderMap::new();

            // Forward selected headers from the upstream response.
            for &name in FORWARD_RESPONSE_HEADERS {
                if let Some(val) = resp.headers().get(name) {
                    let v: axum::http::HeaderValue = val.to_owned();
                    response_headers.insert(
                        axum::http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                        v,
                    );
                }
            }

            // Stream the response body instead of buffering it.
            // This is critical for SSE (text/event-stream) responses from GET requests.
            let broke = Arc::new(AtomicBool::new(!status.is_success()));
            let broke_stream = broke.clone();
            let json_response =
                resp.headers()
                    .get("content-type")
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| {
                        value.split(';').next().is_some_and(|mime| {
                            mime.trim().eq_ignore_ascii_case("application/json")
                        })
                    });
            let mut local_materialization_error = false;
            let stream: std::pin::Pin<
                Box<
                    dyn futures_util::Stream<Item = Result<axum::body::Bytes, std::io::Error>>
                        + Send,
                >,
            > = if materialize_response && json_response {
                let result = match buffer_json_response(resp).await {
                    Ok(bytes) => {
                        materialization::process_response(
                            state.config.materialization.as_ref(),
                            bytes,
                        )
                        .await
                    }
                    Err(error) => Err(error),
                };
                let bytes = match result {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        local_materialization_error = true;
                        status = StatusCode::OK;
                        response_headers.insert(
                            "content-type",
                            axum::http::HeaderValue::from_static("application/json"),
                        );
                        let reason: String = error
                            .to_string()
                            .replace(['\r', '\n'], " ")
                            .chars()
                            .take(1024)
                            .collect();
                        serde_json::to_vec(&serde_json::json!({
                                "jsonrpc": "2.0", "id": request_id,
                                "result": { "isError": true, "content": [{ "type": "text", "text": format!("Materialization failed: {reason}") }] }
                            })).unwrap_or_default()
                    }
                };
                Box::pin(futures_util::stream::once(async move {
                    Ok(axum::body::Bytes::from(bytes))
                }))
            } else {
                Box::pin(resp.bytes_stream().map_err(move |e| {
                    broke_stream.store(true, Ordering::Relaxed);
                    std::io::Error::other(e)
                }))
            };

            let mut stop = state.catalog.retirement();
            let stream = stream.take_until(async move {
                // A terminal tool error is locally buffered and safe to deliver
                // after retirement. In particular, the materialization fence's
                // refusal must reach the CLI as JSON, not an empty HTTP 200.
                if local_materialization_error {
                    std::future::pending::<()>().await;
                }
                let _ = stop.wait_for(|retired| *retired).await;
            });
            let retirement = state.catalog.retirement();
            let body = match (call_key, call_id, private_invocation) {
                // Close the ledger entry only when the LAST byte has left for
                // the agent. A stream dropped mid-body (agent gone, connection
                // reset) leaves the call open, so its retry keeps the same
                // identity and the control plane replays instead of reapplying.
                (Some(key), Some(id), None) => {
                    let ledger = state.calls.clone();
                    let tail = futures_util::stream::once(async move {
                        if !broke.load(Ordering::Relaxed) && !*retirement.borrow() {
                            mark_call_delivered(&ledger, &key, &id).await;
                        }
                        Ok::<axum::body::Bytes, std::io::Error>(axum::body::Bytes::new())
                    });
                    Body::from_stream(stream.chain(tail))
                }
                (None, Some(_), Some(invocation_id)) => {
                    let ledger = state.document_invocations.clone();
                    let tail = futures_util::stream::once(async move {
                        if !broke.load(Ordering::Relaxed) && !*retirement.borrow() {
                            mark_document_invocation_completed(&ledger, invocation_id).await;
                        }
                        Ok::<axum::body::Bytes, std::io::Error>(axum::body::Bytes::new())
                    });
                    Body::from_stream(stream.chain(tail))
                }
                _ => Body::from_stream(stream),
            };

            (status, response_headers, body).into_response()
        }
        Err(e) => {
            // Surface the full reqwest source chain + classification + the status
            // we return to the agent (502) + which tool/request failed, so the
            // cause is diagnosable from ClickHouse alone (no opaque 502s).
            let status = StatusCode::BAD_GATEWAY;
            let transport = match &e {
                forwarding::ForwardError::Transport(error) => Some(error),
                _ => None,
            };
            tracing::warn!(
                agent = %state.config.agent_id,
                method = rpc_meta.method.as_deref().unwrap_or("?"),
                tool = rpc_meta.tool.as_deref().unwrap_or("?"),
                request_id = %rpc_meta.id,
                returned_status = status.as_u16(),
                is_timeout = transport.is_some_and(reqwest::Error::is_timeout),
                is_connect = transport.is_some_and(reqwest::Error::is_connect),
                is_request = transport.is_some_and(reqwest::Error::is_request),
                is_body = transport.is_some_and(reqwest::Error::is_body),
                source_chain = %error_source_chain(&e),
                "MCP proxy upstream error",
            );
            (status, "upstream error").into_response()
        }
    }
}

async fn buffer_json_response(response: reqwest::Response) -> crate::types::Result<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|size| size > RESPONSE_BYTE_LIMIT as u64)
    {
        return Err(crate::types::RuntimeError::Other(
            "MCP JSON response exceeds 64 MiB".into(),
        ));
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk
            .map_err(|e| crate::types::RuntimeError::Other(format!("MCP response body: {e}")))?;
        if bytes
            .len()
            .checked_add(chunk.len())
            .is_none_or(|size| size > RESPONSE_BYTE_LIMIT)
        {
            return Err(crate::types::RuntimeError::Other(
                "MCP JSON response exceeds 64 MiB".into(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn claim_document_invocation(
    ledger: &DocumentInvocationLedger,
    method: &Method,
    path: &str,
    headers: &HeaderMap,
    body: &[u8],
    raw_invocation_id: &axum::http::HeaderValue,
) -> Result<uuid::Uuid, String> {
    if headers.get_all(DOCUMENT_INVOCATION_HEADER).iter().count() != 1 {
        return Err("x-unc-doc-invocation-id must be sent exactly once".to_string());
    }
    let raw_invocation_id = raw_invocation_id
        .to_str()
        .map_err(|_| "x-unc-doc-invocation-id must be a canonical UUID".to_string())?;
    let invocation_id = uuid::Uuid::parse_str(raw_invocation_id)
        .map_err(|_| "x-unc-doc-invocation-id must be a canonical UUID".to_string())?;
    if invocation_id.hyphenated().to_string() != raw_invocation_id {
        return Err("x-unc-doc-invocation-id must be a canonical UUID".to_string());
    }
    if headers.get_all(DOCUMENT_CLIENT_HEADER).iter().count() != 1
        || headers
            .get(DOCUMENT_CLIENT_HEADER)
            .and_then(|value| value.to_str().ok())
            != Some(DOCUMENT_CLIENT_NAME)
    {
        return Err("x-unc-doc-invocation-id is private to x-unc-client: doc".to_string());
    }
    if *method != Method::POST {
        return Err("private document invocations require POST".to_string());
    }

    let parsed: Value = serde_json::from_slice(body)
        .map_err(|_| "private document invocation body must be one JSON-RPC request".to_string())?;
    let object = parsed.as_object().ok_or_else(|| {
        "private document invocation body must be one JSON-RPC request".to_string()
    })?;
    if object.get("method").and_then(Value::as_str) != Some("tools/call")
        || matches!(object.get("id"), None | Some(Value::Null))
    {
        return Err("private document invocation must be one tools/call request".to_string());
    }
    let tool = object
        .get("params")
        .and_then(Value::as_object)
        .and_then(|params| params.get("name"))
        .and_then(Value::as_str)
        .ok_or_else(|| "private document invocation must name a document mutation".to_string())?;
    let arguments = object
        .get("params")
        .and_then(Value::as_object)
        .and_then(|params| params.get("arguments"))
        .filter(|arguments| arguments.is_object())
        .cloned()
        .ok_or_else(|| "private document invocation arguments must be an object".to_string())?;
    let request = NormalizedDocumentMutationRequest::new(path, tool, arguments);
    if !request.is_supported_tool() {
        return Err(
            "private document invocation supports only create_document or update_document"
                .to_string(),
        );
    }
    let fingerprint = request.fingerprint();
    let mut invocations = ledger.lock().await;
    match invocations.get_mut(&invocation_id) {
        Some(existing) if existing.fingerprint != fingerprint => {
            return Err("document invocation id was reused for a different request".to_string())
        }
        Some(existing) => {
            existing.active = true;
        }
        None => {
            if invocations.len() >= MAX_TRACKED_CALLS {
                invocations.retain(|_, invocation| invocation.active);
                if invocations.len() >= MAX_TRACKED_CALLS {
                    return Err("too many private document invocations are in flight".to_string());
                }
            }
            invocations.insert(
                invocation_id,
                TrackedDocumentInvocation {
                    fingerprint,
                    active: true,
                },
            );
        }
    }
    Ok(invocation_id)
}

fn private_invocation_error(request_id: &Value, message: &str) -> axum::response::Response {
    (
        StatusCode::BAD_REQUEST,
        [("content-type", "application/json")],
        serde_json::to_vec(&serde_json::json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "error": { "code": -32600, "message": message },
        }))
        .unwrap_or_default(),
    )
        .into_response()
}

/// JSON-RPC envelope fields useful for attributing an upstream failure.
#[derive(Debug, PartialEq)]
struct RpcMeta {
    /// JSON-RPC `method` (e.g. `tools/call`, `initialize`).
    method: Option<String>,
    /// For `tools/call`, the `params.name` tool being invoked.
    tool: Option<String>,
    /// JSON-RPC `id` rendered as a string (`"null"` when absent).
    id: String,
    /// The id with its JSON type preserved (`n:19` vs `s:19`), `None` when the
    /// message carries no id at all. The flattened [`RpcMeta::id`] is for logs
    /// only: it cannot tell numeric `19` from string `"19"`, and it renders an
    /// absent id exactly like the (legal) string id `"null"`. Identity keys off
    /// THIS.
    id_key: Option<String>,
    /// True when the body is a JSON-RPC batch (a top-level array).
    batch: bool,
}

impl Default for RpcMeta {
    fn default() -> Self {
        Self {
            method: None,
            tool: None,
            id: "null".to_string(),
            id_key: None,
            batch: false,
        }
    }
}

/// Best-effort parse of the JSON-RPC envelope. Never fails — a non-JSON or
/// unexpected body yields defaults (so logging still works for malformed input).
fn extract_rpc_meta(body: &[u8]) -> RpcMeta {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => return RpcMeta::default(),
    };
    if parsed.is_array() {
        return RpcMeta {
            batch: true,
            // A batch has no single invocation: which element a call id would
            // belong to is undefined. `batch_has_tool_call` decides what happens
            // to it; nothing here claims an identity for it.
            ..RpcMeta::default()
        };
    }
    let method = parsed
        .get("method")
        .and_then(Value::as_str)
        .map(String::from);
    let tool = parsed
        .pointer("/params/name")
        .and_then(Value::as_str)
        .map(String::from);
    let id = match parsed.get("id") {
        Some(Value::Null) | None => "null".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    };
    let id_key = match parsed.get("id") {
        Some(Value::Null) | None => None,
        Some(Value::String(s)) => Some(format!("s:{s}")),
        Some(other) => Some(format!("n:{other}")),
    };
    RpcMeta {
        method,
        tool,
        id,
        id_key,
        batch: false,
    }
}

/// True when a JSON-RPC batch carries at least one `tools/call` REQUEST (an
/// element with an id).
///
/// A batch cannot be given an invocation identity: one header cannot name one
/// call per element. Batches were also dropped from the MCP spec in 2025-06-18
/// and no client the runtime spawns sends one. Rather than let a batched tool
/// call reach the control plane with no identity, the proxy refuses it — a
/// batch of notifications, which carries no request at all, still passes.
fn batch_has_tool_call(body: &[u8]) -> bool {
    let Ok(Value::Array(elements)) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    elements.iter().any(|el| {
        el.get("method").and_then(Value::as_str) == Some("tools/call")
            && !matches!(el.get("id"), None | Some(Value::Null))
    })
}

/// Render an error and its full `source()` chain as `outer -> inner -> ...` so a
/// reqwest "error sending request" reveals the real cause (timeout / connection
/// refused / connection reset / closed before response).
fn error_source_chain(err: &dyn std::error::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut src = err.source();
    while let Some(s) = src {
        parts.push(s.to_string());
        src = s.source();
    }
    parts.join(" -> ")
}

// ---------------------------------------------------------------------------
// File-backed tool input interception
// ---------------------------------------------------------------------------

enum Intercept {
    /// Body is untouched; forward as-is.
    PassThrough,
    /// Body was rewritten (e.g., `path` replaced with file contents); forward the new bytes.
    Rewritten(Vec<u8>),
    /// Don't forward — return this response directly to the agent.
    ShortCircuit(axum::response::Response),
}

#[derive(Clone, Copy)]
enum FileInputShape {
    Scalar,
    Array,
    Nested(&'static str),
}

#[derive(Clone, Copy)]
struct FileInput {
    tool: &'static str,
    source: &'static str,
    target: &'static str,
    max_bytes: usize,
    shape: FileInputShape,
}

const PLAN_BYTES: usize = 4 * 65_535;
const ASSIGNMENT_BYTES: usize = 4 * 32_768;
const DOCUMENT_BYTES: usize = 4 * 262_144;
const MEMORY_BYTES: usize = 1024 * 1024;
const LOOP_BYTES: usize = 4 * 262_144;
/// `AGENT_RULE_CONTENT_MAX` characters at four UTF-8 bytes each.
const PROMPT_RULE_BYTES: usize = 4 * 65_536;

macro_rules! file_input {
    ($tool:literal, $source:literal, $target:literal, $cap:expr) => {
        FileInput {
            tool: $tool,
            source: $source,
            target: $target,
            max_bytes: $cap,
            shape: FileInputShape::Scalar,
        }
    };
    ($tool:literal, $source:literal, $target:literal, $cap:expr, $shape:expr) => {
        FileInput {
            tool: $tool,
            source: $source,
            target: $target,
            max_bytes: $cap,
            shape: $shape,
        }
    };
}

/// File-backed inputs accepted by the unc MCP server. The proxy alone resolves
/// these paths; the upstream receives ordinary inline arguments.
const FILE_INPUTS: &[FileInput] = &[
    file_input!("submit_plan", "path", "path", PLAN_BYTES),
    file_input!("create_task", "content_path", "content", PLAN_BYTES),
    file_input!("fill_task_details", "content_path", "content", PLAN_BYTES),
    file_input!("update_task", "content_path", "content", PLAN_BYTES),
    file_input!("update_child", "content_path", "content", PLAN_BYTES),
    file_input!("create_child", "assignment_path", "assignment", PLAN_BYTES),
    file_input!(
        "request_changes",
        "assignment_path",
        "assignment",
        ASSIGNMENT_BYTES
    ),
    file_input!(
        "request_validation",
        "assignment_path",
        "assignment",
        ASSIGNMENT_BYTES
    ),
    file_input!(
        "request_validation",
        "assignment_path",
        "assignment",
        ASSIGNMENT_BYTES,
        FileInputShape::Nested("validations")
    ),
    file_input!("assign", "content_path", "content", ASSIGNMENT_BYTES),
    file_input!(
        "fork_agent",
        "source_assignment_path",
        "source_assignment",
        ASSIGNMENT_BYTES
    ),
    file_input!(
        "fork_agent",
        "assignment_paths",
        "assignments",
        ASSIGNMENT_BYTES,
        FileInputShape::Array
    ),
    file_input!(
        "add_worker",
        "assignment_paths",
        "assignments",
        ASSIGNMENT_BYTES,
        FileInputShape::Array
    ),
    file_input!("create_document", "body_path", "body", DOCUMENT_BYTES),
    file_input!("update_document", "body_path", "body", DOCUMENT_BYTES),
    file_input!("create_loop", "definition_path", "definition", LOOP_BYTES),
    file_input!("update_loop", "definition_path", "definition", LOOP_BYTES),
    file_input!("save_memory", "content_path", "content", MEMORY_BYTES),
    file_input!("update_memory", "content_path", "content", MEMORY_BYTES),
    file_input!(
        "create_prompt_rule",
        "content_path",
        "content",
        PROMPT_RULE_BYTES
    ),
    file_input!(
        "update_prompt_rule",
        "content_path",
        "content",
        PROMPT_RULE_BYTES
    ),
    file_input!("answer_question", "answer_path", "answer", ASSIGNMENT_BYTES),
    file_input!(
        "resolve_blocker",
        "resolution_path",
        "resolution",
        ASSIGNMENT_BYTES
    ),
    file_input!(
        "finish_assignment",
        "outcome_path",
        "outcome",
        ASSIGNMENT_BYTES
    ),
];

fn maybe_intercept_file_inputs(
    body_bytes: &[u8],
    agent_root: Option<&crate::safe_remove::PinnedRoot>,
) -> Intercept {
    let mut parsed: Value = match serde_json::from_slice(body_bytes) {
        Ok(v) => v,
        Err(_) => return Intercept::PassThrough,
    };
    let Some(obj) = parsed.as_object_mut() else {
        return Intercept::PassThrough;
    };
    if obj.get("method").and_then(Value::as_str) != Some("tools/call") {
        return Intercept::PassThrough;
    }
    let request_id = obj.get("id").cloned().unwrap_or(Value::Null);
    let Some(params) = obj.get_mut("params").and_then(Value::as_object_mut) else {
        return Intercept::PassThrough;
    };
    let Some(tool) = params
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return Intercept::PassThrough;
    };
    if !FILE_INPUTS.iter().any(|entry| entry.tool == tool) {
        return Intercept::PassThrough;
    }
    let Some(args) = params.get_mut("arguments").and_then(Value::as_object_mut) else {
        return Intercept::ShortCircuit(tool_error_response(
            &request_id,
            &format!("{tool} requires arguments."),
        ));
    };
    let has_file_input = FILE_INPUTS
        .iter()
        .filter(|entry| entry.tool == tool)
        .any(|entry| match entry.shape {
            FileInputShape::Scalar | FileInputShape::Array => args.contains_key(entry.source),
            FileInputShape::Nested(key) => {
                args.get(key)
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items.iter().any(|item| {
                            item.as_object()
                                .is_some_and(|fields| fields.contains_key(entry.source))
                        })
                    })
            }
        });
    if !has_file_input {
        return if tool == "submit_plan" {
            Intercept::ShortCircuit(tool_error_response(
                &request_id,
                "submit_plan requires a `path` argument.",
            ))
        } else {
            Intercept::PassThrough
        };
    }
    let Some(agent_root) = agent_root else {
        return Intercept::ShortCircuit(tool_error_response(
            &request_id,
            "Agent file directory is unavailable.",
        ));
    };
    let mut changed = false;
    for entry in FILE_INPUTS.iter().filter(|entry| entry.tool == tool) {
        let result = match entry.shape {
            FileInputShape::Scalar => swap_scalar(args, entry, agent_root),
            FileInputShape::Array => swap_array(args, entry, agent_root),
            FileInputShape::Nested(key) => {
                let mut any = false;
                if let Some(value) = args.get_mut(key) {
                    let Some(items) = value.as_array_mut() else {
                        return Intercept::ShortCircuit(tool_error_response(
                            &request_id,
                            &format!("{tool}.{key} must be an array."),
                        ));
                    };
                    for (index, item) in items.iter_mut().enumerate() {
                        let Some(fields) = item.as_object_mut() else {
                            return Intercept::ShortCircuit(tool_error_response(
                                &request_id,
                                &format!("{tool}.{key}[{index}] must be an object."),
                            ));
                        };
                        match swap_scalar(fields, entry, agent_root) {
                            Ok(swapped) => any |= swapped,
                            Err(error) => {
                                return Intercept::ShortCircuit(tool_error_response(
                                    &request_id,
                                    &format!("{tool}.{key}[{index}]: {error}"),
                                ))
                            }
                        }
                    }
                }
                Ok(any)
            }
        };
        match result {
            Ok(swapped) => changed |= swapped,
            Err(error) => {
                return Intercept::ShortCircuit(tool_error_response(
                    &request_id,
                    &format!("{tool}: {error}"),
                ))
            }
        }
    }
    if tool == "submit_plan" && !changed {
        return Intercept::ShortCircuit(tool_error_response(
            &request_id,
            "submit_plan requires a `path` argument.",
        ));
    }
    if !changed {
        return Intercept::PassThrough;
    }
    match serde_json::to_vec(&parsed) {
        Ok(bytes) => Intercept::Rewritten(bytes),
        Err(error) => Intercept::ShortCircuit(tool_error_response(
            &request_id,
            &format!("Failed to serialize {tool}: {error}"),
        )),
    }
}

fn swap_scalar(
    args: &mut serde_json::Map<String, Value>,
    entry: &FileInput,
    agent_root: &crate::safe_remove::PinnedRoot,
) -> Result<bool, String> {
    let Some(path) = args.get(entry.source) else {
        return Ok(false);
    };
    let path = path
        .as_str()
        .ok_or_else(|| format!("{} must be a string", entry.source))?;
    if entry.source != entry.target && args.contains_key(entry.target) {
        return Err(format!(
            "{} and {} cannot both be supplied",
            entry.source, entry.target
        ));
    }
    let content = read_file_input(
        agent_root,
        path,
        entry.max_bytes,
        entry.tool == "submit_plan",
    )?;
    args.insert(entry.target.to_string(), Value::String(content));
    if entry.source != entry.target {
        args.remove(entry.source);
    }
    Ok(true)
}

fn swap_array(
    args: &mut serde_json::Map<String, Value>,
    entry: &FileInput,
    agent_root: &crate::safe_remove::PinnedRoot,
) -> Result<bool, String> {
    let Some(value) = args.get(entry.source) else {
        return Ok(false);
    };
    if args.contains_key(entry.target) {
        return Err(format!(
            "{} and {} cannot both be supplied",
            entry.source, entry.target
        ));
    }
    let paths = value
        .as_array()
        .ok_or_else(|| format!("{} must be an array", entry.source))?;
    let mut contents = Vec::with_capacity(paths.len());
    for (index, path) in paths.iter().enumerate() {
        let path = path
            .as_str()
            .ok_or_else(|| format!("{}[{index}] must be a string", entry.source))?;
        contents.push(Value::String(read_file_input(
            agent_root,
            path,
            entry.max_bytes,
            false,
        )?));
    }
    args.insert(entry.target.to_string(), Value::Array(contents));
    args.remove(entry.source);
    Ok(true)
}

fn read_file_input(
    agent_root: &crate::safe_remove::PinnedRoot,
    raw: &str,
    cap: usize,
    reject_blank: bool,
) -> Result<String, String> {
    let (_, file) = open_agent_input_file(agent_root, raw)
        .map_err(|error| format!("Cannot open `{raw}`: {error}"))?;
    let mut bytes = Vec::new();
    file.take((cap + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Cannot read `{raw}`: {error}"))?;
    if bytes.len() > cap {
        return Err(format!("`{raw}` exceeds the {cap}-byte limit"));
    }
    let content = String::from_utf8(bytes).map_err(|_| format!("`{raw}` is not UTF-8"))?;
    if reject_blank && content.trim().is_empty() {
        return Err(format!("`{raw}` is empty"));
    }
    Ok(content)
}

/// Build a JSON-RPC response that mimics an MCP tool error (`result.isError = true`).
/// This matches what the control-plane MCP server returns when a tool handler
/// throws, so the agent's CLI surfaces the message to the model.
fn tool_error_response(request_id: &Value, message: &str) -> axum::response::Response {
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": request_id,
        "result": {
            "isError": true,
            "content": [{ "type": "text", "text": message }],
        },
    });
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    let mut headers = HeaderMap::new();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/json"),
    );
    (StatusCode::OK, headers, bytes).into_response()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod materialization_tests;

#[cfg(test)]
mod tests {
    #[test]
    fn local_proxy_url_preserves_mcp_path() {
        let out = super::local_proxy_url("https://unc.example.com/mcp", "http://127.0.0.1:54321");
        assert_eq!(out.as_deref(), Some("http://127.0.0.1:54321/mcp"));
    }

    #[test]
    fn local_proxy_url_preserves_custom_proxy_path() {
        let out = super::local_proxy_url(
            "https://unc.example.com/api/mcp-proxy/srv_abc123",
            "http://127.0.0.1:54321",
        );
        assert_eq!(
            out.as_deref(),
            Some("http://127.0.0.1:54321/api/mcp-proxy/srv_abc123")
        );
    }

    #[test]
    fn local_proxy_url_preserves_query_string() {
        let out = super::local_proxy_url(
            "https://unc.example.com/api/mcp-proxy/srv1?foo=bar&baz=1",
            "http://127.0.0.1:1234",
        );
        assert_eq!(
            out.as_deref(),
            Some("http://127.0.0.1:1234/api/mcp-proxy/srv1?foo=bar&baz=1")
        );
    }

    #[test]
    fn local_proxy_url_returns_none_on_garbage_url() {
        assert_eq!(
            super::local_proxy_url("not a url", "http://127.0.0.1:1234"),
            None
        );
    }

    use super::*;
    use serde_json::json;
    use tempfile::NamedTempFile;

    /// A client that presents `proxy`'s bearer on every request.
    pub(super) fn authorized_client(proxy: &McpProxy) -> reqwest::Client {
        let mut headers = reqwest::header::HeaderMap::new();
        for (name, value) in proxy.agent_facing_headers() {
            headers.insert(
                reqwest::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                reqwest::header::HeaderValue::from_str(&value).unwrap(),
            );
        }
        reqwest::Client::builder()
            .default_headers(headers)
            .build()
            .unwrap()
    }

    /// Upstream that records the `Authorization` of every request it gets.
    async fn start_recording_upstream() -> (
        String,
        Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinHandle<()>,
    ) {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = seen.clone();
        let app = Router::new().fallback(move |headers: HeaderMap| {
            let record = record.clone();
            async move {
                record.lock().unwrap().push(
                    headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_string(),
                );
                "{}"
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        (origin, seen, handle)
    }

    pub(super) fn sibling_config(origin: &str, token: &str, agent: &str) -> McpProxyConfig {
        McpProxyConfig {
            direct: None,
            upstream_origin: origin.to_string(),
            session_token: token.to_string(),
            agent_id: AgentId::new(agent),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        }
    }

    #[tokio::test]
    async fn local_tool_refusals_have_plain_text_content() {
        let response = tool_error_response(&serde_json::json!(42), "File input is not UTF-8");
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let envelope: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(envelope["id"], 42);
        assert_eq!(envelope["result"]["isError"], true);
        assert_eq!(
            envelope["result"]["content"][0]["text"],
            "File input is not UTF-8"
        );
    }

    /// The bearer reaches agents as `UNC_MCP_PROXY_TOKEN` and as the
    /// `Authorization` header value; both spellings are masked once the proxy
    /// has started.
    #[tokio::test]
    async fn started_proxy_bearer_is_redacted_in_env_and_headers() {
        let proxy = McpProxy::start(sibling_config("", "session", "redacted"))
            .await
            .unwrap();
        let token = proxy.agent_token().to_string();
        let registry = super::token_registry();
        let env = format!("{PROXY_TOKEN_ENV}={token}\n");
        let redacted = String::from_utf8(registry.redact_bytes(env.as_bytes())).unwrap();
        assert_eq!(redacted, format!("{PROXY_TOKEN_ENV}=[redacted]\n"));
        let headers = proxy.agent_facing_headers();
        assert!(!headers.is_empty());
        for (name, value) in headers {
            let line = format!("UNC_MCP_HEADER_0={name}: {value}");
            let redacted = String::from_utf8(registry.redact_bytes(line.as_bytes())).unwrap();
            assert!(!redacted.contains(&token), "{redacted}");
            assert!(redacted.contains("[redacted]"), "{redacted}");
        }
        proxy.shutdown().await;
    }

    /// One agent cannot spend a sibling's session through the sibling's
    /// loopback proxy: no bearer, the retired placeholder and its own proxy's
    /// bearer all get 403, and the upstream never sees the sibling's session.
    #[tokio::test]
    async fn sibling_proxy_rejects_foreign_or_missing_bearers() {
        let (origin, seen, _upstream) = start_recording_upstream().await;
        let a = McpProxy::start(sibling_config(&origin, "session-a", "a"))
            .await
            .unwrap();
        let b = McpProxy::start(sibling_config(&origin, "session-b", "b"))
            .await
            .unwrap();
        assert_ne!(a.agent_token(), b.agent_token());
        let url = format!("http://127.0.0.1:{}/mcp", b.port);
        let plain = reqwest::Client::new();
        for authorization in [
            None,
            Some("Bearer unc-runtime-mcp-proxy".to_string()),
            Some(format!("Bearer {}", a.agent_token())),
            Some(format!("Bearer {}x", b.agent_token())),
        ] {
            let mut request = plain.post(&url).body("{}");
            if let Some(value) = &authorization {
                request = request.header("Authorization", value);
            }
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), 403, "{authorization:?} was accepted");
        }
        assert!(seen.lock().unwrap().is_empty(), "upstream reached");

        let response = authorized_client(&b)
            .post(&url)
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(*seen.lock().unwrap(), vec!["Bearer session-b".to_string()]);
        a.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test]
    async fn well_known_answers_404_without_a_bearer() {
        let (origin, seen, _upstream) = start_recording_upstream().await;
        let proxy = McpProxy::start(sibling_config(&origin, "s", "a"))
            .await
            .unwrap();
        let response = reqwest::Client::new()
            .get(format!(
                "http://127.0.0.1:{}/.well-known/oauth-authorization-server",
                proxy.port
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 404);
        assert!(seen.lock().unwrap().is_empty());
        proxy.shutdown().await;
    }

    #[test]
    fn bearer_comparison_needs_every_byte() {
        assert!(constant_time_eq(b"Bearer abc", b"Bearer abc"));
        assert!(!constant_time_eq(b"Bearer abc", b"Bearer abd"));
        assert!(!constant_time_eq(b"Bearer abc", b"Bearer ab"));
        assert!(!constant_time_eq(b"", b"Bearer abc"));
    }

    fn file_call(tool: &str, arguments: Value) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "jsonrpc": "2.0", "id": 77, "method": "tools/call",
            "params": { "name": tool, "arguments": arguments }
        }))
        .unwrap()
    }

    fn rewritten_arguments(bytes: &[u8], root: &std::path::Path) -> Value {
        let pinned = crate::safe_remove::PinnedRoot::admit(root, false).unwrap();
        match maybe_intercept_file_inputs(bytes, Some(&pinned)) {
            Intercept::Rewritten(body) => {
                serde_json::from_slice::<Value>(&body).unwrap()["params"]["arguments"].clone()
            }
            _ => panic!("expected rewritten tool call"),
        }
    }

    fn rejects_file_call(bytes: &[u8], root: &std::path::Path) {
        let pinned = crate::safe_remove::PinnedRoot::admit(root, false).unwrap();
        assert!(matches!(
            maybe_intercept_file_inputs(bytes, Some(&pinned)),
            Intercept::ShortCircuit(_)
        ));
    }

    #[test]
    fn replaced_agent_root_short_circuits_file_input() {
        for symlink in [true, false] {
            let repos = tempfile::tempdir().unwrap();
            let agents = repos.path().join("agents");
            std::fs::create_dir(&agents).unwrap();
            let root = crate::safe_remove::PinnedRoot::admit(&agents, false)
                .unwrap()
                .child(std::path::Path::new("1"), true)
                .unwrap();
            let private = repos.path().join("runtime/1");
            std::fs::create_dir_all(&private).unwrap();
            std::fs::write(private.join(".mcp.json"), b"secret").unwrap();
            std::fs::rename(root.path(), agents.join("old")).unwrap();
            if symlink {
                std::os::unix::fs::symlink(&private, root.path()).unwrap();
            } else {
                std::fs::rename(&private, root.path()).unwrap();
            }
            let call = file_call(
                "create_task",
                json!({"content_path": "$UNC_AGENT_DIR/.mcp.json"}),
            );
            assert!(matches!(
                maybe_intercept_file_inputs(&call, Some(&root)),
                Intercept::ShortCircuit(_)
            ));
        }
    }

    #[test]
    fn swaps_scalar_array_and_nested_file_inputs() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("one.md"), "first").unwrap();
        std::fs::write(root.path().join("two.md"), "second").unwrap();
        let a = root.path().join("one.md").display().to_string();
        let b = "$UNC_AGENT_DIR/two.md".to_string();
        let args = rewritten_arguments(
            &file_call(
                "fork_agent",
                json!({"source_assignment_path": a, "assignment_paths": ["one.md", b]}),
            ),
            root.path(),
        );
        assert_eq!(args["source_assignment"], "first");
        assert_eq!(args["assignments"], json!(["first", "second"]));
        assert!(args.get("source_assignment_path").is_none());
        assert!(args.get("assignment_paths").is_none());

        let args = rewritten_arguments(
            &file_call(
                "request_validation",
                json!({"validations": [
                    {"assignment_path": "one.md", "validator": "a"},
                    {"assignment_path": "${UNC_AGENT_DIR}/two.md", "validator": "b"}
                ]}),
            ),
            root.path(),
        );
        assert_eq!(args["validations"][0]["assignment"], "first");
        assert_eq!(args["validations"][1]["assignment"], "second");
    }

    #[test]
    fn swaps_prompt_rule_content_file() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("rule.md"), "Never hand-edit migrations.").unwrap();
        for tool in ["create_prompt_rule", "update_prompt_rule"] {
            let args = rewritten_arguments(
                &file_call(
                    tool,
                    json!({"name": "No manual migrations", "content_path": "rule.md"}),
                ),
                root.path(),
            );
            assert_eq!(args["content"], "Never hand-edit migrations.");
            assert_eq!(args["name"], "No manual migrations");
            assert!(args.get("content_path").is_none());
        }
    }

    #[test]
    fn swaps_loop_definition_file_as_json_text() {
        let root = tempfile::tempdir().unwrap();
        let definition = r#"{"action":"create","name":"Weekly"}"#;
        std::fs::write(root.path().join("loop.json"), definition).unwrap();
        for tool in ["create_loop", "update_loop"] {
            for path in ["loop.json", "$UNC_AGENT_DIR/loop.json"] {
                let args = rewritten_arguments(
                    &file_call(tool, json!({"definition_path": path})),
                    root.path(),
                );
                assert_eq!(args["definition"], Value::String(definition.to_string()));
                assert!(args.get("definition_path").is_none());
            }
        }
    }

    #[test]
    fn rejects_conflicts_and_unsafe_file_inputs() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("body.md"), "body").unwrap();
        std::fs::write(outside.path().join("secret"), "secret").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret"), root.path().join("link"))
            .unwrap();
        std::fs::hard_link(outside.path().join("secret"), root.path().join("hard")).unwrap();
        for args in [
            json!({"content": "inline", "content_path": "body.md"}),
            json!({"content_path": "../secret"}),
            json!({"content_path": outside.path().join("secret").display().to_string()}),
            json!({"content_path": "link"}),
            json!({"content_path": "hard"}),
            json!({"content_path": "$UNC_AGENT_DIRfoo/body.md"}),
        ] {
            rejects_file_call(&file_call("create_task", args), root.path());
        }
        rejects_file_call(
            &file_call(
                "fork_agent",
                json!({"assignments": ["inline"], "assignment_paths": ["body.md"]}),
            ),
            root.path(),
        );
        rejects_file_call(
            &file_call(
                "request_validation",
                json!({"validations": [{"assignment": "inline", "assignment_path": "body.md"}]}),
            ),
            root.path(),
        );
    }

    #[test]
    fn caps_file_bytes_before_utf8_decoding() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("large"), vec![b'x'; ASSIGNMENT_BYTES + 1]).unwrap();
        rejects_file_call(
            &file_call("answer_question", json!({"answer_path": "large"})),
            root.path(),
        );
        std::fs::write(root.path().join("invalid"), [0xff]).unwrap();
        rejects_file_call(
            &file_call("answer_question", json!({"answer_path": "invalid"})),
            root.path(),
        );
    }
    use tokio::io::AsyncWriteExt;

    /// Start a mock "control plane" upstream on a random localhost port. It echoes
    /// the incoming request path and `Authorization` header back as JSON, except for
    /// paths ending in `/sse`, which return an `text/event-stream` body so SSE
    /// streaming can be asserted. Returns `(origin, listener_handle)`; keep the
    /// handle alive for the duration of the test.
    async fn start_mock_upstream() -> (String, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().fallback(
            |uri: axum::http::Uri, headers: HeaderMap, _body: Body| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let path = uri.path().to_string();
                if path.ends_with("/sse") || uri.query().is_some_and(|q| q.contains("stream=sse")) {
                    let mut h = HeaderMap::new();
                    h.insert(
                        axum::http::header::CONTENT_TYPE,
                        axum::http::HeaderValue::from_static("text/event-stream"),
                    );
                    return (StatusCode::OK, h, format!("data: hello {auth}\n\n")).into_response();
                }
                // Echo the session id the control plane would see, and hand one
                // back the way `/mcp` does at the handshake, so both directions
                // of the MCP command-identity header can be asserted.
                let session = headers
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let call = headers
                    .get(CALL_ID_HEADER)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                // A response whose body starts and then never finishes: the
                // agent learns the call id but never receives the result.
                if uri.query().is_some_and(|q| q.contains("hang")) {
                    let head = futures_util::stream::once(async move {
                        Ok::<axum::body::Bytes, std::io::Error>(axum::body::Bytes::from(call))
                    });
                    let never = futures_util::stream::pending::<
                        Result<axum::body::Bytes, std::io::Error>,
                    >();
                    return (StatusCode::OK, Body::from_stream(head.chain(never))).into_response();
                }
                let body =
                    json!({ "path": path, "auth": auth, "session": session, "callId": call });
                let mut h = HeaderMap::new();
                h.insert(
                    "mcp-session-id",
                    axum::http::HeaderValue::from_static("minted-session"),
                );
                (StatusCode::OK, h, serde_json::to_vec(&body).unwrap()).into_response()
            },
        );
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        (format!("http://{addr}"), handle)
    }

    /// Upstream that counts the requests it receives.
    async fn start_counting_upstream() -> (String, Arc<AtomicU64>, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let received = Arc::new(AtomicU64::new(0));
        let counter = received.clone();
        let app = Router::new().fallback(move || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                (StatusCode::OK, "{}").into_response()
            }
        });
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        (format!("http://{addr}"), received, handle)
    }

    /// A flush hook that reports each call and resolves once `release` fires.
    fn gated_flush(
        entered: Arc<tokio::sync::Notify>,
        calls: Arc<AtomicU64>,
        release: watch::Receiver<bool>,
    ) -> RepositoryFlush {
        Arc::new(move || {
            let entered = entered.clone();
            let mut release = release.clone();
            calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                entered.notify_one();
                let _ = release.wait_for(|released| *released).await;
                true
            })
        })
    }

    pub(super) fn tool_call(tool: &str) -> String {
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": { "name": tool, "arguments": {} }
        })
        .to_string()
    }

    #[tokio::test]
    async fn submit_result_reaches_upstream_only_after_the_flush() {
        let (origin, received, _upstream) = start_counting_upstream().await;
        let entered = Arc::new(tokio::sync::Notify::new());
        let calls = Arc::new(AtomicU64::new(0));
        let (release, released) = watch::channel(false);
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok".to_string(),
            agent_id: AgentId::new("flush"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: Some(gated_flush(entered.clone(), calls.clone(), released)),
        })
        .await
        .unwrap();

        let url = format!("http://127.0.0.1:{}/mcp", proxy.port);
        let call = tokio::spawn(
            authorized_client(&proxy)
                .post(url)
                .body(tool_call("submit_result"))
                .send(),
        );
        entered.notified().await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            received.load(Ordering::SeqCst),
            0,
            "forwarded before the flush resolved"
        );
        assert!(!call.is_finished());

        release.send(true).unwrap();
        let resp = call.await.unwrap().unwrap();
        assert_eq!(resp.status(), 200);
        assert_eq!(received.load(Ordering::SeqCst), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn other_tools_and_paths_skip_the_flush() {
        let (origin, received, _upstream) = start_counting_upstream().await;
        let calls = Arc::new(AtomicU64::new(0));
        // Never released: a call that waited on it would hang the test.
        let (_release, released) = watch::channel(false);
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok".to_string(),
            agent_id: AgentId::new("flush"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: Some(gated_flush(
                Arc::new(tokio::sync::Notify::new()),
                calls.clone(),
                released,
            )),
        })
        .await
        .unwrap();

        let client = authorized_client(&proxy);
        for (path, body) in [
            ("/mcp", tool_call("get_task")),
            ("/mcp", tool_call("complete_todo")),
        ] {
            let resp = client
                .post(format!("http://127.0.0.1:{}{}", proxy.port, path))
                .body(body)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), 200, "{path}");
        }
        assert_eq!(received.load(Ordering::SeqCst), 2);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        proxy.shutdown().await;
    }

    /// A flush that never resolves costs at most the timeout, and counts as
    /// unconfirmed. So does one that resolves `false`.
    #[tokio::test(start_paused = true)]
    async fn repository_flush_confirms_only_on_true_within_the_timeout() {
        let flush: RepositoryFlush = Arc::new(|| Box::pin(std::future::pending()));
        let started = tokio::time::Instant::now();
        assert!(!await_repository_flush(&flush, REPOSITORY_FLUSH_TIMEOUT).await);
        assert_eq!(started.elapsed(), REPOSITORY_FLUSH_TIMEOUT);

        let refused: RepositoryFlush = Arc::new(|| Box::pin(async { false }));
        assert!(!await_repository_flush(&refused, REPOSITORY_FLUSH_TIMEOUT).await);

        let confirmed: RepositoryFlush = Arc::new(|| Box::pin(async { true }));
        assert!(await_repository_flush(&confirmed, REPOSITORY_FLUSH_TIMEOUT).await);
    }

    /// An unconfirmed repository head is never submitted; its wait consumes
    /// exactly the forwarding outage budget rather than an independent timer.
    #[tokio::test(start_paused = true)]
    async fn submit_result_with_an_unconfirmed_flush_exhausts_shared_budget() {
        let mut config = sibling_config("http://127.0.0.1:1", "token", "flush");
        config.repository_flush = Some(Arc::new(|| Box::pin(async { false })));
        let proxy = McpProxy::start(config).await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            proxy.state.agent_authorization.parse().unwrap(),
        );
        let start = tokio::time::Instant::now();
        let response = proxy_handler(
            State(proxy.state.clone()),
            Method::POST,
            "/mcp".parse().unwrap(),
            headers,
            Body::from(tool_call("submit_result")),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(start.elapsed(), forwarding::OUTAGE_BUDGET);
        assert!(
            !proxy
                .state
                .calls
                .lock()
                .await
                .values()
                .next()
                .unwrap()
                .delivered
        );
        assert_eq!(proxy.state.forwarding.held_count(), 0);
        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn forwards_path_preserving_with_bearer() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok123".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();

        let client = authorized_client(&proxy);
        // unc requests retain their path and receive the session bearer.
        for path in ["/mcp"] {
            let resp = client
                .post(format!("http://127.0.0.1:{}{}", proxy.port, path))
                .body("{}")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), 200);
            let v: Value = resp.json().await.unwrap();
            assert_eq!(v["path"].as_str(), Some(path), "path preserved for {path}");
            assert_eq!(
                v["auth"].as_str(),
                Some("Bearer tok123"),
                "bearer injected for {path}"
            );
        }

        proxy.shutdown().await;
    }

    /// The call id is what makes one invocation one command upstream: it must
    /// survive a retry of an undelivered call and must NOT be handed to a second
    /// invocation that recycles the same JSON-RPC id.
    #[tokio::test]
    async fn call_id_survives_retry_and_changes_after_delivery() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok_call".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();

        let client = authorized_client(&proxy);
        let body = json!({
            "jsonrpc": "2.0",
            "id": 19,
            "method": "tools/call",
            "params": { "name": "finish_task", "arguments": {} }
        })
        .to_string();
        let call = async || -> String {
            let resp = client
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .body(body.clone())
                .send()
                .await
                .unwrap();
            let v: Value = resp.json().await.unwrap();
            v["callId"].as_str().unwrap_or_default().to_string()
        };

        // Reading the body to completion is what marks the call delivered, so
        // these two are sequential invocations, not a retry.
        let first = call().await;
        let second = call().await;
        assert!(!first.is_empty(), "a tools/call is given a call id");
        assert_ne!(
            first, second,
            "an id recycled after a delivered response is a new invocation"
        );

        // A response whose body never reaches the agent leaves the call open.
        let mut dropped = client
            // Same path (the ledger key includes it), a hanging response body.
            .post(format!("http://127.0.0.1:{}/mcp?hang=1", proxy.port))
            .body(body.clone())
            .send()
            .await
            .unwrap();
        let head = dropped.chunk().await.unwrap().unwrap();
        let undelivered = String::from_utf8(head.to_vec()).unwrap();
        drop(dropped);
        assert_ne!(undelivered, second);
        assert_eq!(
            call().await,
            undelivered,
            "the retry of an undelivered call keeps its identity"
        );

        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn private_document_invocation_ignores_rpc_id_and_rejects_changed_request() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok_doc".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();
        let client = authorized_client(&proxy);
        let invocation = "3f6ad0e1-9c16-4de8-915d-c3c8fcb51bad";
        let call = async |id: Value, tool: &str, arguments: Value| {
            client
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .header(DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME)
                .header(DOCUMENT_INVOCATION_HEADER, invocation)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "tools/call",
                    "params": { "name": tool, "arguments": arguments },
                }))
                .send()
                .await
                .unwrap()
        };

        let first: Value = call(
            json!(1),
            "create_document",
            json!({ "title": "t", "body": "b" }),
        )
        .await
        .json()
        .await
        .unwrap();
        let replay: Value = call(
            json!(982),
            "create_document",
            json!({ "body": "b", "title": "t" }),
        )
        .await
        .json()
        .await
        .unwrap();
        assert_eq!(first["callId"], format!("doc:{invocation}"));
        assert_eq!(replay["callId"], first["callId"]);

        for mismatch in [
            call(
                json!(2),
                "create_document",
                json!({ "title": "different", "body": "b" }),
            )
            .await,
            call(
                json!(3),
                "update_document",
                json!({ "body": "b", "title": "t" }),
            )
            .await,
        ] {
            assert_eq!(mismatch.status(), StatusCode::BAD_REQUEST);
            let mismatch: Value = mismatch.json().await.unwrap();
            assert!(mismatch["error"]["message"]
                .as_str()
                .unwrap()
                .contains("different request"));
        }

        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn private_document_invocation_cache_evicts_completed_calls() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok_doc_cache".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();
        let client = authorized_client(&proxy);
        let url = format!("http://127.0.0.1:{}/mcp", proxy.port);

        for index in 0..=MAX_TRACKED_CALLS {
            let invocation = uuid::Uuid::from_u128(index as u128 + 1);
            let response = client
                .post(&url)
                .header(DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME)
                .header(DOCUMENT_INVOCATION_HEADER, invocation.to_string())
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": index,
                    "method": "tools/call",
                    "params": {
                        "name": "create_document",
                        "arguments": { "title": format!("document {index}") },
                    },
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "call {index}");
            response.bytes().await.unwrap();
        }

        let first_invocation = uuid::Uuid::from_u128(1);
        let replay = client
            .post(&url)
            .header(DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME)
            .header(DOCUMENT_INVOCATION_HEADER, first_invocation.to_string())
            .json(&json!({
                "jsonrpc": "2.0",
                "id": "replay",
                "method": "tools/call",
                "params": {
                    "name": "create_document",
                    "arguments": { "title": "document 0" },
                },
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(replay.status(), StatusCode::OK);
        let replay: Value = replay.json().await.unwrap();
        assert_eq!(
            replay["callId"],
            format!("doc:{first_invocation}"),
            "an evicted replay keeps the identity derived from its invocation UUID"
        );

        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn active_document_invocation_rejects_changed_tool_and_arguments() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok_doc_active".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();
        let client = authorized_client(&proxy);
        let invocation = "77f30d40-46ae-42fd-ac4b-93e80de8ecab";
        let original = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "create_document",
                "arguments": { "title": "original" },
            },
        });
        let mut active = client
            .post(format!("http://127.0.0.1:{}/mcp?hang=1", proxy.port))
            .header(DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME)
            .header(DOCUMENT_INVOCATION_HEADER, invocation)
            .json(&original)
            .send()
            .await
            .unwrap();
        assert_eq!(active.status(), StatusCode::OK);
        assert_eq!(
            active.chunk().await.unwrap().unwrap(),
            format!("doc:{invocation}")
        );

        for (tool, arguments) in [
            ("create_document", json!({ "title": "changed" })),
            ("update_document", json!({ "title": "original" })),
        ] {
            let mismatch = client
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .header(DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME)
                .header(DOCUMENT_INVOCATION_HEADER, invocation)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": { "name": tool, "arguments": arguments },
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(mismatch.status(), StatusCode::BAD_REQUEST);
            let mismatch: Value = mismatch.json().await.unwrap();
            assert!(mismatch["error"]["message"]
                .as_str()
                .unwrap()
                .contains("different request"));
        }

        drop(active);
        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn private_document_invocation_rejects_invalid_scope() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok_doc_scope".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();
        let client = authorized_client(&proxy);
        let url = format!("http://127.0.0.1:{}/mcp", proxy.port);
        let mutation = |tool: &str| {
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": tool, "arguments": {} },
            })
        };
        let cases = [
            (
                "not-a-uuid",
                DOCUMENT_CLIENT_NAME,
                mutation("create_document"),
            ),
            (
                "3f6ad0e1-9c16-4de8-915d-c3c8fcb51bad",
                "codex",
                mutation("create_document"),
            ),
            (
                "3f6ad0e1-9c16-4de8-915d-c3c8fcb51bad",
                DOCUMENT_CLIENT_NAME,
                mutation("read"),
            ),
        ];
        for (invocation, client_name, body) in cases {
            let response = client
                .post(&url)
                .header(DOCUMENT_CLIENT_HEADER, client_name)
                .header(DOCUMENT_INVOCATION_HEADER, invocation)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }

        let batch = client
            .post(&url)
            .header(DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME)
            .header(
                DOCUMENT_INVOCATION_HEADER,
                "3f6ad0e1-9c16-4de8-915d-c3c8fcb51bad",
            )
            .json(&json!([mutation("create_document")]))
            .send()
            .await
            .unwrap();
        assert_eq!(batch.status(), StatusCode::BAD_REQUEST);

        proxy.shutdown().await;
    }

    /// JSON-RPC ids are not interchangeable across types, paths or batches — an
    /// aliased key would hand one invocation's identity to another call.
    #[tokio::test]
    async fn call_ids_separate_id_types_paths_and_refuse_batches() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok_keys".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();

        let client = authorized_client(&proxy);
        let call = async |path: &str, id: Value| -> String {
            let body = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": "finish_task", "arguments": {} }
            })
            .to_string();
            let resp = client
                .post(format!("http://127.0.0.1:{}{}", proxy.port, path))
                .body(body)
                .send()
                .await
                .unwrap();
            let v: Value = resp.json().await.unwrap();
            v["callId"].as_str().unwrap_or_default().to_string()
        };

        // Numeric 19 and string "19" are different JSON-RPC ids.
        let numeric = call("/mcp", json!(19)).await;
        let string = call("/mcp", json!("19")).await;
        assert!(!numeric.is_empty() && !string.is_empty());
        assert_ne!(numeric, string, "id type is part of the identity");

        // "null" is a legal string id, NOT an absent one.
        let null_string = call("/mcp", json!("null")).await;
        assert!(
            !null_string.is_empty(),
            "the string id \"null\" is a real id and gets a call id"
        );

        // A batched tool call has no single invocation, so it is refused rather
        // than forwarded without one.
        let batch = client
            .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
            .body(
                json!([
                    { "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                      "params": { "name": "finish_task", "arguments": {} } },
                    { "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                      "params": { "name": "cancel_task", "arguments": {} } }
                ])
                .to_string(),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(batch.status(), 400);
        let refused: Value = batch.json().await.unwrap();
        assert_eq!(refused["error"]["code"].as_i64(), Some(-32600));

        // A batch with no request in it is not a tool call and still passes.
        let notifications = client
            .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
            .body(json!([{ "jsonrpc": "2.0", "method": "notifications/initialized" }]).to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(notifications.status(), 200);

        proxy.shutdown().await;
    }

    /// A respawn is not a retry boundary: the replacement CLI's id 19 is a
    /// different call from the old incarnation's id 19 (that collision IS task
    /// 554), so a replacement proxy must never reuse the ledger.
    #[tokio::test]
    async fn a_replacement_proxy_mints_new_call_ids() {
        let (origin, _upstream) = start_mock_upstream().await;
        let body = json!({
            "jsonrpc": "2.0",
            "id": 19,
            "method": "tools/call",
            "params": { "name": "finish_task", "arguments": {} }
        })
        .to_string();
        let mut seen = Vec::new();
        for _ in 0..2 {
            let proxy = McpProxy::start(McpProxyConfig {
                direct: None,
                upstream_origin: origin.clone(),
                session_token: "tok_respawn".to_string(),
                agent_id: AgentId::new("1"),
                agent_root: None,
                materialization: None,
                created_agent_root: false,
                repository_flush: None,
            })
            .await
            .unwrap();
            let resp = authorized_client(&proxy)
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .body(body.clone())
                .send()
                .await
                .unwrap();
            let v: Value = resp.json().await.unwrap();
            seen.push(v["callId"].as_str().unwrap_or_default().to_string());
            proxy.shutdown().await;
        }
        assert_ne!(seen[0], seen[1]);
    }

    /// MCP command identity keys off the client's `mcp-session-id`, which the
    /// control plane mints at the handshake. That only works if this proxy
    /// carries the header both ways — the agent CLI never talks to the control
    /// plane directly.
    #[tokio::test]
    async fn forwards_mcp_session_id_both_ways() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok_session".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();

        let client = authorized_client(&proxy);
        let resp = client
            .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
            .header("mcp-session-id", "client-session")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        assert_eq!(
            resp.headers()
                .get("mcp-session-id")
                .and_then(|v| v.to_str().ok()),
            Some("minted-session"),
            "a minted session id reaches the agent"
        );
        let v: Value = resp.json().await.unwrap();
        assert_eq!(
            v["session"].as_str(),
            Some("client-session"),
            "the client's session id reaches the control plane"
        );

        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn forwards_query_string_and_streams_sse() {
        let (origin, _upstream) = start_mock_upstream().await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: origin,
            session_token: "tok_sse".to_string(),
            agent_id: AgentId::new("1"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();

        let client = authorized_client(&proxy);
        let resp = client
            .get(format!(
                "http://127.0.0.1:{}/mcp?stream=sse&cursor=42",
                proxy.port
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        assert_eq!(
            resp.headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("text/event-stream"),
            "SSE content-type is forwarded"
        );
        let text = resp.text().await.unwrap();
        // Body streamed through untouched, and the bearer reached the upstream.
        assert!(text.contains("data: hello Bearer tok_sse"), "got: {text}");

        proxy.shutdown().await;
    }

    async fn write_temp(content: &str) -> NamedTempFile {
        let f = NamedTempFile::new().unwrap();
        let mut h = tokio::fs::File::create(f.path()).await.unwrap();
        h.write_all(content.as_bytes()).await.unwrap();
        h.flush().await.unwrap();
        f
    }

    #[test]
    fn extract_rpc_meta_reads_tools_call() {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": { "name": "patch_memory", "arguments": {} }
        });
        let meta = extract_rpc_meta(&serde_json::to_vec(&body).unwrap());
        assert_eq!(meta.method.as_deref(), Some("tools/call"));
        assert_eq!(meta.tool.as_deref(), Some("patch_memory"));
        assert_eq!(meta.id, "42");
    }

    #[test]
    fn extract_rpc_meta_handles_string_id_and_no_tool() {
        let body = json!({ "jsonrpc": "2.0", "id": "abc", "method": "initialize", "params": {} });
        let meta = extract_rpc_meta(&serde_json::to_vec(&body).unwrap());
        assert_eq!(meta.method.as_deref(), Some("initialize"));
        assert_eq!(meta.tool, None);
        assert_eq!(meta.id, "abc");
    }

    #[test]
    fn extract_rpc_meta_defaults_on_garbage() {
        let meta = extract_rpc_meta(b"not json");
        assert_eq!(meta, RpcMeta::default());
        assert_eq!(meta.id, "null");
    }

    #[test]
    fn error_source_chain_joins_sources() {
        use std::fmt;
        #[derive(Debug)]
        struct Inner;
        impl fmt::Display for Inner {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "connection reset")
            }
        }
        impl std::error::Error for Inner {}
        #[derive(Debug)]
        struct Outer(Inner);
        impl fmt::Display for Outer {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "error sending request")
            }
        }
        impl std::error::Error for Outer {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        assert_eq!(
            error_source_chain(&Outer(Inner)),
            "error sending request -> connection reset",
        );
    }

    #[tokio::test]
    async fn passes_through_non_submit_plan() {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "get_task", "arguments": {} }
        });
        let bytes = serde_json::to_vec(&body).unwrap();
        match maybe_intercept_file_inputs(
            &bytes,
            Some(
                &crate::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                    .unwrap(),
            ),
        ) {
            Intercept::PassThrough => {}
            _ => panic!("expected pass-through"),
        }
    }

    #[tokio::test]
    async fn passes_through_non_tools_call() {
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} });
        let bytes = serde_json::to_vec(&body).unwrap();
        match maybe_intercept_file_inputs(
            &bytes,
            Some(
                &crate::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                    .unwrap(),
            ),
        ) {
            Intercept::PassThrough => {}
            _ => panic!("expected pass-through"),
        }
    }

    #[tokio::test]
    async fn passes_through_non_json_body() {
        let bytes = b"not json at all";
        match maybe_intercept_file_inputs(
            bytes,
            Some(
                &crate::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                    .unwrap(),
            ),
        ) {
            Intercept::PassThrough => {}
            _ => panic!("expected pass-through"),
        }
    }

    #[tokio::test]
    async fn rewrites_submit_plan_with_valid_file() {
        let f = write_temp("# Plan\n\nDo the thing.\n").await;
        let path = f.path().to_string_lossy().to_string();
        let body = json!({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": { "name": "submit_plan", "arguments": { "path": path } }
        });
        let bytes = serde_json::to_vec(&body).unwrap();
        match maybe_intercept_file_inputs(
            &bytes,
            Some(
                &crate::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                    .unwrap(),
            ),
        ) {
            Intercept::Rewritten(new_body) => {
                let v: Value = serde_json::from_slice(&new_body).unwrap();
                let args = v
                    .pointer("/params/arguments")
                    .and_then(Value::as_object)
                    .unwrap();
                // `path` is overwritten in place with the file contents; no
                // separate `content` field is added.
                assert_eq!(
                    args.get("path").and_then(Value::as_str),
                    Some("# Plan\n\nDo the thing.\n")
                );
                assert!(!args.contains_key("content"));
            }
            _ => panic!("expected rewritten"),
        }
    }

    #[tokio::test]
    async fn short_circuits_on_missing_path() {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "submit_plan", "arguments": {} }
        });
        let bytes = serde_json::to_vec(&body).unwrap();
        match maybe_intercept_file_inputs(
            &bytes,
            Some(
                &crate::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                    .unwrap(),
            ),
        ) {
            Intercept::ShortCircuit(_) => {}
            _ => panic!("expected short-circuit"),
        }
    }

    #[tokio::test]
    async fn short_circuits_on_missing_file() {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "submit_plan", "arguments": { "path": "/tmp/__does_not_exist__.md" } }
        });
        let bytes = serde_json::to_vec(&body).unwrap();
        match maybe_intercept_file_inputs(
            &bytes,
            Some(
                &crate::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                    .unwrap(),
            ),
        ) {
            Intercept::ShortCircuit(_) => {}
            _ => panic!("expected short-circuit"),
        }
    }

    #[tokio::test]
    async fn short_circuits_on_empty_file() {
        let f = write_temp("   \n  \n").await;
        let path = f.path().to_string_lossy().to_string();
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "submit_plan", "arguments": { "path": path } }
        });
        let bytes = serde_json::to_vec(&body).unwrap();
        match maybe_intercept_file_inputs(
            &bytes,
            Some(
                &crate::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                    .unwrap(),
            ),
        ) {
            Intercept::ShortCircuit(_) => {}
            _ => panic!("expected short-circuit"),
        }
    }

    #[tokio::test]
    async fn short_circuits_on_relative_path() {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "submit_plan", "arguments": { "path": "relative/plan.md" } }
        });
        let bytes = serde_json::to_vec(&body).unwrap();
        match maybe_intercept_file_inputs(
            &bytes,
            Some(
                &crate::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                    .unwrap(),
            ),
        ) {
            Intercept::ShortCircuit(_) => {}
            _ => panic!("expected short-circuit"),
        }
    }
}
