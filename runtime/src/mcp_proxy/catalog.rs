//! Local unc handshake and versioned, normal-dialect inventory snapshots.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::sync::{watch, Mutex, RwLock};

use crate::adapter::mcp_readiness::ToolsServed;
use crate::types::ErrorClass;

use super::ProxyState;

fn now() -> Instant {
    tokio::time::Instant::now().into_std()
}

const PROTOCOLS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const RESPONSE_LIMIT: usize = 8 * 1024 * 1024;
const PAGE_SIZE: usize = 128;
const SNAPSHOT_LIMIT: usize = 16;
const BACKOFF: [u64; 5] = [1, 2, 4, 8, 15];

#[derive(Debug, thiserror::Error)]
pub enum PrewarmError {
    #[error("mcp_unavailable: control plane unavailable during unc catalog prewarm")]
    Unavailable,
    #[error("unc MCP catalog prewarm authentication rejected")]
    AuthRejected,
    #[error("unc MCP catalog prewarm returned an invalid handshake or inventory")]
    Invalid,
    #[error("unc MCP catalog prewarm cancelled")]
    Cancelled,
    #[error("mcp_unavailable: incarnation has no registered unc proxy")]
    MissingProxy,
}

impl PrewarmError {
    pub fn error_class(&self) -> ErrorClass {
        match self {
            Self::AuthRejected => ErrorClass::AuthRejected,
            Self::Invalid => ErrorClass::Permanent,
            Self::Unavailable | Self::Cancelled | Self::MissingProxy => ErrorClass::Transient,
        }
    }
}

#[derive(Debug)]
struct Snapshot {
    key: String,
    initialize: Value,
    discovery: Value,
    tools: Vec<Value>,
    refreshed_at: Instant,
}

#[derive(Default)]
struct Snapshots {
    current: Option<Arc<Snapshot>>,
    retained: VecDeque<Arc<Snapshot>>,
}

#[derive(Default)]
struct LocalClient {
    generation: u64,
    session: Option<String>,
}

pub(super) struct Catalog {
    snapshots: RwLock<Snapshots>,
    local: Mutex<LocalClient>,
    served: watch::Sender<ToolsServed>,
    retired: watch::Sender<bool>,
    refreshing: AtomicBool,
    warm: AtomicBool,
}

impl Catalog {
    pub(super) fn new() -> Self {
        let (served, _) = watch::channel(ToolsServed::default());
        let (retired, _) = watch::channel(false);
        Self {
            snapshots: RwLock::new(Snapshots::default()),
            local: Mutex::new(LocalClient::default()),
            served,
            retired,
            refreshing: AtomicBool::new(false),
            warm: AtomicBool::new(false),
        }
    }

    pub(super) fn is_warm(&self) -> bool {
        self.warm.load(Ordering::Acquire)
    }

    pub(super) fn receiver(&self) -> watch::Receiver<ToolsServed> {
        self.served.subscribe()
    }

    pub(super) fn retirement(&self) -> watch::Receiver<bool> {
        self.retired.subscribe()
    }

    pub(super) fn retire(&self) {
        self.retired.send_replace(true);
        self.served.send_modify(|evidence| evidence.served = false);
    }

    async fn install(&self, snapshot: Snapshot) {
        if *self.retired.borrow() {
            return;
        }
        let mut snapshots = self.snapshots.write().await;
        let snapshot = Arc::new(snapshot);
        snapshots.current = Some(snapshot.clone());
        self.warm.store(true, Ordering::Release);
        snapshots.retained.push_back(snapshot);
        while snapshots.retained.len() > SNAPSHOT_LIMIT {
            snapshots.retained.pop_front();
        }
    }
}

/// Establish a catalog without borrowing the engine's proxy registry across I/O.
/// All requests here are read-only protocol operations; each failed episode can
/// start the handshake afresh without replaying a mutation.
pub(super) async fn prewarm(
    state: Arc<ProxyState>,
    cancel: Arc<AtomicBool>,
    deadline: Instant,
) -> Result<(), PrewarmError> {
    let mut retired = state.catalog.retired.subscribe();
    let work = async {
        let mut attempt = 0usize;
        loop {
            if cancel.load(Ordering::SeqCst) || *state.catalog.retired.borrow() {
                return Err(PrewarmError::Cancelled);
            }
            match fetch(&state, deadline).await {
                Ok(snapshot) => {
                    if cancel.load(Ordering::SeqCst) || *state.catalog.retired.borrow() {
                        return Err(PrewarmError::Cancelled);
                    }
                    state.catalog.install(snapshot).await;
                    return Ok(());
                }
                Err(PrewarmError::Unavailable) => {}
                Err(error) => return Err(error),
            }
            let delay = BACKOFF[attempt.min(BACKOFF.len() - 1)];
            attempt += 1;
            tokio::time::sleep(Duration::from_secs(delay)).await;
        }
    };
    tokio::pin!(work);
    // Spawn cancellation is an atomic flag, shared with the engine's existing
    // reservation. Poll it without occupying a blocking executor or WS lane.
    let mut cancelled = tokio::time::interval(Duration::from_millis(50));
    loop {
        tokio::select! {
            result = &mut work => return result,
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => return Err(PrewarmError::Unavailable),
            _ = retired.changed() => return Err(PrewarmError::Cancelled),
            _ = cancelled.tick() => {
                if cancel.load(Ordering::SeqCst) { return Err(PrewarmError::Cancelled); }
            }
        }
    }
}

async fn fetch(state: &ProxyState, deadline: Instant) -> Result<Snapshot, PrewarmError> {
    let mut session = None;
    let mut protocol = PROTOCOLS.last().unwrap().to_string();
    let initialize = upstream_rpc(
        state,
        json!({"jsonrpc":"2.0","id":"unc-prewarm-init","method":"initialize","params":{
            "protocolVersion":protocol,"capabilities":{},"clientInfo":{"name":"unc-runtime-proxy","version":env!("CARGO_PKG_VERSION")}
        }}),
        &session,
        &protocol,
        deadline,
    ).await?;
    session = initialize.session;
    let initialize = result(&initialize.body)?.clone();
    protocol = initialize
        .get("protocolVersion")
        .and_then(Value::as_str)
        .filter(|version| PROTOCOLS.contains(version))
        .ok_or(PrewarmError::Invalid)?
        .to_string();
    if !initialize.get("serverInfo").is_some_and(Value::is_object)
        || !initialize
            .pointer("/capabilities/tools")
            .is_some_and(Value::is_object)
    {
        return Err(PrewarmError::Invalid);
    }
    upstream_rpc(
        state,
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        &session,
        &protocol,
        deadline,
    )
    .await?;
    let mut tools = Vec::new();
    let mut catalog_bytes = 0usize;
    let mut cursor: Option<String> = None;
    let mut cursors = std::collections::HashSet::new();
    for page in 0..1024 {
        let reply = upstream_rpc(state, json!({"jsonrpc":"2.0","id":format!("unc-prewarm-list-{page}"),"method":"tools/list","params":cursor.as_ref().map(|cursor|json!({"cursor":cursor})).unwrap_or(json!({}))}), &session, &protocol, deadline).await?;
        let listed = result(&reply.body)?;
        let page_tools = listed
            .get("tools")
            .and_then(Value::as_array)
            .ok_or(PrewarmError::Invalid)?;
        if page_tools.iter().any(|tool| !valid_tool(tool)) {
            return Err(PrewarmError::Invalid);
        }
        catalog_bytes = catalog_bytes.saturating_add(
            serde_json::to_vec(page_tools)
                .map_err(|_| PrewarmError::Invalid)?
                .len(),
        );
        if catalog_bytes > RESPONSE_LIMIT {
            return Err(PrewarmError::Invalid);
        }
        tools.extend(page_tools.iter().cloned());
        if tools.len() > 100_000 {
            return Err(PrewarmError::Invalid);
        }
        cursor = listed
            .get("nextCursor")
            .filter(|value| !value.is_null())
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or(PrewarmError::Invalid)
            })
            .transpose()?;
        match &cursor {
            Some(cursor) if !cursor.is_empty() && cursors.insert(cursor.clone()) => continue,
            Some(_) => return Err(PrewarmError::Invalid),
            None => break,
        }
    }
    if tools.is_empty() || cursor.is_some() {
        return Err(PrewarmError::Invalid);
    }
    // Discovery is optional. In particular, method-not-found is a cacheable
    // response, not evidence that initialize or the catalog failed.
    let discovery = upstream_rpc(
        state,
        json!({"jsonrpc":"2.0","id":"unc-prewarm-discover","method":"server/discover","params":{}}),
        &session,
        &protocol,
        deadline,
    )
    .await?
    .body;
    Ok(Snapshot {
        key: uuid::Uuid::new_v4().simple().to_string(),
        initialize,
        discovery,
        tools,
        refreshed_at: now(),
    })
}

fn valid_tool(tool: &Value) -> bool {
    tool.get("name")
        .and_then(Value::as_str)
        .is_some_and(|name| !name.is_empty())
        && tool.get("inputSchema").is_some_and(Value::is_object)
}

fn result(body: &Value) -> Result<&Value, PrewarmError> {
    if body.get("error").is_some() {
        return Err(PrewarmError::Invalid);
    }
    body.get("result")
        .filter(|result| result.is_object())
        .ok_or(PrewarmError::Invalid)
}

struct RpcReply {
    body: Value,
    session: Option<String>,
}

async fn upstream_rpc(
    state: &ProxyState,
    body: Value,
    session: &Option<String>,
    protocol: &str,
    deadline: Instant,
) -> Result<RpcReply, PrewarmError> {
    let remaining = deadline.saturating_duration_since(now());
    if remaining.is_zero() {
        return Err(PrewarmError::Unavailable);
    }
    let mut request = state
        .client
        .post(format!(
            "{}/mcp",
            state.config.upstream_origin.trim_end_matches('/')
        ))
        .header(
            "Authorization",
            format!("Bearer {}", state.config.session_token),
        )
        .header("Accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", protocol)
        .timeout(remaining.min(Duration::from_secs(10)))
        .json(&body);
    if let Some(session) = session {
        request = request.header("mcp-session-id", session);
    }
    let response = request.send().await.map_err(|error| {
        if error.is_builder() {
            PrewarmError::Invalid
        } else {
            PrewarmError::Unavailable
        }
    })?;
    let status = response.status();
    let sse = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/event-stream"));
    let session = response
        .headers()
        .get("mcp-session-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .or_else(|| session.clone());
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return Err(PrewarmError::AuthRejected);
    }
    let notification = body.get("id").is_none();
    let id = body.get("id");
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| PrewarmError::Unavailable)?;
        if bytes.len().saturating_add(chunk.len()) > RESPONSE_LIMIT {
            return Err(PrewarmError::Invalid);
        }
        bytes.extend_from_slice(&chunk);
        // A matching SSE event can complete before the response stream closes.
        if let Some(parsed) = sse.then(|| parse_rpc(&bytes, id)).flatten() {
            if status.is_success() {
                return Ok(RpcReply {
                    body: parsed,
                    session,
                });
            }
            return Err(PrewarmError::Invalid);
        }
    }
    if status.is_success() && notification && bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(RpcReply {
            body: Value::Null,
            session,
        });
    }
    if let Some(parsed) = parse_rpc(&bytes, id) {
        if status.is_success() {
            return Ok(RpcReply {
                body: parsed,
                session,
            });
        }
        return Err(PrewarmError::Invalid);
    }
    if matches!(status.as_u16(), 502..=504) && parse_rpc(&bytes, None).is_none() {
        return Err(PrewarmError::Unavailable);
    }
    Err(PrewarmError::Invalid)
}

fn parse_rpc(bytes: &[u8], id: Option<&Value>) -> Option<Value> {
    let matches = |value: &Value| {
        value.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
            && (value.get("result").is_some() || value.get("error").is_some())
            && id.is_none_or(|id| value.get("id") == Some(id))
    };
    if let Ok(value) = serde_json::from_slice::<Value>(bytes) {
        if matches(&value) {
            return Some(value);
        }
    }
    let text = std::str::from_utf8(bytes).ok()?.replace("\r\n", "\n");
    for event in text.split("\n\n").take(text.matches("\n\n").count()) {
        let data = event
            .lines()
            .filter_map(|line| line.strip_prefix("data:").map(str::trim_start))
            .collect::<Vec<_>>()
            .join("\n");
        if let Ok(value) = serde_json::from_str::<Value>(&data) {
            if matches(&value) {
                return Some(value);
            }
        }
    }
    None
}

pub(super) fn refresh(state: Arc<ProxyState>) {
    if !state.catalog.is_warm()
        || *state.catalog.retired.borrow()
        || state.catalog.refreshing.swap(true, Ordering::AcqRel)
    {
        return;
    }
    tokio::spawn(async move {
        struct Reset(Arc<ProxyState>);
        impl Drop for Reset {
            fn drop(&mut self) {
                self.0.catalog.refreshing.store(false, Ordering::Release);
            }
        }
        let _reset = Reset(state.clone());
        // A background fetch stays single-flight through a short app outage.
        // It never changes the CLI's initialize generation or served evidence.
        let _ = prewarm(
            state,
            Arc::new(AtomicBool::new(false)),
            now() + Duration::from_secs(240),
        )
        .await;
    });
}

/// None means the endpoint is not opted into local termination, or this is an
/// executor/dialect request and the ordinary forwarding path must handle it.
pub(super) async fn local(
    state: &Arc<ProxyState>,
    method: &axum::http::Method,
    headers: &HeaderMap,
    bytes: &[u8],
) -> Option<Response> {
    let snapshot = state.catalog.snapshots.read().await.current.clone()?;
    if *state.catalog.retired.borrow() {
        return Some(StatusCode::GONE.into_response());
    }
    if *method == axum::http::Method::GET {
        return Some(method_not_allowed());
    }
    if *method != axum::http::Method::POST {
        return None;
    }
    if headers
        .get("x-unc-client")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|client| matches!(client, "mem" | "doc" | "workers" | "todos"))
    {
        return None;
    }
    let request: Value = serde_json::from_slice(bytes).ok()?;
    if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return None;
    }
    let rpc_method = request.get("method")?.as_str()?;
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    match rpc_method {
        "initialize" => {
            let mut local = state.catalog.local.lock().await;
            local.generation = local.generation.saturating_add(1);
            let generation = local.generation;
            let session = uuid::Uuid::new_v4().to_string();
            local.session = Some(session.clone());
            state.catalog.served.send_replace(ToolsServed {
                generation,
                served: false,
            });
            let requested = request
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str);
            let protocol = requested
                .filter(|version| PROTOCOLS.contains(version))
                .unwrap_or(PROTOCOLS.last().unwrap());
            let mut initialize = snapshot.initialize.clone();
            initialize["protocolVersion"] = json!(protocol);
            let mut response = rpc_response(json!({"jsonrpc":"2.0","id":id,"result":initialize}));
            response
                .headers_mut()
                .insert("mcp-session-id", session.parse().unwrap());
            response
                .headers_mut()
                .insert("mcp-protocol-version", protocol.parse().unwrap());
            Some(response)
        }
        "notifications/initialized" => Some(StatusCode::ACCEPTED.into_response()),
        "ping" => Some(rpc_response(json!({"jsonrpc":"2.0","id":id,"result":{}}))),
        "server/discover" => {
            let mut discovery = snapshot.discovery.clone();
            discovery["id"] = id;
            Some(rpc_response(discovery))
        }
        "tools/list" => {
            let cursor = match request.pointer("/params/cursor") {
                None => None,
                Some(Value::String(cursor)) => Some(cursor.as_str()),
                Some(_) => return Some(invalid_cursor(id)),
            };
            let (snapshot, offset) = if let Some(cursor) = cursor {
                let Some((key, offset)) = cursor.split_once('.') else {
                    return Some(invalid_cursor(id));
                };
                let Ok(offset) = offset.parse::<usize>() else {
                    return Some(invalid_cursor(id));
                };
                let found = state
                    .catalog
                    .snapshots
                    .read()
                    .await
                    .retained
                    .iter()
                    .find(|snapshot| snapshot.key == key)
                    .cloned();
                let Some(snapshot) = found else {
                    return Some(invalid_cursor(id));
                };
                if offset == 0 || offset >= snapshot.tools.len() || offset % PAGE_SIZE != 0 {
                    return Some(invalid_cursor(id));
                }
                (snapshot, offset)
            } else {
                (snapshot, 0)
            };
            let end = (offset + PAGE_SIZE).min(snapshot.tools.len());
            let mut result = json!({"tools":snapshot.tools[offset..end]});
            let finished = end == snapshot.tools.len();
            if !finished {
                result["nextCursor"] = json!(format!("{}.{}", snapshot.key, end));
            }
            let local = state.catalog.local.lock().await;
            let generation = local.generation;
            let same_session = local.session.as_deref().is_some_and(|session| {
                headers.get("mcp-session-id").and_then(|v| v.to_str().ok()) == Some(session)
            });
            drop(local);
            let body =
                serde_json::to_vec(&json!({"jsonrpc":"2.0","id":id,"result":result})).unwrap();
            let catalog_state = state.clone();
            let stream =
                futures_util::stream::once(
                    async move { Ok::<_, std::io::Error>(Bytes::from(body)) },
                );
            // This tail runs only when the complete response body is consumed.
            // A dropped body cannot certify a CLI, nor can a stale generation.
            let tail = futures_util::stream::once(async move {
                if finished && same_session && !*catalog_state.catalog.retired.borrow() {
                    catalog_state.catalog.served.send_if_modified(|evidence| {
                        if evidence.generation == generation && !evidence.served {
                            evidence.served = true;
                            true
                        } else {
                            false
                        }
                    });
                }
                Ok::<_, std::io::Error>(Bytes::new())
            });
            let response = (
                StatusCode::OK,
                [("content-type", "application/json")],
                Body::from_stream(stream.chain(tail)),
            )
                .into_response();
            // Do not refresh between pagination pages: the active snapshot is
            // retained while the CLI completes its inventory.
            tracing::debug!(
                age_ms = snapshot.refreshed_at.elapsed().as_millis() as u64,
                "served local unc catalog snapshot"
            );
            if finished {
                refresh(state.clone());
            }
            Some(response)
        }
        _ => None,
    }
}

fn rpc_response(body: Value) -> Response {
    (
        StatusCode::OK,
        [("content-type", "application/json")],
        serde_json::to_vec(&body).unwrap(),
    )
        .into_response()
}

fn invalid_cursor(id: Value) -> Response {
    rpc_response(
        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":"invalid or expired catalog cursor"}}),
    )
}

fn method_not_allowed() -> Response {
    (StatusCode::METHOD_NOT_ALLOWED,[("allow","POST, DELETE"),("content-type","application/json")],json!({"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed: this endpoint has no server-initiated SSE stream."},"id":null}).to_string()).into_response()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::mcp_proxy::{McpProxy, McpProxyConfig};
    use axum::{extract::State, routing::post, Json, Router};
    use std::sync::atomic::{AtomicU16, AtomicUsize};

    #[derive(Clone)]
    pub(crate) struct AppStub {
        pub status: Arc<AtomicU16>,
        pub calls: Arc<AtomicUsize>,
        pub failures: Arc<AtomicUsize>,
        pub tools: Arc<std::sync::Mutex<Vec<Value>>>,
        pub requests: Arc<std::sync::Mutex<Vec<(HeaderMap, Value)>>>,
        pub block: Arc<AtomicBool>,
        pub sse: Arc<AtomicBool>,
        pub bad_page: Arc<AtomicBool>,
    }

    impl AppStub {
        pub(crate) async fn start() -> (Self, String, tokio::task::JoinHandle<()>) {
            let state = Self {
                status: Arc::new(AtomicU16::new(200)),
                calls: Arc::new(AtomicUsize::new(0)),
                failures: Arc::new(AtomicUsize::new(0)),
                tools: Arc::new(std::sync::Mutex::new(vec![tool("ready_probe")])),
                requests: Arc::new(std::sync::Mutex::new(vec![])),
                block: Arc::new(AtomicBool::new(false)),
                sse: Arc::new(AtomicBool::new(false)),
                bad_page: Arc::new(AtomicBool::new(false)),
            };
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let app = Router::new()
                .route("/mcp", post(app))
                .with_state(state.clone());
            let task = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            (state, origin, task)
        }
    }

    pub(crate) fn tool(name: &str) -> Value {
        json!({"name":name,"description":"Probe","inputSchema":{"type":"object","properties":{}}})
    }

    async fn app(
        State(state): State<AppStub>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Response {
        state.calls.fetch_add(1, Ordering::SeqCst);
        state.requests.lock().unwrap().push((headers, body.clone()));
        if state.block.load(Ordering::SeqCst) {
            std::future::pending::<()>().await;
        }
        let status = StatusCode::from_u16(state.status.load(Ordering::SeqCst)).unwrap();
        if status != StatusCode::OK {
            state.failures.fetch_add(1, Ordering::SeqCst);
            return (status, "app unavailable").into_response();
        }
        let id = body.get("id").cloned().unwrap_or(Value::Null);
        let result = match body["method"].as_str().unwrap_or("") {
            "initialize" => {
                json!({"serverInfo":{"name":"unc-control-plane","version":"test"},"capabilities":{"tools":{}},"instructions":"cached instructions","protocolVersion":"2025-11-25"})
            }
            "notifications/initialized" => return StatusCode::ACCEPTED.into_response(),
            "tools/list" => {
                if state.bad_page.load(Ordering::SeqCst) && body.pointer("/params/cursor").is_some()
                {
                    return rpc_response(
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32603,"message":"list page unavailable"}}),
                    );
                }
                let tools = state.tools.lock().unwrap().clone();
                // Exercise upstream pagination independently of local cursors.
                if tools.len() > 1 && body.pointer("/params/cursor").is_none() {
                    json!({"tools":tools[..1],"nextCursor":"upstream-page-2"})
                } else if body.pointer("/params/cursor").is_some() {
                    json!({"tools":tools[1..]})
                } else {
                    json!({"tools":tools})
                }
            }
            _ => {
                return rpc_response(
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
                )
            }
        };
        let reply = json!({"jsonrpc":"2.0","id":id,"result":result});
        let mut response = if state.sse.load(Ordering::SeqCst) {
            // Keep the POST stream open after its matching RPC event.
            let first = futures_util::stream::once(async move {
                Ok::<_, std::io::Error>(Bytes::from(format!("event: message\ndata: {reply}\n\n")))
            });
            (
                [("content-type", "text/event-stream")],
                Body::from_stream(first.chain(futures_util::stream::pending())),
            )
                .into_response()
        } else {
            rpc_response(reply)
        };
        if body["method"] == "initialize" {
            response
                .headers_mut()
                .insert("mcp-session-id", "upstream-only-session".parse().unwrap());
        }
        response
    }

    pub(crate) fn config(origin: &str) -> McpProxyConfig {
        McpProxyConfig {
            direct: None,
            upstream_origin: origin.into(),
            session_token: "cp-token".into(),
            agent_id: crate::types::AgentId::new("catalog-agent"),
            agent_root: None,
            materialization: None,
            repository_flush: None,
        }
    }

    async fn proxy(origin: &str) -> McpProxy {
        let proxy = McpProxy::start(config(origin)).await.unwrap();
        proxy
            .prewarm(
                Arc::new(AtomicBool::new(false)),
                now() + Duration::from_secs(10),
            )
            .await
            .unwrap();
        proxy
    }

    async fn initialize(proxy: &McpProxy, version: &str) -> (HeaderMap, Value) {
        let response = reqwest::Client::new().post(format!("http://127.0.0.1:{}/mcp",proxy.port))
            .bearer_auth(proxy.agent_token()).json(&json!({"jsonrpc":"2.0","id":42,"method":"initialize","params":{"protocolVersion":version}})).send().await.unwrap();
        let headers = response.headers().clone();
        (headers, response.json().await.unwrap())
    }

    async fn local_request(
        proxy: &McpProxy,
        headers: &HeaderMap,
        method: &str,
        params: Value,
    ) -> Response {
        let mut headers = headers.clone();
        headers.insert(
            "authorization",
            format!("Bearer {}", proxy.agent_token()).parse().unwrap(),
        );
        local(
            &proxy.state,
            &axum::http::Method::POST,
            &headers,
            &serde_json::to_vec(
                &json!({"jsonrpc":"2.0","id":"local-id","method":method,"params":params}),
            )
            .unwrap(),
        )
        .await
        .unwrap()
    }

    async fn body(response: Response) -> Value {
        serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), RESPONSE_LIMIT)
                .await
                .unwrap(),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn warm_handshake_is_local_and_only_forwarded_inventory_certifies_generation() {
        let (app, origin, task) = AppStub::start().await;
        let proxy = proxy(&origin).await;
        let watch = proxy.readiness_receiver();
        assert_eq!(
            *watch.borrow(),
            ToolsServed::default(),
            "prewarm is not CLI readiness"
        );
        let (headers, init) = initialize(&proxy, "2024-11-05").await;
        assert_eq!(init["id"], 42);
        assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(init["result"]["instructions"], "cached instructions");
        assert_ne!(headers["mcp-session-id"], "upstream-only-session");
        assert_eq!(watch.borrow().generation, 1);
        app.block.store(true, Ordering::SeqCst);
        let (_, future) = initialize(&proxy, "unsupported").await;
        assert_eq!(future["result"]["protocolVersion"], "2025-11-25");
        // A response for the prior initialize cannot certify the current CLI.
        let stale = local_request(&proxy, &headers, "tools/list", json!({})).await;
        body(stale).await;
        assert!(!watch.borrow().served);
        let (headers, _) = initialize(&proxy, "2025-03-26").await;
        let response = local_request(&proxy, &headers, "tools/list", json!({})).await;
        drop(response);
        assert!(
            !watch.borrow().served,
            "a dropped response must not certify tools"
        );
        let response = local_request(&proxy, &headers, "tools/list", json!({})).await;
        let listed = body(response).await;
        assert_eq!(listed["id"], "local-id");
        assert_eq!(listed["result"]["tools"][0]["name"], "ready_probe");
        assert!(watch.borrow().served);
        let pending = local_request(&proxy, &headers, "tools/list", json!({})).await;
        let (new_headers, _) = initialize(&proxy, "2025-03-26").await;
        body(pending).await;
        assert!(
            !watch.borrow().served,
            "late body tail belongs to an earlier generation"
        );
        body(local_request(&proxy, &new_headers, "tools/list", json!({})).await).await;
        assert!(watch.borrow().served);
        let ping = body(local_request(&proxy, &headers, "ping", json!({})).await).await;
        assert_eq!(ping["result"], json!({}));
        let discovery =
            body(local_request(&proxy, &headers, "server/discover", json!({})).await).await;
        assert_eq!(discovery["error"]["code"], -32601);
        let initialized =
            local_request(&proxy, &headers, "notifications/initialized", json!({})).await;
        assert_eq!(initialized.status(), StatusCode::ACCEPTED);
        let get = local(
            &proxy.state,
            &axum::http::Method::GET,
            &HeaderMap::new(),
            &[],
        )
        .await
        .unwrap();
        assert_eq!(get.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(get.headers()["allow"], "POST, DELETE");
        let mut dialect = headers.clone();
        dialect.insert("x-unc-client", "mem".parse().unwrap());
        assert!(local(
            &proxy.state,
            &axum::http::Method::POST,
            &dialect,
            br#"{"id":1,"method":"tools/list"}"#
        )
        .await
        .is_none());
        dialect.insert("x-unc-client", "doc".parse().unwrap());
        assert!(local(
            &proxy.state,
            &axum::http::Method::POST,
            &dialect,
            br#"{"id":1,"method":"initialize"}"#
        )
        .await
        .is_none());
        dialect.insert("x-unc-client", "workers".parse().unwrap());
        assert!(local(
            &proxy.state,
            &axum::http::Method::POST,
            &dialect,
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#
        )
        .await
        .is_none());
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn pagination_pins_snapshots_and_refresh_is_atomic() {
        let (app, origin, task) = AppStub::start().await;
        *app.tools.lock().unwrap() = (0..(PAGE_SIZE + 2))
            .map(|i| tool(&format!("tool_{i}")))
            .collect();
        let proxy = proxy(&origin).await;
        let (headers, _) = initialize(&proxy, "2025-11-25").await;
        let first = body(local_request(&proxy, &headers, "tools/list", json!({})).await).await;
        let cursor = first["result"]["nextCursor"].clone();
        assert_eq!(
            first["result"]["tools"].as_array().unwrap().len(),
            PAGE_SIZE
        );
        assert!(!proxy.readiness_receiver().borrow().served);
        *app.tools.lock().unwrap() = vec![tool("replacement")];
        proxy
            .prewarm(
                Arc::new(AtomicBool::new(false)),
                now() + Duration::from_secs(5),
            )
            .await
            .unwrap();
        let last =
            body(local_request(&proxy, &headers, "tools/list", json!({"cursor":cursor})).await)
                .await;
        assert_eq!(
            last["result"]["tools"][0]["name"],
            format!("tool_{PAGE_SIZE}")
        );
        assert!(proxy.readiness_receiver().borrow().served);
        let new = body(local_request(&proxy, &headers, "tools/list", json!({})).await).await;
        assert_eq!(new["result"]["tools"][0]["name"], "replacement");
        *app.tools.lock().unwrap() = vec![tool("partial-one"), tool("partial-two")];
        app.bad_page.store(true, Ordering::SeqCst);
        assert!(matches!(
            proxy
                .prewarm(
                    Arc::new(AtomicBool::new(false)),
                    now() + Duration::from_secs(5)
                )
                .await,
            Err(PrewarmError::Invalid)
        ));
        let partial = body(local_request(&proxy, &headers, "tools/list", json!({})).await).await;
        assert_eq!(partial["result"]["tools"][0]["name"], "replacement");
        app.tools.lock().unwrap().clear();
        assert!(matches!(
            proxy
                .prewarm(
                    Arc::new(AtomicBool::new(false)),
                    now() + Duration::from_secs(5)
                )
                .await,
            Err(PrewarmError::Invalid)
        ));
        let retained = body(local_request(&proxy, &headers, "tools/list", json!({})).await).await;
        assert_eq!(retained["result"]["tools"][0]["name"], "replacement");
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn upstream_auth_is_private_and_sse_rpc_does_not_wait_for_stream_eof() {
        let (app, origin, task) = AppStub::start().await;
        app.sse.store(true, Ordering::SeqCst);
        let proxy = tokio::time::timeout(Duration::from_secs(3), proxy(&origin))
            .await
            .unwrap();
        {
            let requests = app.requests.lock().unwrap();
            assert_eq!(requests[0].0["authorization"], "Bearer cp-token");
            assert!(requests[0].0.get("x-unc-client").is_none());
            assert_eq!(requests[1].1["method"], "notifications/initialized");
            assert_eq!(requests[1].0["mcp-session-id"], "upstream-only-session");
        }
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn cold_prewarm_retries_and_cancel_or_deadline_do_not_install_a_catalog() {
        {
            let (app, origin, task) = AppStub::start().await;
            app.status.store(503, Ordering::SeqCst);
            let proxy = Arc::new(McpProxy::start(config(&origin)).await.unwrap());
            let started = now();
            let warm = {
                let proxy = proxy.clone();
                tokio::spawn(async move {
                    proxy
                        .prewarm(
                            Arc::new(AtomicBool::new(false)),
                            started + Duration::from_secs(20),
                        )
                        .await
                })
            };
            while app.failures.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
            app.status.store(200, Ordering::SeqCst);
            tokio::time::timeout(Duration::from_secs(5), warm)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(!proxy.readiness_receiver().borrow().served);
            proxy.retire().await;
            assert!(matches!(
                proxy
                    .prewarm(
                        Arc::new(AtomicBool::new(false)),
                        now() + Duration::from_secs(1)
                    )
                    .await,
                Err(PrewarmError::Cancelled)
            ));
            Arc::try_unwrap(proxy).ok().unwrap().shutdown().await;
            task.abort();
        }
        let (app, origin, task) = AppStub::start().await;
        let proxy = McpProxy::start(config(&origin)).await.unwrap();
        let cancel = Arc::new(AtomicBool::new(true));
        assert!(matches!(
            proxy.prewarm(cancel, now() + Duration::from_secs(1)).await,
            Err(PrewarmError::Cancelled)
        ));
        assert!(matches!(
            proxy.prewarm(Arc::new(AtomicBool::new(false)), now()).await,
            Err(PrewarmError::Unavailable)
        ));
        app.status.store(403, Ordering::SeqCst);
        assert!(matches!(
            proxy
                .prewarm(
                    Arc::new(AtomicBool::new(false)),
                    now() + Duration::from_secs(1)
                )
                .await,
            Err(PrewarmError::AuthRejected)
        ));
        assert!(!proxy.state.catalog.is_warm());
        proxy.shutdown().await;
        task.abort();
    }
}
